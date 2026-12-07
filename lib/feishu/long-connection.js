/**
 * Feishu long-connection (WebSocket) client.
 *
 * This is a from-scratch implementation of the transport the official
 * `lark-oapi` SDK provides, so the plugin needs no Python child process, no
 * protobuf runtime, and no vendored binaries. Node 22+ ships a global
 * `WebSocket`, which this module uses.
 *
 * Handshake, in order:
 *  1. `POST /callback/ws/endpoint` with `{AppID, AppSecret}` returns a signed
 *     `wss://` URL plus a client config (ping/reconnect intervals). The URL
 *     embeds `device_id` and `service_id` as query parameters, and is a
 *     short-lived credential — it must never be logged or persisted.
 *  2. Connect that URL. There is no in-band auth frame; authorisation is the
 *     signed URL plus the upgrade headers.
 *  3. Server sends DATA frames (`method: 1`) whose payload is the event JSON.
 *     Each must be acknowledged by echoing the frame back with the payload
 *     replaced by `{code, headers:[{biz_rt}], data}`. A handler error answers
 *     `code: 500` and the server redelivers.
 *  4. The server pings (CONTROL frame, header `type: ping`); this client
 *     answers `pong`. It also sends its own keepalive pings on the interval the
 *     endpoint returned.
 *
 * @module lib/feishu/long-connection
 */

import {
  controlHeaders, decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA,
} from './protobuf.js'

/** Endpoint that mints a signed connection URL. */
const ENDPOINT_PATH = '/callback/ws/endpoint'

/** Reconnect backoff bounds, in milliseconds. */
const MIN_BACKOFF_MS = 1_000
const MAX_BACKOFF_MS = 60_000

/** Default keepalive when the endpoint omits its own config. */
const DEFAULT_PING_INTERVAL_MS = 120_000

/** Connection states reported to the UI. */
export const LISTENER_STATE = Object.freeze({
  stopped: 'stopped',
  connecting: 'connecting',
  connected: 'connected',
  error: 'error',
})

/** A transport failure carrying only a safe classification, never a URL. */
export class LongConnectionError extends Error {
  /**
   * @param {string} kind - stable machine-readable failure class.
   * @param {number|null} code - numeric code when the server supplied one.
   */
  constructor(kind, code = null) {
    super(`飞书长连接失败（${kind}）`)
    this.name = 'LongConnectionError'
    this.kind = kind
    this.code = code
  }
}

/**
 * Classify a transport error without ever reading its message: SDK/fetch
 * errors can embed the signed URL, which carries short-lived credentials.
 * @param {unknown} error - any thrown value.
 * @returns {string} a stable failure kind.
 */
function classify(error) {
  const code = typeof error === 'object' && error !== null && Number.isInteger(error.code) ? error.code : null
  if (code === 1000040350) return 'connection_limit'
  if (code === 403 || code === 514 || code === 1000040344) return 'authentication_error'
  const name = typeof error === 'object' && error !== null && typeof error.name === 'string' ? error.name : ''
  if (name === 'TimeoutError' || name === 'AbortError') return 'timeout'
  if (name === 'SyntaxError') return 'protocol_error'
  if (typeof error === 'object' && error !== null && typeof error.message === 'string') {
    // Only a fixed vocabulary is inspected; the message itself is never surfaced.
    if (error.message.includes('401') || error.message.includes('403')) return 'authentication_error'
  }
  return 'transport_error'
}

/**
 * Exchange app credentials for a signed connection URL.
 * @param {object} options - request options.
 * @param {string} options.appId - Feishu app id (`cli_…`).
 * @param {string} options.appSecret - Feishu app secret.
 * @param {typeof fetch} [options.fetchImpl] - fetch implementation.
 * @param {AbortSignal} [options.signal] - cancellation.
 * @returns {Promise<{url: string, pingIntervalMs: number}>} connection facts.
 */
