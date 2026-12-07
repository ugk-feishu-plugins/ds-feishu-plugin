/**
 * Handoff tests: a new session adopts a bot another session already configured,
 * so the user never re-enters the App ID and secret.
 *
 * The critical properties are (1) the secret moves rather than being copied to
 * two places, (2) the source really stops receiving, and (3) the task history
 * travels so an in-flight group thread stays answerable.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { FeishuBridge, FeishuBridgeRegistry } from '../lib/bridge.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'

let dataDir
let messageCounter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-handoff-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/** A fake REST client. */
const fakeClient = () => ({
  async botInfo() { return { openId: BOT, name: 'build-bot' } },
  async replyText() { return { messageId: 'om_reply00000000000000000000000' } },
})

/** A recording connection factory. */
function connections(created) {
  return (options) => {
    const record = { options, stopped: false }
    created.push(record)
    return {
      start() {},
      async stop() { record.stopped = true },
      counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
    }
  }
}

/**
 * Build a registry over a shared secret map, so a handoff can move a secret.
 * @param {object} [options] - overrides.
 */
function makeRegistry({ agent = { session: { header: { id: 's' } }, followup() {}, steer() {} } } = {}) {
  const secrets = new Map()
  const created = []
  const registry = new FeishuBridgeRegistry({
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent }),
    secrets: {
      resolve: async owner => secrets.get(owner) ?? null,
      save: async (owner, value) => { secrets.set(owner, value) },
      remove: async (owner) => { secrets.delete(owner) },
    },
    createClient: () => fakeClient(),
    createConnection: connections(created),
  })
  return { registry, secrets, created }
}

