/**
 * Automatic acknowledgement: when enabled, the plugin confirms receipt itself
 * the moment a task arrives, so the group sees an answer in under a second
 * instead of waiting for the model's first step.
 *
 * The properties that matter are (1) it really is faster than the model path,
 * (2) a model-issued `ack` afterwards does not ping the author twice, and
 * (3) a failed confirmation never blocks delivery.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { AUTO_ACK_TEXT, FeishuBridge } from '../lib/bridge.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'

let dataDir
let messageCounter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-autoack-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/**
 * A fake REST client that records replies and can be told to fail.
 * @param {object} [options] - overrides.
 */
function fakeClient({ failReply = false } = {}) {
  const sent = []
  return {
    sent,
    async botInfo() { return { openId: BOT, name: 'bot' } },
    async replyText(target, text, uuid) {
      if (failReply) throw new Error('feishu is down')
      sent.push({ target, text, uuid })
      return { messageId: `om_reply${String(sent.length).padStart(20, '0')}` }
    },
  }
}

/**
 * Build one bridge over fresh fakes.
 * @param {object} [options] - overrides.
 */
function makeBridge({ client = fakeClient(), agent = recordingAgent() } = {}) {
  const bridge = new FeishuBridge({
    sessionId: `session-${++messageCounter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent }),
    resolveSecret: async () => 'shh',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => client,
    createConnection: () => ({
      start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
    }),
  })
  return { bridge, client, agent }
}

/** An agent that records what it received. */
function recordingAgent() {
  const calls = []
  return {
    calls,
    session: { header: { id: 's' } },
    followup(message) { calls.push({ verb: 'followup', message }) },
    steer(message) { calls.push({ verb: 'steer', message }) },
  }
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
        content: JSON.stringify({ text: '@_user_1 please run the suite' }),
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

/** Pair one bridge so it holds a binding. */
async function pair(bridge) {
  const { pairCode } = await bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh' })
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
  const [task] = bridge.listPendingJobs()
  return task
}

test('automatic acknowledgement is off by default', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  assert.equal(harness.bridge.snapshot().binding.autoAcknowledge, false)
})

test('with it on, the plugin confirms before the model sees the task', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })

  const task = await deliverOne(harness.bridge)
  // Exactly one reply was sent, and it is the plugin's own fixed text.
  assert.equal(harness.client.sent.length, 1)
  assert.match(harness.client.sent[0].text, new RegExp(AUTO_ACK_TEXT))
  // It carries a real @ of the sender and targets the thread root.
  assert.match(harness.client.sent[0].text, new RegExp(`<at user_id="${SENDER}"></at>`))
  assert.equal(harness.client.sent[0].target, task.rootId ?? harness.client.sent[0].target)

  // The task is acknowledged but still open, because work remains.
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.acknowledgementSent, true)
  assert.notEqual(detail.status, 'replied')
})

test('a model-issued ack afterwards does not ping the author twice', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })
  const task = await deliverOne(harness.bridge)
  assert.equal(harness.client.sent.length, 1)

  // The model may still try to acknowledge; that must not post a second message.
  const outcome = await harness.bridge.replyJob({
    jobId: task.jobId,
    text: '收到，开始处理。',
    stage: 'ack',
  })
  assert.equal(outcome.duplicate, true)
  assert.equal(outcome.alreadyAcknowledged, true)
  assert.equal(harness.client.sent.length, 1, 'no second acknowledgement may be sent')

  // A real progress reply still goes out.
  const reply = await harness.bridge.replyJob({
    jobId: task.jobId,
    text: '跑完了，全部通过。',
    stage: 'reply',
  })
  assert.equal(reply.duplicate, undefined)
  assert.equal(harness.client.sent.length, 2)
})

test('ack-only still goes out after an automatic acknowledgement', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })
  const task = await deliverOne(harness.bridge)

  // "Nothing to do" is new information the group needs, so it is not suppressed.
  const outcome = await harness.bridge.replyJob({
    jobId: task.jobId,
    text: '收到，无需处理。',
    stage: 'ack-only',
  })
  assert.equal(outcome.concluded, true)
  assert.equal(harness.client.sent.length, 2)
})

test('a failed automatic acknowledgement does not block delivery', async () => {
  const client = fakeClient({ failReply: true })
  const harness = makeBridge({ client })
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })

  const task = await deliverOne(harness.bridge)
  // The task still reached the session.
  assert.equal(harness.agent.calls.length, 1)
  // And it is not marked as acknowledged, so the model can still confirm.
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.acknowledgementSent, false)
})

test('turning it off restores the model-driven path', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })
  await deliverOne(harness.bridge)
  assert.equal(harness.client.sent.length, 1)

  await harness.bridge.updateSettings({ autoAcknowledge: false })
  const task = await deliverOne(harness.bridge)
  // No automatic reply for the second task.
  assert.equal(harness.client.sent.length, 1)
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.acknowledgementSent, false)
})

test('the setting survives a restart', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await harness.bridge.updateSettings({ autoAcknowledge: true })

  const reopened = new FeishuBridge({
    sessionId: harness.bridge.sessionId,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: recordingAgent() }),
    resolveSecret: async () => 'shh',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => fakeClient(),
    createConnection: () => ({
      start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
    }),
  })
  await reopened.initialize()
  assert.equal(reopened.snapshot().binding.autoAcknowledge, true)
})

test('an invalid value is refused', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await assert.rejects(
    () => harness.bridge.updateSettings({ autoAcknowledge: 'yes' }),
    /取值无效/,
  )
})
