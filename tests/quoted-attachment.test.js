/**
 * Quoted-attachment tests.
 *
 * The common way people share a picture or file in a group is: post it, then
 * reply to it with an instruction. A Feishu reply carries only the parent's
 * message id, so the plugin must fetch that parent and pull its attachment onto
 * the task. Without this the instruction arrives with no picture at all.
 */
import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { FeishuBridge } from '../lib/bridge.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'
const IMAGE_KEY = 'img_v3_quoted_pic'
const FILE_KEY = 'file_v3_quoted_doc'
const PARENT_ID = 'om_parent0000000000000000000000000'

let dataDir
let messageCounter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-quoted-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

const PAYLOAD = Buffer.from('quoted-bytes')

/**
 * A fake client whose parent message is configurable.
 * @param {object} [options] - overrides.
 */
function fakeClient({ parent = null, failGet = false } = {}) {
  const downloads = []
  const reads = []
  return {
    downloads,
    reads,
    async botInfo() { return { openId: BOT, name: 'bot' } },
    async replyText() { return { messageId: 'om_reply00000000000000000000000' } },
    async getMessage(messageId) {
      if (failGet) throw new Error('no permission to read messages')
      reads.push(messageId)
      return parent ?? { messageType: '', content: null, parentId: null, rootId: null }
    },
    async downloadMessageFile({ messageId, fileKey, type }) {
      downloads.push({ messageId, fileKey, type })
      return {
        async arrayBuffer() {
          return PAYLOAD.buffer.slice(PAYLOAD.byteOffset, PAYLOAD.byteOffset + PAYLOAD.byteLength)
        },
      }
    },
  }
}

