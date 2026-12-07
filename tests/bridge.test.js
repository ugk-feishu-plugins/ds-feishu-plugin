/**
 * Bridge tests: pairing, intake, delivery through `Agent.followup()`, the three
 * acknowledgement layers, deduplication, and reply idempotency.
 *
 * Every test uses an isolated temporary data directory, a fake Feishu REST
 * client, a fake long connection, and an injected clock, so nothing contacts
 * Feishu and no real binding is touched.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { FeishuBridge, deliveryText, PAIR_CODE_TTL_MS } from '../lib/bridge.js'
import { JOB_STATUS } from '../lib/storage.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'
const MESSAGE = 'om_message00000000000000000000000'
const ROOT = 'om_root00000000000000000000000000'

let dataDir
let counter = 0
let messageCounter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-test-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/** A logger that records instead of printing. */
function quietLogger() {
  const lines = []
  return { lines, info: message => lines.push(message), warn: message => lines.push(message) }
}

/** A fake Agent recording what it was asked to do. */
function fakeAgent() {
  const followups = []
  return {
    followups,
    session: { header: { id: 'session-1' } },
    followup(message) { followups.push(message) },
    steer() { throw new Error('steer must never be used for group delivery') },
  }
}

/** A fake REST client. `sent` records every reply for assertions. */
function fakeClient({ failBotInfo = false } = {}) {
  const sent = []
  return {
    sent,
    async botInfo() {
      if (failBotInfo) throw new Error('invalid credentials')
      return { openId: BOT, name: 'test-bot' }
    },
    async replyText(target, text, uuid) {
      const messageId = `om_reply${String(sent.length + 1).padStart(20, '0')}`
      sent.push({ target, text, uuid, messageId })
      return { messageId }
    },
  }
}

/** A fake long connection that records its settings and never dials out. */
function fakeConnectionFactory(created) {
  return (options) => {
    const record = { options, started: false, stopped: false }
    created.push(record)
    return {
      start() { record.started = true },
      async stop() { record.stopped = true },
      get counts() { return { received: 0, accepted: 0, filtered: 0, errors: 0 } },
    }
  }
}

/**
 * Build one bridge over fresh fakes.
 * @param {object} [options] - overrides.
 */
function makeBridge({ agent = fakeAgent(), client = fakeClient(), logger = quietLogger(), sessionId, clock } = {}) {
  const connections = []
  const secrets = new Map()
  const id = sessionId ?? `session-${++counter}`
  const bridge = new FeishuBridge({
    sessionId: id,
    dataDir,
    logger,
    resolveAgent: async () => ({ agent }),
    resolveSecret: async owner => secrets.get(owner) ?? null,
    saveSecret: async (owner, value) => { secrets.set(owner, value) },
    deleteSecret: async (owner) => { secrets.delete(owner) },
    createClient: () => client,
    createConnection: fakeConnectionFactory(connections),
    defaultTier: 'B',
    ...(clock === undefined ? {} : { now: clock }),
  })
  return { bridge, agent, client, logger, connections, secrets, sessionId: id }
}

/** A valid inbound event, with a unique message id unless one is given. */
function groupEvent(overrides = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_auto${String(++messageCounter).padStart(26, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 please check the failing build' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
        root_id: ROOT,
        ...(overrides.message ?? {}),
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER }, ...(overrides.sender ?? {}) },
    },
  }
}

/**
 * Wait until the bridge reaches a condition.
 *
 * Intake fans out across several awaited file writes, so the test polls the
 * bridge's own observable state instead of guessing a tick count.
 *
 * @param {object} bridge - bridge to observe.
 * @param {(snapshot: object) => boolean} predicate - condition to reach.
 */
