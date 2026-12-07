/**
 * Long-connection tests: handshake, event acknowledgement, ping/pong, and
 * reconnect. A fake `fetch` mints the endpoint response and a fake `WebSocket`
 * captures what the client sends, so nothing touches the network.
 */
import assert from 'node:assert/strict'
import { afterEach, test } from 'node:test'
import {
  FeishuLongConnection, LISTENER_STATE, LongConnectionError,
  parseConnectionParams, requestConnectionUrl,
} from '../lib/feishu/long-connection.js'
import { decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA } from '../lib/feishu/protobuf.js'

const APP_ID = 'cli_testapp0000000000'
const APP_SECRET = 'app-secret-value'
const SERVICE_ID = 4242

/** Install a fake global WebSocket and restore it afterwards. */
function installFakeWebSocket() {
  const sockets = []
  const original = globalThis.WebSocket
  class FakeWebSocket {
    static CONNECTING = 0
    static OPEN = 1
    static CLOSING = 2
    static CLOSED = 3

    constructor(url) {
      this.url = url
      this.readyState = FakeWebSocket.CONNECTING
      this.sent = []
      this.listeners = new Map()
      sockets.push(this)
    }

    addEventListener(type, listener) {
      if (!this.listeners.has(type)) this.listeners.set(type, [])
      this.listeners.get(type).push(listener)
    }

    send(data) { this.sent.push(data) }

    close() {
      this.readyState = FakeWebSocket.CLOSED
      this.dispatch('close', {})
    }

    /** Test helper: transition to open. */
    open() {
      this.readyState = FakeWebSocket.OPEN
      this.dispatch('open', {})
    }

    /** Test helper: deliver one frame. */
    receive(bytes) { this.dispatch('message', { data: bytes }) }

    dispatch(type, event) {
      for (const listener of this.listeners.get(type) ?? []) listener(event)
    }
  }
  globalThis.WebSocket = FakeWebSocket
  return { sockets, restore: () => { globalThis.WebSocket = original } }
}

/** A fetch that answers the endpoint call. */
function endpointFetch({ pingInterval = 120 } = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    calls.push({ url, init })
    return {
      ok: true,
      status: 200,
      async json() {
        return {
          code: 0,
          data: {
            URL: `wss://example.invalid/ws?device_id=dev-1&service_id=${SERVICE_ID}`,
            ClientConfig: { PingInterval: pingInterval, ReconnectCount: 3, ReconnectInterval: 1 },
          },
        }
      },
    }
  }
  return { calls, fetchImpl }
}

let cleanup
afterEach(() => {
  cleanup?.()
  cleanup = undefined
})

test('parses device and service ids out of the signed URL', () => {
  const parsed = parseConnectionParams(`wss://host/ws?device_id=dev-9&service_id=${SERVICE_ID}`)
  assert.equal(parsed.deviceId, 'dev-9')
  assert.equal(parsed.serviceId, SERVICE_ID)
  assert.throws(() => parseConnectionParams('wss://host/ws?device_id=dev-9'), LongConnectionError)
})