/** Build one bridge over fresh fakes. */
function makeBridge(options = {}) {
  const client = fakeClient(options)
  const bridge = new FeishuBridge({
    sessionId: `session-${++messageCounter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: { session: { header: { id: 's' } }, followup() {}, steer() {} } }),
    resolveSecret: async () => 'shh',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => client,
    createConnection: () => ({
      start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
    }),
  })
  return { bridge, client }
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
  bridge.acceptEvent(textEvent(`@_user_1 ${pairCode}`, {}), { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(bridge, snapshot => snapshot.configured)
}

/** A text event, optionally replying to a parent message. */
function textEvent(content, { parentId } = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_txt${String(++messageCounter).padStart(25, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: content }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
        ...(parentId === undefined ? {} : { parent_id: parentId }),
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
}

/** Deliver one event and wait for its task to settle. */
async function deliver(bridge, event) {
  const before = bridge.snapshot().jobs.total
  bridge.acceptEvent(event, { botOpenId: BOT, chatId: CHAT, pairCode: null })
  await waitFor(bridge, snapshot => snapshot.jobs.total > before)
  await waitFor(bridge, () => bridge.listPendingJobs()[0]?.status !== 'received')
  const [task] = bridge.listPendingJobs()
  return task
}

test('a reply quoting a picture adopts that picture', async () => {
  const harness = makeBridge({
    parent: {
      messageType: 'image',
      content: { image_key: IMAGE_KEY },
      parentId: null,
      rootId: PARENT_ID,
    },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 看看这张图', { parentId: PARENT_ID }))

  // The parent was read, and its picture became the task's attachment.
  assert.deepEqual(harness.client.reads, [PARENT_ID])
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.attachment.kind, 'image')
  assert.equal(detail.attachment.key, IMAGE_KEY)
  // The model must be able to tell the picture came from the quoted message.
  assert.equal(detail.attachment.from, 'quoted')
  assert.match(detail.text, /引用的图片/)
})

test('a reply quoting a file adopts that file and its name', async () => {
  const harness = makeBridge({
    parent: {
      messageType: 'file',
      content: { file_key: FILE_KEY, file_name: '设计稿.pdf' },
      parentId: null,
      rootId: PARENT_ID,
    },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 处理这个文件', { parentId: PARENT_ID }))

  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.attachment.kind, 'file')
  assert.equal(detail.attachment.key, FILE_KEY)
  assert.equal(detail.attachment.name, '设计稿.pdf')
  assert.equal(detail.attachment.from, 'quoted')
})

test('a reply quoting a post finds the picture inside it', async () => {
  const harness = makeBridge({
    parent: {
      messageType: 'post',
      content: {
        zh_cn: {
          title: '',
          content: [[{ tag: 'text', text: '这是说明' }], [{ tag: 'img', image_key: IMAGE_KEY }]],
        },
      },
      parentId: null,
      rootId: PARENT_ID,
    },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 看引用', { parentId: PARENT_ID }))
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.attachment.key, IMAGE_KEY)
  assert.equal(detail.attachment.from, 'quoted')
})

test('a quoted picture downloads from the parent, not the reply', async () => {
  // Feishu pairs message id with resource key and answers `234003 File not in
  // msg.` when they disagree. A quoted attachment lives on the parent, so the
  // download must address the parent message.
  const harness = makeBridge({
    parent: {
      messageType: 'image',
      content: { image_key: IMAGE_KEY },
      parentId: null,
      rootId: PARENT_ID,
    },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 发回来', { parentId: PARENT_ID }))

  const result = await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(result.kind, 'image')
  // The id used for the download is the parent's, which owns the key.
  assert.equal(harness.client.downloads[0].messageId, PARENT_ID)
  assert.equal(harness.client.downloads[0].fileKey, IMAGE_KEY)
})

test('an own attachment downloads from its own message', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const event = {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: 'om_ownmsg0000000000000000000000',
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: IMAGE_KEY }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
  const task = await deliver(harness.bridge, event)
  await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(harness.client.downloads[0].messageId, 'om_ownmsg0000000000000000000000')
})

test('a quoted picture can then be downloaded and sent back', async () => {
  const harness = makeBridge({
    parent: {
      messageType: 'image',
      content: { image_key: IMAGE_KEY },
      parentId: null,
      rootId: PARENT_ID,
    },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 发回来', { parentId: PARENT_ID }))

  const result = await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(result.kind, 'image')
  assert.equal(harness.client.downloads[0].type, 'image')
  assert.equal(harness.client.downloads[0].fileKey, IMAGE_KEY)
  assert.deepEqual(await readFile(result.path), PAYLOAD)
})

test('a quoted message with no attachment leaves the task without one', async () => {
  const harness = makeBridge({
    parent: { messageType: 'text', content: { text: 'just words' }, parentId: null, rootId: PARENT_ID },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 回复文字', { parentId: PARENT_ID }))
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal('attachment' in detail, false)
})

test('an unreadable parent does not break the task', async () => {
  const harness = makeBridge({ failGet: true })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 引用了一条读不到的消息', { parentId: PARENT_ID }))

  const detail = await harness.bridge.readJob(task.jobId)
  // The task is still delivered and readable.
  assert.match(detail.text, /引用了一条读不到的消息/)
  assert.equal('attachment' in detail, false)
  // And the reason is recorded so the page can explain it.
  assert.match(detail.attachmentError, /无法读取被引用的消息/)
})

test('a reply without a parent does not attempt a fetch', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await deliver(harness.bridge, textEvent('@_user_1 普通消息'))
  assert.deepEqual(harness.client.reads, [])
})

test('a message with its own attachment does not fetch the parent', async () => {
  const harness = makeBridge({
    parent: { messageType: 'image', content: { image_key: IMAGE_KEY }, parentId: null, rootId: PARENT_ID },
  })
  await pair(harness.bridge)
  const event = {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_own${String(++messageCounter).padStart(25, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: IMAGE_KEY }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
        parent_id: PARENT_ID,
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
  const task = await deliver(harness.bridge, event)
  // The message carried its own picture, so the parent is irrelevant.
  assert.deepEqual(harness.client.reads, [])
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal(detail.attachment.from, 'own')
})