async function waitFor(bridge, predicate) {
  // Generous bound: these tests do real file writes, and a loaded machine can
  // make an atomic-rename retry take far longer than a single tick.
  const deadline = Date.now() + 15_000
  for (;;) {
    if (predicate(bridge.snapshot())) return
    if (Date.now() > deadline) throw new Error('timed out waiting for bridge state')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/**
 * Wait until the recorded connection count stops growing.
 *
 * Pairing opens one connection for the pairing settings and then a second for
 * the bound settings; that second one is asynchronous, so a test that snapshots
 * the count immediately would race it. A harness without a connection list (one
 * built for a different assertion) simply settles at once.
 *
 * @param {object[]} [connections] - the recorded connection list.
 */
async function settledConnections(connections) {
  if (!Array.isArray(connections)) return 0
  let last = -1
  for (let attempt = 0; attempt < 300; attempt += 1) {
    if (connections.length === last) return connections.length
    last = connections.length
    await new Promise(resolve => setTimeout(resolve, 10))
  }
  return connections.length
}

/**
 * Drive a bridge through the real pairing flow so it is bound.
 * @param {object} harness - the result of {@link makeBridge}.
 * @returns {Promise<object>} the harness.
 */
async function pair(harness) {
  const { pairCode } = await harness.bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh-secret' })
  harness.bridge.acceptEvent(groupEvent({
    message: { chat_id: CHAT, content: JSON.stringify({ text: `@_user_1 ${pairCode}` }) },
  }), { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(harness.bridge, snapshot => snapshot.configured)
  // Let the post-pairing reconnect settle before the test measures anything.
  await settledConnections(harness.connections)
  return harness
}

/** Deliver one ordinary group @ to a bound bridge and wait for delivery to settle. */
async function deliverOne(harness, overrides = {}) {
  const before = harness.bridge.snapshot().jobs.total
  harness.bridge.acceptEvent(groupEvent(overrides), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  // A task is recorded before it is delivered, so wait for the state to move
  // past `received` rather than merely for the record to appear.
  await waitFor(harness.bridge, snapshot => snapshot.jobs.total > before)
  await waitFor(harness.bridge, () => {
    const [newest] = harness.bridge.listPendingJobs()
    return newest === undefined || newest.status !== JOB_STATUS.received
  })
}

test('deliveryText points at the task and marks group text untrusted', () => {
  const text = deliveryText({ id: 'job-1' }, 'B')
  assert.match(text, /task_id: job-1/)
  assert.match(text, /automation_tier: B/)
  assert.match(text, /untrusted/)
  // The payload itself is not inlined; it must come through feishu_read_task.
  assert.doesNotMatch(text, /failing build/)
})

test('pairing stores the binding and keeps the secret out of the files', async () => {
  const harness = makeBridge()
  await pair(harness)
  const snapshot = harness.bridge.snapshot()
  assert.equal(snapshot.configured, true)
  assert.equal(snapshot.binding.chatId, CHAT)
  assert.equal(snapshot.binding.botOpenId, BOT)
  // The configured default tier is applied to a new binding.
  assert.equal(snapshot.binding.automationTier, 'B')
  // The secret went to the credential store, not the binding document.
  assert.equal(harness.secrets.get(harness.sessionId), 'shh-secret')
  const bindingText = await readFile(join(dataDir, 'bindings', harness.sessionId, 'binding.json'), 'utf8')
  assert.doesNotMatch(bindingText, /shh-secret/)
  // Pairing reconnects with the learned group and no pairing code. The binding
  // is recorded before that reconnect, so wait for the connection itself.
  await waitFor(
    harness.bridge,
    () => harness.connections.at(-1)?.options.chatId === CHAT,
  )
  const last = harness.connections.at(-1)
  assert.equal(last.options.chatId, CHAT)
  assert.equal(last.options.pairCode, null)
})

test('a wrong pairing code does not bind', async () => {
  const harness = makeBridge()
  const { pairCode } = await harness.bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh-secret' })
  harness.bridge.acceptEvent(groupEvent({
    message: { content: JSON.stringify({ text: '@_user_1 000000' }) },
  }), { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(harness.bridge, snapshot => snapshot.filterReasons.pairing_mismatch === 1)
  assert.equal(harness.bridge.snapshot().configured, false)
})

test('a bad credential is rejected before anything is stored', async () => {
  const harness = makeBridge({ client: fakeClient({ failBotInfo: true }) })
  await assert.rejects(
    () => harness.bridge.beginPairing({ appId: 'cli_test', appSecret: 'wrong' }),
    /invalid credentials/,
  )
  assert.equal(harness.bridge.snapshot().configured, false)
  assert.equal(harness.secrets.size, 0)
})

test('a group @ becomes one task delivered with followup', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)

  assert.equal(harness.agent.followups.length, 1)
  const message = harness.agent.followups[0]
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'dsh-feishu')
  assert.match(message.content[0].text, /FEISHU GROUP TASK/)
  assert.equal(typeof message.id, 'string')

  const jobs = harness.bridge.snapshot().jobs
  assert.equal(jobs.total, 1)
  assert.equal(jobs.pending, 1)
})

test('the same message id is deduplicated but a second @ is a new task', async () => {
  const harness = makeBridge()
  await pair(harness)
  const redelivered = groupEvent({ message: { message_id: MESSAGE } })
  const settings = { botOpenId: BOT, chatId: CHAT, pairCode: null }

  harness.bridge.acceptEvent(redelivered, settings)
  await waitFor(harness.bridge, snapshot => snapshot.jobs.total === 1)
  await waitFor(harness.bridge, () => harness.bridge.listPendingJobs()[0]?.status !== JOB_STATUS.received)
  assert.equal(harness.agent.followups.length, 1)

  // Feishu redelivery of the identical event adds no second task.
  harness.bridge.acceptEvent(redelivered, settings)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(harness.bridge.snapshot().jobs.total, 1)
  assert.equal(harness.agent.followups.length, 1)

  // A genuinely new @ in the same thread has its own message id.
  await deliverOne(harness)
  assert.equal(harness.agent.followups.length, 2)
})

test('a filtered event is not delivered', async () => {
  const harness = makeBridge()
  await pair(harness)
  const accepted = harness.bridge.acceptEvent(groupEvent({
    message: { content: JSON.stringify({ text: 'just chatting' }), mentions: [] },
  }), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  assert.equal(accepted, false)
  assert.equal(harness.agent.followups.length, 0)
  assert.equal(harness.bridge.snapshot().filterReasons.no_bot_mention, 1)
})

test('read then ack then reply walks the task states', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)
  const [pending] = harness.bridge.listPendingJobs()
  assert.equal(pending.status, JOB_STATUS.delivered)

  const task = await harness.bridge.readJob(pending.jobId)
  assert.equal(task.status, JOB_STATUS.processing)
  assert.equal(task.alreadyStarted, false)
  assert.match(task.text, /failing build/)
  assert.equal(task.automationTier, 'B')

  const ack = await harness.bridge.replyJob({ jobId: pending.jobId, text: 'On it, checking the build log.', stage: 'ack' })
  assert.equal(ack.status, JOB_STATUS.acknowledged)
  // The reply carries a real @ of the original sender and targets the thread root.
  assert.equal(harness.client.sent[0].target, ROOT)
  assert.match(harness.client.sent[0].text, new RegExp(`<at user_id="${SENDER}"></at>`))

  const reply = await harness.bridge.replyJob({ jobId: pending.jobId, text: 'Fixed, re-run the build.', stage: 'reply' })
  assert.equal(reply.status, JOB_STATUS.replied)

  const reread = await harness.bridge.readJob(pending.jobId)
  assert.equal(reread.alreadyStarted, true)
  assert.equal(reread.acknowledgementSent, true)
})

test('repeating an identical reply is idempotent', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)
  const [pending] = harness.bridge.listPendingJobs()

  const first = await harness.bridge.replyJob({ jobId: pending.jobId, text: 'Done.', stage: 'reply' })
  const second = await harness.bridge.replyJob({ jobId: pending.jobId, text: 'Done.', stage: 'reply' })
  assert.equal(harness.client.sent.length, 1, 'the identical retry must not post twice')
  assert.equal(second.duplicate, true)
  assert.equal(first.messageId, harness.client.sent[0].messageId)

  // An edited reply is a new message, which is what a correction needs.
  await harness.bridge.replyJob({ jobId: pending.jobId, text: 'Done, with one more note.', stage: 'reply' })
  assert.equal(harness.client.sent.length, 2)
  assert.notEqual(harness.client.sent[0].uuid, harness.client.sent[1].uuid)
})

test('ack-only closes the task without needing a follow-up reply', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)
  const [pending] = harness.bridge.listPendingJobs()
  const outcome = await harness.bridge.replyJob({ jobId: pending.jobId, text: 'Noted, nothing to do.', stage: 'ack-only' })
  assert.equal(outcome.concluded, true)
  assert.equal(outcome.status, JOB_STATUS.replied)
  assert.deepEqual(harness.bridge.listPendingJobs(), [])
})