/** A valid inbound event with a unique id. */
function groupEvent() {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_auto${String(++messageCounter).padStart(26, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 do the thing' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
}

/** Wait for a bridge condition. */
async function waitFor(bridge, predicate) {
  const deadline = Date.now() + 15_000
  for (;;) {
    if (predicate(bridge.snapshot())) return
    if (Date.now() > deadline) throw new Error('timed out waiting for bridge state')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Pair one bridge so it holds a real binding. */
async function pair(bridge) {
  const { pairCode } = await bridge.beginPairing({ appId: 'cli_shared', appSecret: 'the-secret' })
  bridge.acceptEvent({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_pair${String(++messageCounter).padStart(24, '0')}`,
        chat_id: CHAT, chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 ${pairCode}` }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }, { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(bridge, snapshot => snapshot.configured)
}

/** Deliver one task and wait for it to settle. */
async function deliverOne(bridge) {
  const before = bridge.snapshot().jobs.total
  bridge.acceptEvent(groupEvent(), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  await waitFor(bridge, snapshot => snapshot.jobs.total > before)
  await waitFor(bridge, () => bridge.listPendingJobs()[0]?.status !== 'received')
}

test('a configured binding is offered as a handoff candidate', async () => {
  const { registry } = makeRegistry()
  const source = registry.bridgeFor('session-source')
  await pair(source)

  const candidates = await registry.handoffCandidates('session-new')
  assert.equal(candidates.length, 1)
  const [candidate] = candidates
  assert.equal(candidate.appId, 'cli_shared')
  assert.equal(candidate.chatId, CHAT)
  assert.equal(candidate.botName, 'build-bot')
  // The description must never carry the secret.
  assert.equal('appSecret' in candidate, false)
  assert.doesNotMatch(JSON.stringify(candidate), /the-secret/)
})

test('the asking session is not offered its own binding', async () => {
  const { registry } = makeRegistry()
  const source = registry.bridgeFor('session-self')
  await pair(source)
  const candidates = await registry.handoffCandidates('session-self')
  assert.deepEqual(candidates, [])
})

test('an unbound session is not a candidate', async () => {
  const { registry } = makeRegistry()
  registry.bridgeFor('session-empty')
  const candidates = await registry.handoffCandidates('session-new')
  assert.deepEqual(candidates, [])
})

test('a takeover moves the binding, the secret, and the tasks', async () => {
  const { registry, secrets } = makeRegistry()
  const source = registry.bridgeFor('session-from')
  await pair(source)
  await deliverOne(source)
  const sourceJobs = source.snapshot().jobs.total
  assert.equal(sourceJobs, 1)

  const status = await registry.takeOverBinding({
    fromSessionId: 'session-from',
    toSessionId: 'session-to',
    expectedAppId: 'cli_shared',
  })

  // The target now holds the binding, with the same group and bot.
  assert.equal(status.configured, true)
  assert.equal(status.binding.chatId, CHAT)
  assert.equal(status.binding.appId, 'cli_shared')
  // The task history travelled, so an in-flight thread stays answerable.
  assert.equal(status.jobs.total, sourceJobs)

  // The secret moved: it exists under the target's key and not the source's.
  assert.equal(secrets.get('session-to'), 'the-secret')
  assert.equal(secrets.has('session-from'), false)

  // The source is released.
  const released = registry.bridgeFor('session-from').snapshot()
  assert.equal(released.configured, false)
  assert.equal(released.jobs.total, 0)
})

test('the source stops listening after a takeover', async () => {
  const { registry, created } = makeRegistry()
  const source = registry.bridgeFor('session-from')
  await pair(source)
  const beforeCount = created.length

  await registry.takeOverBinding({ fromSessionId: 'session-from', toSessionId: 'session-to' })

  // Every connection the source opened is stopped.
  for (const record of created.slice(0, beforeCount)) {
    assert.equal(record.stopped, true, 'the source connection must be stopped')
  }
  // The target opened its own connection with the same group.
  const last = created.at(-1)
  assert.equal(last.options.chatId, CHAT)
})

test('a takeover refuses when the source has no binding', async () => {
  const { registry } = makeRegistry()
  registry.bridgeFor('session-empty')
  await assert.rejects(
    () => registry.takeOverBinding({ fromSessionId: 'session-empty', toSessionId: 'session-new' }),
    /没有可接力的飞书绑定/,
  )
})

test('a takeover refuses when the target already has a binding', async () => {
  const { registry } = makeRegistry()
  const source = registry.bridgeFor('session-from')
  await pair(source)
  const target = registry.bridgeFor('session-to')
  await pair(target)
  await assert.rejects(
    () => registry.takeOverBinding({ fromSessionId: 'session-from', toSessionId: 'session-to' }),
    /已有绑定/,
  )
  // Nothing was disturbed.
  assert.equal(source.snapshot().configured, true)
  assert.equal(target.snapshot().configured, true)
})

test('a takeover refuses a changed app id', async () => {
  const { registry } = makeRegistry()
  const source = registry.bridgeFor('session-from')
  await pair(source)
  await assert.rejects(
    () => registry.takeOverBinding({
      fromSessionId: 'session-from',
      toSessionId: 'session-to',
      expectedAppId: 'cli_different',
    }),
    /App ID 已变化/,
  )
})

test('a takeover refuses the same session on both sides', async () => {
  const { registry } = makeRegistry()
  await assert.rejects(
    () => registry.takeOverBinding({ fromSessionId: 'same', toSessionId: 'same' }),
    /不能相同/,
  )
})

test('the adopted binding survives a restart', async () => {
  const { registry, secrets } = makeRegistry()
  const source = registry.bridgeFor('session-persist-from')
  await pair(source)
  await deliverOne(source)
  await registry.takeOverBinding({
    fromSessionId: 'session-persist-from',
    toSessionId: 'session-persist-to',
  })

  // A fresh bridge over the same data directory sees the adopted binding.
  const reopened = new FeishuBridge({
    sessionId: 'session-persist-to',
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: { session: { header: { id: 's' } }, followup() {}, steer() {} } }),
    resolveSecret: async owner => secrets.get(owner) ?? null,
    saveSecret: async (owner, value) => { secrets.set(owner, value) },
    deleteSecret: async (owner) => { secrets.delete(owner) },
    createClient: () => fakeClient(),
    createConnection: connections([]),
  })
  await reopened.initialize()
  const snapshot = reopened.snapshot()
  assert.equal(snapshot.configured, true)
  assert.equal(snapshot.binding.chatId, CHAT)
  assert.equal(snapshot.jobs.total, 1)

  // The binding file on disk carries the adopted group, and no secret.
  const raw = await readFile(join(dataDir, 'bindings', 'session-persist-to', 'binding.json'), 'utf8')
  assert.match(raw, new RegExp(CHAT))
  assert.doesNotMatch(raw, /the-secret/)
})