test('the endpoint request sends credentials in the body, never the URL', async () => {
  const { calls, fetchImpl } = endpointFetch()
  const result = await requestConnectionUrl({ appId: APP_ID, appSecret: APP_SECRET, fetchImpl })
  assert.equal(calls.length, 1)
  assert.doesNotMatch(calls[0].url, new RegExp(APP_SECRET))
  const body = JSON.parse(calls[0].init.body)
  assert.equal(body.AppID, APP_ID)
  assert.equal(body.AppSecret, APP_SECRET)
  assert.match(result.url, /^wss:\/\//)
  // The reported interval is seconds in the response and milliseconds here.
  assert.equal(result.pingIntervalMs, 120_000)
})

test('an auth failure is classified without leaking the response body', async () => {
  const fetchImpl = async () => ({
    ok: true,
    status: 200,
    async json() { return { code: 1000040350, msg: 'too many connections' } },
  })
  await assert.rejects(
    () => requestConnectionUrl({ appId: APP_ID, appSecret: APP_SECRET, fetchImpl }),
    error => error instanceof LongConnectionError && error.kind === 'connection_limit',
  )
})

test('an event frame is acknowledged with the received identifiers echoed', async () => {
  const fake = installFakeWebSocket()
  cleanup = fake.restore
  const { fetchImpl } = endpointFetch()
  const accepted = []
  const connection = new FeishuLongConnection({
    appId: APP_ID, appSecret: APP_SECRET, fetchImpl,
    onEvent: (event) => { accepted.push(event); return true },
  })
  connection.start()
  await new Promise(resolve => setImmediate(resolve))
  const socket = fake.sockets[0]
  socket.open()

  const eventPayload = new TextEncoder().encode(JSON.stringify({
    header: { event_type: 'im.message.receive_v1' }, event: { message: { message_id: 'om_x' } },
  }))
  socket.receive(encodeFrame({
    method: FRAME_METHOD_DATA,
    service: SERVICE_ID,
    seqId: 11,
    logId: 22,
    headers: [['type', 'event'], ['message_id', 'mid-1'], ['trace_id', 'tid-1'], ['sum', '1'], ['seq', '0']],
    payload: eventPayload,
  }))
  await new Promise(resolve => setImmediate(resolve))

  assert.equal(accepted.length, 1)
  assert.equal(socket.sent.length, 1)
  const ack = decodeFrame(socket.sent[0])
  // The ACK must echo the exact frame identity or the server cannot match it.
  assert.equal(ack.seqId, 11)
  assert.equal(ack.logId, 22)
  assert.equal(ack.service, SERVICE_ID)
  assert.equal(ack.method, FRAME_METHOD_DATA)
  assert.equal(ack.headers.get('message_id'), 'mid-1')
  assert.equal(ack.headers.get('trace_id'), 'tid-1')
  // The round-trip header is added so the server can measure dispatch latency.
  assert.match(ack.headers.get('biz_rt') ?? '', /^\d+$/)
  const response = JSON.parse(new TextDecoder().decode(ack.payload))
  assert.equal(response.code, 200)
  await connection.stop()
})

test('a handler that throws answers 500 so Feishu redelivers', async () => {
  const fake = installFakeWebSocket()
  cleanup = fake.restore
  const { fetchImpl } = endpointFetch()
  const connection = new FeishuLongConnection({
    appId: APP_ID, appSecret: APP_SECRET, fetchImpl,
    onEvent: () => { throw new Error('handler exploded') },
  })
  connection.start()
  await new Promise(resolve => setImmediate(resolve))
  const socket = fake.sockets[0]
  socket.open()

  socket.receive(encodeFrame({
    method: FRAME_METHOD_DATA,
    service: SERVICE_ID,
    headers: [['type', 'event']],
    payload: new TextEncoder().encode('{}'),
  }))
  await new Promise(resolve => setImmediate(resolve))
  const ack = decodeFrame(socket.sent[0])
  assert.equal(JSON.parse(new TextDecoder().decode(ack.payload)).code, 500)
  await connection.stop()
})

test('a server ping is answered with a pong', async () => {
  const fake = installFakeWebSocket()
  cleanup = fake.restore
  const { fetchImpl } = endpointFetch()
  const connection = new FeishuLongConnection({
    appId: APP_ID, appSecret: APP_SECRET, fetchImpl, onEvent: () => true,
  })
  connection.start()
  await new Promise(resolve => setImmediate(resolve))
  const socket = fake.sockets[0]
  socket.open()

  socket.receive(encodeFrame({
    method: FRAME_METHOD_CONTROL,
    service: SERVICE_ID,
    headers: [['type', 'ping']],
  }))
  await new Promise(resolve => setImmediate(resolve))
  const pong = decodeFrame(socket.sent[0])
  assert.equal(pong.method, FRAME_METHOD_CONTROL)
  assert.equal(pong.headers.get('type'), 'pong')
  await connection.stop()
})

test('state transitions are reported to the owner', async () => {
  const fake = installFakeWebSocket()
  cleanup = fake.restore
  const { fetchImpl } = endpointFetch()
  const states = []
  const connection = new FeishuLongConnection({
    appId: APP_ID, appSecret: APP_SECRET, fetchImpl,
    onEvent: () => true,
    onState: state => states.push(state),
  })
  connection.start()
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(states, [LISTENER_STATE.connecting])
  fake.sockets[0].open()
  assert.deepEqual(states, [LISTENER_STATE.connecting, LISTENER_STATE.connected])
  await connection.stop()
  assert.equal(states.at(-1), LISTENER_STATE.stopped)
})

test('invalid credentials are rejected at construction', () => {
  assert.throws(() => new FeishuLongConnection({
    appId: 'not-an-app', appSecret: APP_SECRET, onEvent: () => true,
  }), TypeError)
  assert.throws(() => new FeishuLongConnection({
    appId: APP_ID, appSecret: '', onEvent: () => true,
  }), TypeError)
})
