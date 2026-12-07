/**
 * Inbound attachment tests: an image or file message is a real task, and its
 * bytes can be downloaded to a local path the model can use.
 *
 * Before this existed, an image message was silently dropped: neither the text
 * nor the post branch matched it, so it reached the mention gate with empty text
 * and was rejected as "no bot mention". These tests pin that down.
 */
import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { FeishuBridge } from '../lib/bridge.js'
import { normalizeMessage } from '../lib/feishu/message.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'
const IMAGE_KEY = 'img_v3_abc123def456'
const FILE_KEY = 'file_v3_xyz789ghi012'

let dataDir
let messageCounter = 0
before(async () => { dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-inbound-')) })
after(async () => { await rm(dataDir, { recursive: true, force: true }) })

/** The bytes a fake download returns. */
const PAYLOAD = Buffer.from('binary-payload-bytes')

/**
 * A fake REST client that records download requests.
 * @param {object} [options] - overrides.
 */
function fakeClient({ failDownload = false } = {}) {
  const downloads = []
  return {
    downloads,
    async botInfo() { return { openId: BOT, name: 'bot' } },
    async replyText() { return { messageId: 'om_reply00000000000000000000000' } },
    async downloadMessageFile({ messageId, fileKey, type }) {
      if (failDownload) throw new Error('download failed')
      downloads.push({ messageId, fileKey, type })
      return {
        async arrayBuffer() {
          return PAYLOAD.buffer.slice(PAYLOAD.byteOffset, PAYLOAD.byteOffset + PAYLOAD.byteLength)
        },
      }
    },
  }
}

/**
 * Build one bridge over fresh fakes.
 * @param {object} [options] - overrides.
 */
function makeBridge({ client = fakeClient(), agent } = {}) {
  const recorded = agent ?? { session: { header: { id: 's' } }, followup() {}, steer() {} }
  const bridge = new FeishuBridge({
    sessionId: `session-${++messageCounter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: recorded }),
    resolveSecret: async () => 'shh',
    saveSecret: async () => {},
    deleteSecret: async () => {},
    createClient: () => client,
    createConnection: () => ({
      start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
    }),
  })
  return { bridge, client, agent: recorded }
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
  bridge.acceptEvent(textEvent(`@_user_1 ${pairCode}`, { chatId: CHAT }), {
    botOpenId: BOT, chatId: null, pairCode,
  })
  await waitFor(bridge, snapshot => snapshot.configured)
}

/** A text event with a unique message id. */
function textEvent(content, { chatId = CHAT } = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_txt${String(++messageCounter).padStart(25, '0')}`,
        chat_id: chatId,
        chat_type: 'group',
        message_type: 'text',
        content: JSON.stringify({ text: content }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
}

/** An image event with a unique message id. */
function imageEvent({ withMention = true } = {}) {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_img${String(++messageCounter).padStart(25, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'image',
        content: JSON.stringify({ image_key: IMAGE_KEY }),
        mentions: withMention
          ? [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }]
          : [],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
}

/** A file event with a unique message id. */
function fileEvent(fileName = 'report.pdf') {
  return {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_file${String(++messageCounter).padStart(24, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'file',
        content: JSON.stringify({ file_key: FILE_KEY, file_name: fileName }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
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

// ---- normalization -------------------------------------------------------

test('an image message is accepted and carries its key', () => {
  const normalized = normalizeMessage(imageEvent(), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  assert.notEqual(normalized, null, 'an image with a mention must not be dropped')
  assert.equal(normalized.messageType, 'image')
  assert.equal(normalized.imageKey, IMAGE_KEY)
  assert.equal(normalized.text, '[图片]')
})

test('a file message is accepted and carries its key and name', () => {
  const normalized = normalizeMessage(fileEvent(), { botOpenId: BOT, chatId: CHAT, pairCode: null })
  assert.notEqual(normalized, null)
  assert.equal(normalized.messageType, 'file')
  assert.equal(normalized.fileKey, FILE_KEY)
  assert.equal(normalized.fileName, 'report.pdf')
  assert.match(normalized.text, /report\.pdf/)
})

test('an image without a mention is still filtered', () => {
  const reasons = []
  const normalized = normalizeMessage(
    imageEvent({ withMention: false }),
    { botOpenId: BOT, chatId: CHAT, pairCode: null },
    reason => reasons.push(reason),
  )
  assert.equal(normalized, null)
  assert.deepEqual(reasons, ['no_bot_mention'])
})

test('a malformed image key is refused', () => {
  const event = imageEvent()
  event.event.message.content = JSON.stringify({ image_key: 'not-a-key' })
  const reasons = []
  const normalized = normalizeMessage(event, { botOpenId: BOT, chatId: CHAT, pairCode: null },
    reason => reasons.push(reason))
  assert.equal(normalized, null)
  assert.deepEqual(reasons, ['invalid_content'])
})

test('a picture sent with a caption is found inside the post body', () => {
  // Feishu delivers "text + picture in one message" as a `post` whose body has
  // an `img` tag. The key must be collected, not flattened into plain text.
  const event = {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_post${String(++messageCounter).padStart(24, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: {
            title: '',
            content: [[
              { tag: 'at', user_id: BOT, user_name: 'bot' },
              { tag: 'text', text: ' 看看这张图' },
            ], [
              { tag: 'img', image_key: IMAGE_KEY },
            ]],
          },
        }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
  const normalized = normalizeMessage(event, { botOpenId: BOT, chatId: CHAT, pairCode: null })
  assert.notEqual(normalized, null)
  assert.equal(normalized.messageType, 'post')
  assert.equal(normalized.imageKey, IMAGE_KEY, 'the embedded image key must be kept')
  assert.match(normalized.text, /看看这张图/)
  assert.match(normalized.text, /\[图片\]/)
})

test('a post without an image reports no attachment', () => {
  const event = {
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_post${String(++messageCounter).padStart(24, '0')}`,
        chat_id: CHAT,
        chat_type: 'group',
        message_type: 'post',
        content: JSON.stringify({
          zh_cn: { title: '', content: [[{ tag: 'text', text: '只有文字' }]] },
        }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }
  const normalized = normalizeMessage(event, { botOpenId: BOT, chatId: CHAT, pairCode: null })
  assert.notEqual(normalized, null)
  assert.equal('imageKey' in normalized, false)
})

// ---- task records --------------------------------------------------------

test('an image task records its key and tells the model', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())

  const detail = await harness.bridge.readJob(task.jobId)
  assert.deepEqual(detail.attachment, { kind: 'image', key: IMAGE_KEY, from: 'own' })
  // The task text names the attachment so the model knows to fetch it.
  assert.equal(detail.text, '[图片]')
})

test('a file task records its key and name', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, fileEvent('季度报告.pdf'))

  const detail = await harness.bridge.readJob(task.jobId)
  assert.deepEqual(detail.attachment, { kind: 'file', key: FILE_KEY, name: '季度报告.pdf', from: 'own' })
})

test('a task without an attachment reports none', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 just text'))
  const detail = await harness.bridge.readJob(task.jobId)
  assert.equal('attachment' in detail, false)
})

// ---- downloading ---------------------------------------------------------

test('an image attachment downloads to a private path', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())

  const result = await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(result.kind, 'image')
  assert.equal(result.bytes, PAYLOAD.length)
  // The image family is requested from Feishu, not the file family.
  assert.equal(harness.client.downloads.length, 1)
  assert.equal(harness.client.downloads[0].type, 'image')
  assert.equal(harness.client.downloads[0].fileKey, IMAGE_KEY)

  // The bytes really landed on disk under the plugin's own directory.
  const bytes = await readFile(result.path)
  assert.deepEqual(bytes, PAYLOAD)
  assert.match(result.path, /attachments/)
})

test('a file attachment downloads with its own name', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, fileEvent('季度报告.pdf'))

  const result = await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(result.kind, 'file')
  assert.equal(harness.client.downloads[0].type, 'file')
  // The sender's name is kept, so the model can identify the document.
  assert.match(result.name, /季度报告\.pdf/)
  assert.ok((await stat(result.path)).size === PAYLOAD.length)
})

test('a hostile file name cannot escape the download directory', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, fileEvent('../../evil.sh'))

  const result = await harness.bridge.downloadAttachment(task.jobId)
  // The on-disk name is ours: separators and traversal are neutralised.
  assert.doesNotMatch(result.name, /\.\.|\//)
  assert.match(result.path, /attachments/)
})

test('downloading a task with no attachment is refused', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, textEvent('@_user_1 plain'))
  await assert.rejects(
    () => harness.bridge.downloadAttachment(task.jobId),
    /没有附件/,
  )
})

test('an attachment lands in the session working directory', async () => {
  // The session's own project is where the file belongs: it is where the user's
  // other files are and what file tools can reach without a special path.
  const project = await mkdtemp(join(tmpdir(), 'dsh-feishu-project-'))
  const harness = makeBridge({
    agent: { session: { header: { id: 's', cwd: project } }, followup() {}, steer() {} },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())

  const result = await harness.bridge.downloadAttachment(task.jobId)
  // One fixed subdirectory under the project, never the plugin's private data.
  assert.equal(result.directory, join(project, '.feishu'))
  assert.equal(result.root, project)
  assert.ok(result.path.startsWith(join(project, '.feishu')))
  assert.deepEqual(await readFile(result.path), PAYLOAD)
  await rm(project, { recursive: true, force: true })
})

test('the attachment directory is kept out of version control', async () => {
  // Downloading into a repository must not silently stage the file for commit.
  const project = await mkdtemp(join(tmpdir(), 'dsh-feishu-ignore-'))
  const harness = makeBridge({
    agent: { session: { header: { id: 's', cwd: project } }, followup() {}, steer() {} },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())

  await harness.bridge.downloadAttachment(task.jobId)
  // `*` ignores every file in the directory; the directory itself stays visible.
  assert.equal(await readFile(join(project, '.feishu', '.gitignore'), 'utf8'), '*\n')

  // A second download must not fail on the file already existing.
  await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(await readFile(join(project, '.feishu', '.gitignore'), 'utf8'), '*\n')
  await rm(project, { recursive: true, force: true })
})

test('an existing .gitignore in the attachment directory is left alone', async () => {
  const project = await mkdtemp(join(tmpdir(), 'dsh-feishu-ignore-own-'))
  const directory = join(project, '.feishu')
  await mkdir(directory, { recursive: true })
  await writeFile(join(directory, '.gitignore'), '# mine\n*.webp\n')

  const harness = makeBridge({
    agent: { session: { header: { id: 's', cwd: project } }, followup() {}, steer() {} },
  })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())
  await harness.bridge.downloadAttachment(task.jobId)

  // The user's own rules win; overwriting them would be a silent data change.
  assert.equal(await readFile(join(directory, '.gitignore'), 'utf8'), '# mine\n*.webp\n')
  await rm(project, { recursive: true, force: true })
})

test('the plugin data directory needs no .gitignore', async () => {
  // Nothing outside a repository can be committed, so writing one there would
  // only add noise.
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())
  const result = await harness.bridge.downloadAttachment(task.jobId)

  await assert.rejects(() => stat(join(result.directory, '.gitignore')))
})

test('a session without a working directory falls back to the plugin data dir', async () => {
  // `header.cwd` is optional. A session created without one still needs its
  // attachment to land somewhere it can read.
  const harness = makeBridge()
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())

  const result = await harness.bridge.downloadAttachment(task.jobId)
  assert.equal(result.root, join(dataDir, 'attachments'))
  assert.ok(result.path.startsWith(join(dataDir, 'attachments')))
})

test('a download failure surfaces instead of writing a broken file', async () => {
  const harness = makeBridge({ client: fakeClient({ failDownload: true }) })
  await pair(harness.bridge)
  const task = await deliver(harness.bridge, imageEvent())
  await assert.rejects(() => harness.bridge.downloadAttachment(task.jobId), /download failed/)
})

test('a task id from another binding is refused', async () => {
  const harness = makeBridge()
  await pair(harness.bridge)
  await assert.rejects(
    () => harness.bridge.downloadAttachment('not-my-task'),
    /不属于当前会话/,
  )
})