export async function requestConnectionUrl({ appId, appSecret, fetchImpl = globalThis.fetch, signal }) {
  let response
  try {
    response = await fetchImpl(`https://open.feishu.cn${ENDPOINT_PATH}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8', locale: 'zh' },
      body: JSON.stringify({ AppID: appId, AppSecret: appSecret }),
      redirect: 'error',
      signal,
    })
  } catch {
    // Native fetch errors may embed the URL or proxy credentials.
    throw new LongConnectionError('transport_error')
  }
  if (!response.ok) throw new LongConnectionError('handshake_error', response.status)
  let payload
  try {
    payload = await response.json()
  } catch {
    throw new LongConnectionError('protocol_error')
  }
  if (payload === null || typeof payload !== 'object') throw new LongConnectionError('protocol_error')
  if (payload.code !== 0) {
    const code = Number.isSafeInteger(payload.code) ? payload.code : null
    throw new LongConnectionError(code === 1000040350 ? 'connection_limit' : 'authentication_error', code)
  }
  const url = payload.data?.URL
  if (typeof url !== 'string' || !url.startsWith('wss://')) throw new LongConnectionError('protocol_error')
  const configured = Number(payload.data?.ClientConfig?.PingInterval)
  // The endpoint reports seconds; guard against nonsense so a keepalive can
  // never be scheduled at zero delay.
  const pingIntervalMs = Number.isFinite(configured) && configured >= 10
    ? configured * 1000
    : DEFAULT_PING_INTERVAL_MS
  return { url, pingIntervalMs }
}

/**
 * Parse `device_id`/`service_id` out of the signed URL's query string.
 * @param {string} url - signed connection URL.
 * @returns {{deviceId: string, serviceId: number}} parsed identifiers.
 */
export function parseConnectionParams(url) {
  const parsed = new URL(url)
  const deviceId = parsed.searchParams.get('device_id') ?? ''
  const rawService = parsed.searchParams.get('service_id') ?? ''
  // Require digits explicitly: `Number('')` is 0, and a zero service id would
  // silently produce keepalive frames the server cannot route.
  if (!/^\d+$/.test(rawService)) throw new LongConnectionError('protocol_error')
  const serviceId = Number(rawService)
  if (deviceId === '' || !Number.isSafeInteger(serviceId) || serviceId <= 0) {
    throw new LongConnectionError('protocol_error')
  }
  return { deviceId, serviceId }
}

/**
 * Own one Feishu long connection: connect, ack events, keep alive, reconnect.
 *
 * The client reports every state change through `onState` and every accepted
 * event through `onEvent`. It never throws into its owner; failures surface as
 * `error` states and are retried with capped exponential backoff.
 */
export class FeishuLongConnection {
  #appId
  #appSecret
  #onEvent
  #onState
  #onDiagnostic
  #fetchImpl
  #logger

  #socket = null
  #pingTimer = null
  #reconnectTimer = null
  #backoffMs = MIN_BACKOFF_MS
  #serviceId = 0
  #pingIntervalMs = DEFAULT_PING_INTERVAL_MS
  #state = LISTENER_STATE.stopped
  #stopped = true
  #attempt = 0

  /** Per-run counters, reset on each successful connect; shown in the UI. */
  #counts = { received: 0, accepted: 0, filtered: 0, errors: 0 }

  /**
   * @param {object} options - client options.
   * @param {string} options.appId - Feishu app id.
   * @param {string} options.appSecret - Feishu app secret.
   * @param {(event: unknown) => boolean} options.onEvent - accepts one event; returns whether it was accepted.
   * @param {(state: string, detail?: object) => void} [options.onState] - state observer.
   * @param {(diagnostic: object) => void} [options.onDiagnostic] - bounded diagnostic observer.
   * @param {typeof fetch} [options.fetchImpl] - fetch implementation (tests).
   * @param {{warn: Function, info: Function}} [options.logger] - DSH logger.
   */
  constructor({ appId, appSecret, onEvent, onState, onDiagnostic, fetchImpl = globalThis.fetch, logger }) {
    if (typeof appId !== 'string' || !/^cli_[A-Za-z0-9_-]+$/.test(appId)) {
      throw new TypeError('Feishu app id must start with cli_')
    }
    if (typeof appSecret !== 'string' || appSecret === '') throw new TypeError('Feishu app secret is required')
    if (typeof onEvent !== 'function') throw new TypeError('onEvent must be a function')
    this.#appId = appId
    this.#appSecret = appSecret
    this.#onEvent = onEvent
    this.#onState = typeof onState === 'function' ? onState : () => {}
    this.#onDiagnostic = typeof onDiagnostic === 'function' ? onDiagnostic : () => {}
    this.#fetchImpl = fetchImpl
    this.#logger = logger
  }

  /** Current connection state. */
  get state() {
    return this.#state
  }

  /** Current per-run event counters. */
  get counts() {
    return { ...this.#counts }
  }

  #publish(state, detail = {}) {
    this.#state = state
    try {
      this.#onState(state, { ...detail, counts: this.counts })
    } catch (error) {
      this.#logger?.warn?.(`feishu: state observer threw: ${String(error)}`)
    }
  }

  #diagnose(diagnostic) {
    try {
      this.#onDiagnostic({ ...diagnostic, ...this.counts })
    } catch (error) {
      this.#logger?.warn?.(`feishu: diagnostic observer threw: ${String(error)}`)
    }
  }

  /** Start connecting; a no-op while already running. */
  start() {
    if (!this.#stopped) return
    this.#stopped = false
    this.#backoffMs = MIN_BACKOFF_MS
    this.#attempt = 0
    void this.#connect()
  }

  /** Stop the connection and cancel every pending timer. */
  async stop() {
    this.#stopped = true
    this.#clearTimers()
    const socket = this.#socket
    this.#socket = null
    if (socket !== null) {
      try {
        socket.close()
      } catch {
        // Closing an already-dead socket is not a failure worth reporting.
      }
    }
    this.#publish(LISTENER_STATE.stopped)
  }

  #clearTimers() {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer)
      this.#pingTimer = null
    }
    if (this.#reconnectTimer !== null) {
      clearTimeout(this.#reconnectTimer)
      this.#reconnectTimer = null
    }
  }

  async #connect() {
    if (this.#stopped) return
    this.#attempt += 1
    this.#publish(LISTENER_STATE.connecting, { attempt: this.#attempt })
    let url
    let pingIntervalMs
    try {
      ({ url, pingIntervalMs } = await requestConnectionUrl({
        appId: this.#appId, appSecret: this.#appSecret, fetchImpl: this.#fetchImpl,
      }))
    } catch (error) {
      this.#fail(error)
      return
    }
    if (this.#stopped) return
    this.#pingIntervalMs = pingIntervalMs
    let serviceId
    try {
      ({ serviceId } = parseConnectionParams(url))
    } catch (error) {
      this.#fail(error)
      return
    }
    this.#serviceId = serviceId
    this.#open(url)
  }

  #open(url) {
    let socket
    try {
      socket = new WebSocket(url)
    } catch (error) {
      this.#fail(error)
      return
    }
    socket.binaryType = 'arraybuffer'
    this.#socket = socket
    socket.addEventListener('open', () => {
      if (this.#stopped || this.#socket !== socket) return
      this.#backoffMs = MIN_BACKOFF_MS
      this.#counts = { received: 0, accepted: 0, filtered: 0, errors: 0 }
      this.#startPing()
      this.#publish(LISTENER_STATE.connected, { attempt: this.#attempt })
    })
    socket.addEventListener('message', event => {
      if (this.#stopped || this.#socket !== socket) return
      void this.#receive(event.data)
    })
    socket.addEventListener('error', () => {
      // The following close event carries the retry; the error frame itself may
      // hold the signed URL, so it is deliberately not inspected.
      if (this.#socket === socket) this.#diagnose({ category: 'connection', phase: 'error', errorKind: 'transport_error' })
    })
    socket.addEventListener('close', () => {
      if (this.#stopped || this.#socket !== socket) return
      this.#socket = null
      this.#clearPing()
      this.#scheduleReconnect()
    })
  }

  #startPing() {
    this.#clearPing()
    this.#pingTimer = setInterval(() => {
      const socket = this.#socket
      if (socket === null || socket.readyState !== 1) return
      try {
        socket.send(encodeFrame({
          method: FRAME_METHOD_CONTROL, service: this.#serviceId, headers: controlHeaders('ping'),
        }))
      } catch (error) {
        this.#logger?.warn?.(`feishu: keepalive failed: ${String(error)}`)
      }
    }, this.#pingIntervalMs)
    // Keepalive must not hold the event loop open on shutdown.
    this.#pingTimer.unref?.()
  }

  #clearPing() {
    if (this.#pingTimer !== null) {
      clearInterval(this.#pingTimer)
      this.#pingTimer = null
    }
  }

  #scheduleReconnect() {
    if (this.#stopped) return
    const delay = this.#backoffMs
    this.#backoffMs = Math.min(this.#backoffMs * 2, MAX_BACKOFF_MS)
    this.#publish(LISTENER_STATE.connecting, { attempt: this.#attempt, retryInMs: delay })
    this.#reconnectTimer = setTimeout(() => {
      this.#reconnectTimer = null
      void this.#connect()
    }, delay)
    this.#reconnectTimer.unref?.()
  }

  #fail(error) {
    const kind = error instanceof LongConnectionError ? error.kind : classify(error)
    const code = error instanceof LongConnectionError ? error.code : null
    this.#diagnose({ category: 'connection', phase: 'error', errorKind: kind, code })
    this.#publish(LISTENER_STATE.error, { errorKind: kind, code })
    this.#scheduleReconnect()
  }

  /**
   * Handle one inbound frame: answer control pings, acknowledge data events.
   * @param {ArrayBuffer|Uint8Array|string} data - raw frame.
   */
  async #receive(data) {
    let bytes
    if (data instanceof ArrayBuffer) bytes = new Uint8Array(data)
    else if (data instanceof Uint8Array) bytes = data
    else if (typeof data === 'string') bytes = new TextEncoder().encode(data)
    else return

    let frame
    try {
      frame = decodeFrame(bytes)
    } catch {
      this.#counts.errors += 1
      this.#diagnose({ category: 'frame', phase: 'error', errorKind: 'protocol_error' })
      return
    }

    if (frame.method === FRAME_METHOD_CONTROL) {
      if (frame.headers.get('type') === 'ping') this.#sendPong(frame)
      return
    }
    if (frame.method !== FRAME_METHOD_DATA) return

    this.#counts.received += 1
    const startedAt = Date.now()
    const type = frame.headers.get('type')
    if (type !== 'event') {
      // Card callbacks are not subscribed; acknowledge them without handling.
      this.#sendAck(frame, 200, startedAt)
      return
    }

    let accepted = false
    let handlerFailed = false
    try {
      const text = new TextDecoder('utf-8', { fatal: true }).decode(frame.payload)
      const parsed = JSON.parse(text)
      accepted = this.#onEvent(parsed) === true
      if (accepted) this.#counts.accepted += 1
      else this.#counts.filtered += 1
    } catch (error) {
      // Never surface the raw event or exception text: both can carry content.
      handlerFailed = true
      this.#counts.errors += 1
      this.#logger?.warn?.(`feishu: event handler failed: ${String(error)}`)
    }
    // A 500 makes Feishu redeliver, so a thrown handler is retried server-side.
    this.#sendAck(frame, handlerFailed ? 500 : 200, startedAt)
    this.#diagnose({ category: 'event', reason: accepted ? 'accepted' : 'filtered' })
  }

  #sendPong(frame) {
    const socket = this.#socket
    if (socket === null || socket.readyState !== 1) return
    try {
      socket.send(encodeFrame({
        method: FRAME_METHOD_CONTROL,
        service: frame.service,
        logId: frame.logId,
        headers: controlHeaders('pong'),
      }))
    } catch (error) {
      this.#logger?.warn?.(`feishu: pong failed: ${String(error)}`)
    }
  }

  #sendAck(frame, code, startedAt) {
    const socket = this.#socket
    if (socket === null || socket.readyState !== 1) return
    // The SDK's Response marshals to exactly these three fields; `data` stays
    // null because a message handler returns no result body.
    const response = { code, headers: null, data: null }
    try {
      socket.send(encodeFrame({
        method: frame.method,
        service: frame.service,
        seqId: frame.seqId,
        logId: frame.logId,
        // The server reads biz_rt (handler round-trip, milliseconds) from the
        // echoed frame headers to measure dispatch latency.
        headers: [...frame.headers, ['biz_rt', String(Date.now() - startedAt)]],
        payload: new TextEncoder().encode(JSON.stringify(response)),
      }))
    } catch (error) {
      this.#logger?.warn?.(`feishu: ack failed: ${String(error)}`)
    }
  }
}