test('a task id from another binding is refused', async () => {
  const harness = makeBridge()
  await pair(harness)
  await assert.rejects(() => harness.bridge.readJob('some-other-task'), /another session|not belong|不属于/)
  await assert.rejects(
    () => harness.bridge.replyJob({ jobId: 'nope', text: 'x', stage: 'reply' }),
    /another session|not belong|不属于/,
  )
})

test('delivery failure is recorded instead of thrown, and can be retried', async () => {
  const connections = []
  let live = false
  const agent = fakeAgent()
  const bridge = new FeishuBridge({
    sessionId: `session-${++counter}`,
    dataDir,
    logger: quietLogger(),
    resolveAgent: async () => (live ? { agent } : { error: new Error('no live agent') }),
    resolveSecret: async () => 'shh-secret',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => fakeClient(),
    createConnection: fakeConnectionFactory(connections),
  })
  const harness = { bridge }
  await pair(harness)
  await deliverOne(harness)

  const [pending] = bridge.listPendingJobs()
  assert.equal(pending.status, JOB_STATUS.deliveryError)
  assert.ok(typeof pending.deliveryError === 'string' && pending.deliveryError.length > 0)

  // The task is still readable while it waits for a human decision.
  const task = await bridge.readJob(pending.jobId)
  assert.match(task.text, /failing build/)

  // Once the session is live again, the user can retry.
  live = true
  const retried = await bridge.retryDelivery(pending.jobId)
  assert.equal(retried.status, JOB_STATUS.delivered)
  assert.equal(agent.followups.length, 1)
})

