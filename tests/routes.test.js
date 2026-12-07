/**
 * Config-route tests: the trust fence, method and media-type validation, body
 * ceiling, and the promise that a secret is never returned.
 *
 * A fake `webServer` captures registrations and a fake `connection` decides
 * rejection, so no real HTTP server is started.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { registerRoutes, ROUTES } from '../lib/routes.js'
import { FeishuBridgeRegistry } from '../lib/bridge.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'

let dataDir
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-routes-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/** A fake Agent that accepts deliveries. */
const fakeAgent = () => ({
  session: { header: { id: 'session-routes' } },
  followup() {},
})

/** A fake REST client whose bot identity is fixed. */
const fakeClient = () => ({
  async botInfo() { return { openId: BOT, name: 'bot' } },
  async replyText() { return { messageId: 'om_reply00000000000000000000000' } },
})

/** A fake long connection that never dials. */
const fakeConnection = () => ({ start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 } })

/**
 * Build a registry plus the route table, with a controllable trust fence.
 * @param {object} [options] - overrides.
 */
function harness({ reject = undefined } = {}) {
  const secrets = new Map()
  const registry = new FeishuBridgeRegistry({
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: fakeAgent() }),
    secrets: {
      resolve: async owner => secrets.get(owner) ?? null,
      save: async (owner, value) => { secrets.set(owner, value) },
      remove: async (owner) => { secrets.delete(owner) },
    },
    createClient: () => fakeClient(),
    createConnection: fakeConnection,
  })
  const table = new Map()
  const ctx = {
    get(name) {
      if (name === 'webServer') {
        return {
          register(route) {
            table.set(route.path, route.handler)
            return () => { table.delete(route.path) }
          },
        }
      }
      if (name === 'connection') return { requestRejection: () => reject }
      return undefined
    },
    effect(fn) { fn(); return () => {} },
  }
  registerRoutes(ctx, { registry, defaultTier: 'A', logger: { info() {}, warn() {} } })
  return { table, registry, secrets }
}

/**
 * Invoke one captured route with a synthetic request.
 * @param {Function} handler - route handler.
 * @param {object} [options] - request shape.
 */
async function invoke(handler, {
  method = 'GET', url = ROUTES.status, body = undefined, contentType = 'application/json', headers = {},
} = {}) {
  const chunks = body === undefined ? [] : [Buffer.from(body, 'utf8')]
  const req = {
    method,
    url,
    headers: { ...(body === undefined ? {} : { 'content-type': contentType }), ...headers },
    async *[Symbol.asyncIterator]() { for (const chunk of chunks) yield chunk },
    resume() {},
  }
  const result = { statusCode: 200, headers: {}, body: '' }
  const res = {
    set statusCode(value) { result.statusCode = value },
    get statusCode() { return result.statusCode },
    setHeader(name, value) { result.headers[name] = value },
    end(payload) { result.body = payload ?? '' },
  }
  await handler(req, res)
  let parsed = null
  try { parsed = JSON.parse(result.body) } catch { parsed = null }
  return { ...result, json: parsed }
}

test('every route refuses a request the trust fence rejects', async () => {
  const { table } = harness({ reject: 401 })
  for (const [path, handler] of table) {
    const result = await invoke(handler, { method: path === ROUTES.status ? 'GET' : 'POST' })
    assert.equal(result.statusCode, 401, `${path} must be refused`)
  }
})

test('routes refuse to run without a trust fence at all', async () => {
  const table = new Map()
  const registry = new FeishuBridgeRegistry({
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: fakeAgent() }),
    secrets: { resolve: async () => null, save: async () => {}, remove: async () => {} },
    createClient: () => fakeClient(),
    createConnection: fakeConnection,
  })
  registerRoutes({
    get: name => (name === 'webServer'
      ? { register(route) { table.set(route.path, route.handler); return () => {} } }
      : undefined),
    effect: fn => { fn(); return () => {} },
  }, { registry, defaultTier: 'A', logger: { info() {}, warn() {} } })
  const result = await invoke(table.get(ROUTES.status))
  // Without the fence there is no way to authenticate the caller.
  assert.equal(result.statusCode, 503)
})

test('a mutating route enforces method, media type, and the body ceiling', async () => {
  const { table } = harness()
  const handler = table.get(ROUTES.pair)

  const wrongMethod = await invoke(handler, { method: 'GET' })
  assert.equal(wrongMethod.statusCode, 405)
  assert.equal(wrongMethod.headers.allow, 'POST')

  const wrongType = await invoke(handler, {
    method: 'POST', body: '{}', contentType: 'text/plain',
  })
  assert.equal(wrongType.statusCode, 415)

  const badJson = await invoke(handler, { method: 'POST', body: 'not json' })
  assert.equal(badJson.statusCode, 400)

  const oversized = await invoke(handler, {
    method: 'POST', body: JSON.stringify({ pad: 'x'.repeat(70 * 1024) }),
  })
  assert.equal(oversized.statusCode, 413)
})

test('an invalid session id is refused', async () => {
  const { table } = harness()
  const result = await invoke(table.get(ROUTES.status), {
    url: `${ROUTES.status}?sessionId=${encodeURIComponent('../escape')}`,
  })
  assert.equal(result.statusCode, 400)
  assert.equal(result.json.ok, false)
})

test('status reports a fresh session as unbound', async () => {
  const { table } = harness()
  const result = await invoke(table.get(ROUTES.status), {
    url: `${ROUTES.status}?sessionId=session-fresh`,
  })
  assert.equal(result.statusCode, 200)
  assert.equal(result.json.ok, true)
  assert.equal(result.json.status.configured, false)
  assert.equal(result.json.status.state, 'stopped')
})

test('pairing returns a code and never echoes the secret', async () => {
  const { table } = harness()
  const result = await invoke(table.get(ROUTES.pair), {
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-pair', appId: 'cli_test', appSecret: 'super-secret' }),
  })
  assert.equal(result.statusCode, 200)
  assert.match(result.json.pairing.pairCode, /^\d{6}$/)
  // The secret must not appear anywhere in the response.
  assert.doesNotMatch(result.body, /super-secret/)

  // The status view also never carries a secret.
  const status = await invoke(table.get(ROUTES.status), {
    url: `${ROUTES.status}?sessionId=session-pair`,
  })
  assert.doesNotMatch(status.body, /super-secret/)
})

test('a second session cannot claim an app id already in use', async () => {
  const { table } = harness()
  const first = await invoke(table.get(ROUTES.pair), {
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-a', appId: 'cli_shared', appSecret: 'x' }),
  })
  assert.equal(first.statusCode, 200)
  const second = await invoke(table.get(ROUTES.pair), {
    method: 'POST',
    body: JSON.stringify({ sessionId: 'session-b', appId: 'cli_shared', appSecret: 'x' }),
  })
  assert.equal(second.statusCode, 400)
  assert.equal(second.json.ok, false)
})

test('every registered route answers no-store', async () => {
  const { table } = harness()
  for (const [path, handler] of table) {
    // The status and handoff-candidates reads are GET; every other route mutates.
    const readOnly = path === ROUTES.status || path === ROUTES.handoffCandidates
    const result = await invoke(handler, { method: readOnly ? 'GET' : 'POST' })
    assert.equal(result.headers['cache-control'], 'no-store', `${path} must not be cached`)
  }
})
