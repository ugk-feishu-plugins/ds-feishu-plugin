/**
 * HTTP routes backing the Feishu config page.
 *
 * Security has one home, here. Every route asks the composition's `connection`
 * service for a rejection first: its Host/Origin fence defeats DNS rebinding and
 * cross-site calls, and its browser authentication gates every caller. On top of
 * that fence each handler validates its body at the wire — media type, a byte
 * ceiling, and field shapes — and every response is `no-store` because binding
 * state is a live fact.
 *
 * The routes never return the app secret. The page can report whether a secret
 * is stored; it can never read one back.
 *
 * @module lib/routes
 */

import { FeishuError } from './feishu/rest.js'

/** Route prefix, mounted as one exact and one prefix route. */
const ROUTE_PREFIX = '/dsh-feishu'

/** Request bodies here are small JSON objects; anything larger is hostile. */
const MAX_BODY_BYTES = 64 * 1024

/** Stable route paths, shared with the Client half. */
export const ROUTES = Object.freeze({
  status: `${ROUTE_PREFIX}/status`,
  pair: `${ROUTE_PREFIX}/pair`,
  cancelPairing: `${ROUTE_PREFIX}/pair/cancel`,
  start: `${ROUTE_PREFIX}/start`,
  stop: `${ROUTE_PREFIX}/stop`,
  settings: `${ROUTE_PREFIX}/settings`,
  unbind: `${ROUTE_PREFIX}/unbind`,
  retry: `${ROUTE_PREFIX}/retry`,
  handoffCandidates: `${ROUTE_PREFIX}/handoff/candidates`,
  handoffTake: `${ROUTE_PREFIX}/handoff/take`,
})

/**
 * Send one JSON response.
 * @param {object} res - Node response.
 * @param {number} status - HTTP status.
 * @param {unknown} payload - JSON payload.
 */
function sendJson(res, status, payload) {
  res.statusCode = status
  res.setHeader('content-type', 'application/json; charset=utf-8')
  // Binding state is live; a cached copy would mislead the page.
  res.setHeader('cache-control', 'no-store')
  res.end(JSON.stringify(payload))
}

/**
 * Send a 405 with the route's supported method.
 * @param {object} res - Node response.
 * @param {string} allow - the allowed method.
 */
function sendMethodNotAllowed(res, allow) {
  res.statusCode = 405
  res.setHeader('allow', allow)
  res.end()
}

/**
 * Collect a bounded request body as UTF-8 text.
 * @param {object} req - Node request.
 * @returns {Promise<string|null>} the body, or null past the ceiling.
 */
async function readBoundedBody(req) {
  const chunks = []
  let size = 0
  for await (const chunk of req) {
    size += chunk.byteLength
    if (size > MAX_BODY_BYTES) {
      // Drain so the refusal is a readable response, not a socket cut.
      req.resume()
      return null
    }
    chunks.push(chunk)
  }
  return Buffer.concat(chunks, size).toString('utf8')
}

/**
 * Parse a JSON object body, rejecting anything else.
 * @param {string} text - raw body text.
 * @returns {object|null} the parsed object, or null.
 */
function parseJsonObject(text) {
  try {
    const value = JSON.parse(text)
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? value : null
  } catch {
    return null
  }
}

/**
 * Validate the `content-type` essence of a mutating request.
 * @param {object} req - Node request.
 * @returns {boolean} whether the body is JSON.
 */
function isJsonRequest(req) {
  const essence = String(req.headers['content-type']).split(';', 1)[0]?.trim().toLowerCase()
  return essence === 'application/json'
}

/**
 * Turn any thrown value into a stable failure payload.
 *
 * Upstream text is never echoed: a Feishu error message can contain request
 * detail, and an unexpected error can contain a path. Only the plugin's own
 * messages and business codes are surfaced.
 *
 * @param {unknown} error - the thrown value.
 * @returns {{status: number, payload: object}} the response to send.
 */