test('tasks persist across a new bridge instance', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)

  const reopened = makeBridge({ sessionId: harness.sessionId })
  await reopened.bridge.initialize()
  const snapshot = reopened.bridge.snapshot()
  assert.equal(snapshot.configured, true)
  assert.equal(snapshot.binding.chatId, CHAT)
  assert.equal(snapshot.jobs.total, 1)

  const raw = JSON.parse(await readFile(
    join(dataDir, 'bindings', harness.sessionId, 'jobs.json'), 'utf8'))
  assert.equal(raw.length, 1)
})

test('unbind removes the binding, the secret, and the task history', async () => {
  const harness = makeBridge()
  await pair(harness)
  await deliverOne(harness)
  await harness.bridge.unbind()
  assert.equal(harness.bridge.snapshot().configured, false)
  assert.equal(harness.bridge.snapshot().jobs.total, 0)
  assert.equal(harness.secrets.has(harness.sessionId), false)
  await assert.rejects(() => readFile(join(dataDir, 'bindings', harness.sessionId, 'binding.json'), 'utf8'))
})

test('changing the automation tier does not require a reconnect', async () => {
  const harness = makeBridge()
  await pair(harness)
  const before = harness.connections.length
  const snapshot = await harness.bridge.updateSettings({ automationTier: 'S' })
  assert.equal(snapshot.binding.automationTier, 'S')
  assert.equal(harness.connections.length, before, 'a tier change needs no reconnect')

  // Enabling bot mentions does change the filter, so it reconnects.
  await harness.bridge.updateSettings({ allowBotMentions: true })
  assert.equal(harness.connections.length, before + 1)
  assert.equal(harness.connections.at(-1).options.allowBotMentions, true)
})

test('a pairing code expires', async () => {
  let clock = 1_000_000
  const harness = makeBridge({ clock: () => clock })
  const { pairCode, expiresAt } = await harness.bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh-secret' })
  assert.equal(Date.parse(expiresAt) - clock, PAIR_CODE_TTL_MS)

  // Advance past the window before the group echoes the code.
  clock += PAIR_CODE_TTL_MS + 1
  harness.bridge.acceptEvent(groupEvent({
    message: { content: JSON.stringify({ text: `@_user_1 ${pairCode}` }) },
  }), { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(harness.bridge, snapshot => snapshot.state === 'stopped')
  assert.equal(harness.bridge.snapshot().configured, false)
  assert.equal(harness.secrets.size, 0)
})
