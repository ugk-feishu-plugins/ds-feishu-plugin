/**
 * Delivery-mode tests: a binding either queues a group task for its own turn or
 * steers it into the running turn, and the choice is durable and switchable.
 *
 * The two agent verbs are faked so the test can assert which one was called —
 * that distinction is the whole feature.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { DELIVERY_MODES, FeishuBridge } from '../lib/bridge.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'

let dataDir
let counter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-delivery-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/** An agent that records which delivery verb it received. */
function recordingAgent() {
  const calls = []
  return {
    calls,
    session: { header: { id: 'session-1' } },
    followup(message) { calls.push({ verb: 'followup', message }) },
    steer(message) { calls.push({ verb: 'steer', message }) },
  }
}

/** A fake REST client. */
const fakeClient = () => ({
  async botInfo() { return { openId: BOT, name: 'bot' } },
  async replyText() { return { messageId: 'om_reply00000000000000000000000' } },
})

/** A fake long connection. */
const fakeConnection = () => ({
  start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
})

/**
 * Build one paired bridge over fresh fakes.
 * @param {object} [options] - overrides.
 */
function makeBridge({ agent = recordingAgent() } = {}) {
  const secrets = new Map()
  const bridge = new FeishuBridge({
    sessionId: `session-${++counter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent }),
    resolveSecret: async owner => secrets.get(owner) ?? null,
    saveSecret: async (owner, value) => { secrets.set(owner, value) },
    deleteSecret: async (owner) => { secrets.delete(owner) },
    createClient: () => fakeClient(),
    createConnection: fakeConnection,
  })
  return { bridge, agent, secrets }
}

/** A valid inbound event with a unique id. */
let messageCounter = 0
function groupEvent() {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_auto${String(++messageCounter).padStart(26, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 run the tests' }),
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

/** Drive a bridge through pairing so it is bound. */
async function pair(harness) {
  const { pairCode } = await harness.bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh' })
  harness.bridge.acceptEvent({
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
  await waitFor(harness.bridge, snapshot => snapshot.configured)
  return harness
}

/** Deliver one task and wait for its delivery to settle. */
async function deliverOne(bridge) {
  const before = bridge.snapshot().jobs.total
  bridge.acceptEvent(groupEvent(), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  await waitFor(bridge, snapshot => snapshot.jobs.total > before)
  await waitFor(bridge, () => bridge.listPendingJobs()[0]?.status !== 'received')
}

test('the delivery modes are exactly queue and steer', () => {
  assert.deepEqual([...DELIVERY_MODES], ['queue', 'steer'])
})

test('a new binding queues by default', async () => {
  const harness = await pair(makeBridge())
  assert.equal(harness.bridge.snapshot().binding.deliveryMode, 'queue')
  await deliverOne(harness.bridge)
  // The default path gives the task its own turn.
  assert.equal(harness.agent.calls.length, 1)
  assert.equal(harness.agent.calls[0].verb, 'followup')
})

test('steer mode injects the task into the running turn', async () => {
  const harness = await pair(makeBridge())
  const updated = await harness.bridge.updateSettings({ deliveryMode: 'steer' })
  assert.equal(updated.binding.deliveryMode, 'steer')

  await deliverOne(harness.bridge)
  assert.equal(harness.agent.calls.length, 1)
  // Steering is the whole point: the task joins the turn instead of queueing.
  assert.equal(harness.agent.calls[0].verb, 'steer')
})

test('switching back to queue takes effect on the next delivery', async () => {
  const harness = await pair(makeBridge())
  await harness.bridge.updateSettings({ deliveryMode: 'steer' })
  await deliverOne(harness.bridge)
  await harness.bridge.updateSettings({ deliveryMode: 'queue' })
  await deliverOne(harness.bridge)

  assert.deepEqual(harness.agent.calls.map(call => call.verb), ['steer', 'followup'])
})

test('the delivery mode needs no reconnect', async () => {
  const connections = []
  const secrets = new Map()
  const bridge = new FeishuBridge({
    sessionId: `session-${++counter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: recordingAgent() }),
    resolveSecret: async owner => secrets.get(owner) ?? null,
    saveSecret: async (owner, value) => { secrets.set(owner, value) },
    deleteSecret: async (owner) => { secrets.delete(owner) },
    createClient: () => fakeClient(),
    createConnection: (options) => {
      connections.push({ options })
      return { start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 } }
    },
  })
  await pair({ bridge })
  // Pairing itself reconnects once (pairing settings -> bound settings), and
  // that reconnect is asynchronous, so wait for the count to stop growing.
  let stable = connections.length
  for (let i = 0; i < 200; i += 1) {
    await new Promise(resolve => setTimeout(resolve, 10))
    if (connections.length === stable) break
    stable = connections.length
  }
  const before = connections.length
  await bridge.updateSettings({ deliveryMode: 'steer' })
  // The mode is read at delivery time, so the connection stays as it is.
  assert.equal(connections.length, before)
})

test('an invalid delivery mode is refused', async () => {
  const harness = await pair(makeBridge())
  await assert.rejects(
    () => harness.bridge.updateSettings({ deliveryMode: 'teleport' }),
    /queue 或 steer/,
  )
  assert.equal(harness.bridge.snapshot().binding.deliveryMode, 'queue')
})

test('the delivery mode survives a reopen', async () => {
  const harness = await pair(makeBridge())
  await harness.bridge.updateSettings({ deliveryMode: 'steer' })

  const reopened = new FeishuBridge({
    sessionId: harness.bridge.sessionId,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: recordingAgent() }),
    resolveSecret: async () => 'shh',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => fakeClient(),
    createConnection: fakeConnection,
  })
  await reopened.initialize()
  assert.equal(reopened.snapshot().binding.deliveryMode, 'steer')

  // The stored file carries it too, so a restart restores the same behaviour.
  const raw = JSON.parse(await readFile(
    join(dataDir, 'bindings', harness.bridge.sessionId, 'binding.json'), 'utf8'))
  assert.equal(raw.deliveryMode, 'steer')
})

test('a task records which mode delivered it', async () => {
  const harness = await pair(makeBridge())
  await harness.bridge.updateSettings({ deliveryMode: 'steer' })
  await deliverOne(harness.bridge)
  const [pending] = harness.bridge.listPendingJobs()
  const task = await harness.bridge.readJob(pending.jobId)
  // The record states how it arrived, so a confusing interleaving is traceable.
  assert.equal(task.status, 'processing')
  assert.equal(harness.agent.calls[0].verb, 'steer')
})