function failure(error) {
  if (error instanceof FeishuError) {
    return {
      status: 502,
      payload: { ok: false, code: error.code === null ? 'feishu-error' : 'feishu-error', message: error.message },
    }
  }
  const message = error instanceof Error ? error.message : ''
  // Errors raised by this plugin are already user-facing Chinese sentences.
  const safe = /[\u4e00-\u9fff]/.test(message) ? message : '飞书操作未完成，请检查绑定与网络后重试。'
  return { status: 400, payload: { ok: false, code: 'operation-failed', message: safe } }
}

/**
 * Register every config route.
 *
 * @param {object} ctx - plugin context.
 * @param {object} deps - shared state.
 * @param {object} deps.registry - the bridge registry.
 * @param {string} deps.defaultTier - tier applied to a new binding.
 * @param {object} deps.logger - DSH logger.
 */
export function registerRoutes(ctx, { registry, defaultTier, logger }) {
  const webServer = ctx.get('webServer')
  if (webServer === undefined) {
    // `webServer` is a declared inject dependency, so absence here means the
    // registration raced the service rather than the host lacking it.
    logger.warn('feishu: the webServer service was absent at route registration; the config page routes are unavailable.')
    return
  }
  const connection = ctx.get('connection')

  /**
   * Ask the composition's trust fence whether this request may proceed.
   * @param {object} req - Node request.
   * @param {object} res - Node response.
   * @returns {boolean} true when the request was rejected.
   */
  const rejected = (req, res) => {
    if (connection === undefined) {
      // Without the fence there is no way to authenticate the caller, so the
      // routes refuse rather than exposing binding control to any local page.
      // `connection` is a declared inject dependency, so this is not a host
      // that lacks the service — it is a route registration that ran before
      // the service existed. Say so: "the host provides no trust service"
      // sends a reader hunting the wrong thing.
      logger.warn('feishu: the connection service was absent at route registration; every config route will answer 503.')
      sendJson(res, 503, {
        ok: false,
        code: 'no-trust-fence',
        message: '配置页路由注册时未等到连接信任服务，请重新加载插件。',
      })
      return true
    }
    const rejection = connection.requestRejection(req)
    if (rejection === undefined) return false
    res.statusCode = rejection
    res.end()
    return true
  }

  /**
   * Resolve the session this request addresses.
   *
   * The page is opened from one session and passes that id explicitly; the id
   * is validated against the live Session registry, so a page cannot address an
   * arbitrary id that was never a session.
   *
   * @param {string} sessionId - requested session id.
   * @returns {object} the bridge for that session.
   */
  const bridgeOf = (sessionId) => {
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
      throw new Error('会话标识无效。')
    }
    return registry.bridgeFor(sessionId)
  }

  /**
   * Wrap one mutating handler with method, fence, and body validation.
   * @param {Function} handler - receives (body, req) and returns a payload.
   * @returns {Function} a Node route handler.
   */
  const mutation = handler => async (req, res) => {
    if (rejected(req, res)) return
    if (req.method !== 'POST') {
      sendMethodNotAllowed(res, 'POST')
      return
    }
    if (!isJsonRequest(req)) {
      sendJson(res, 415, { ok: false, code: 'unsupported-media-type', message: '请求必须使用 application/json。' })
      return
    }
    let text
    try {
      text = await readBoundedBody(req)
    } catch {
      sendJson(res, 400, { ok: false, code: 'bad-request', message: '请求正文无法读取。' })
      return
    }
    if (text === null) {
      sendJson(res, 413, { ok: false, code: 'payload-too-large', message: '请求正文过大。' })
      return
    }
    const body = parseJsonObject(text)
    if (body === null) {
      sendJson(res, 400, { ok: false, code: 'bad-request', message: '请求正文必须是 JSON 对象。' })
      return
    }
    try {
      sendJson(res, 200, { ok: true, ...await handler(body, req) })
    } catch (error) {
      const { status, payload } = failure(error)
      sendJson(res, status, payload)
    }
  }

  /**
   * Wrap one read handler with method and fence checks.
   * @param {Function} handler - receives (query, req) and returns a payload.
   * @returns {Function} a Node route handler.
   */
  const query = handler => async (req, res) => {
    if (rejected(req, res)) return
    if (req.method !== 'GET') {
      sendMethodNotAllowed(res, 'GET')
      return
    }
    try {
      const url = new URL(String(req.url), 'http://localhost')
      sendJson(res, 200, { ok: true, ...await handler(url.searchParams, req) })
    } catch (error) {
      const { status, payload } = failure(error)
      sendJson(res, status, payload)
    }
  }

  const register = (path, handler, label) => {
    ctx.effect(() => webServer.register({ kind: 'exact', path, handler }), `feishu: ${label}`)
  }

  register(ROUTES.status, query(async (params) => {
    const sessionId = params.get('sessionId') ?? ''
    return { status: bridgeOf(sessionId).snapshot() }
  }), `GET ${ROUTES.status}`)

  register(ROUTES.pair, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    const { appId, appSecret } = body
    if (typeof appId !== 'string' || typeof appSecret !== 'string') {
      throw new Error('App ID 与 App Secret 都必须填写。')
    }
    registry.assertAppAvailable(body.sessionId, appId)
    try {
      const pairing = await bridge.beginPairing({ appId, appSecret })
      return { pairing }
    } catch (error) {
      registry.releaseApp(appId)
      throw error
    }
  }), `POST ${ROUTES.pair}`)

  register(ROUTES.cancelPairing, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    await bridge.cancelPairing()
    return { status: bridge.snapshot() }
  }), `POST ${ROUTES.cancelPairing}`)

  register(ROUTES.start, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    await bridge.startListening()
    return { status: bridge.snapshot() }
  }), `POST ${ROUTES.start}`)

  register(ROUTES.stop, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    await bridge.stopListening()
    return { status: bridge.snapshot() }
  }), `POST ${ROUTES.stop}`)

  register(ROUTES.settings, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    const patch = {}
    if (body.allowBotMentions !== undefined) patch.allowBotMentions = body.allowBotMentions
    if (body.automationTier !== undefined) patch.automationTier = body.automationTier
    if (body.deliveryMode !== undefined) patch.deliveryMode = body.deliveryMode
    if (body.autoAcknowledge !== undefined) patch.autoAcknowledge = body.autoAcknowledge
    return { status: await bridge.updateSettings(patch) }
  }), `POST ${ROUTES.settings}`)

  register(ROUTES.retry, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    const outcome = await bridge.retryDelivery(body.taskId)
    return { outcome, status: bridge.snapshot() }
  }), `POST ${ROUTES.retry}`)

  register(ROUTES.unbind, mutation(async (body) => {
    const bridge = bridgeOf(body.sessionId)
    const appId = bridge.snapshot().binding?.appId
    await bridge.unbind()
    if (typeof appId === 'string') registry.releaseApp(appId)
    return { status: bridge.snapshot() }
  }), `POST ${ROUTES.unbind}`)

  // List the bindings another session could take over. This is how a new session
  // offers "reuse a bot you already configured" instead of asking for the App ID
  // and secret again.
  register(ROUTES.handoffCandidates, query(async (params) => {
    const sessionId = params.get('sessionId') ?? ''
    if (typeof sessionId !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/.test(sessionId)) {
      throw new Error('会话标识无效。')
    }
    return { candidates: await registry.handoffCandidates(sessionId) }
  }), `GET ${ROUTES.handoffCandidates}`)

  register(ROUTES.handoffTake, mutation(async (body) => {
    const target = bridgeOf(body.sessionId)
    if (typeof body.fromSessionId !== 'string' || body.fromSessionId === '') {
      throw new Error('请选择要接力的原绑定。')
    }
    const status = await registry.takeOverBinding({
      fromSessionId: body.fromSessionId,
      toSessionId: body.sessionId,
      ...(typeof body.appId === 'string' ? { expectedAppId: body.appId } : {}),
    })
    void target
    return { status }
  }), `POST ${ROUTES.handoffTake}`)

  logger.info(`feishu: config routes registered under ${ROUTE_PREFIX} (default tier ${defaultTier})`)
}
