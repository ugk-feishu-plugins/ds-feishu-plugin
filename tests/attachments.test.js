/**
 * Attachment tests: image and file replies upload before sending, enforce size
 * and type limits locally, carry a real @, and stay idempotent on retry.
 */
import assert from 'node:assert/strict'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, test } from 'node:test'
import { FeishuBridge } from '../lib/bridge.js'
import { JOB_STATUS } from '../lib/storage.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'

let dataDir
let assetDir
let counter = 0
before(async () => {
  dataDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-attach-'))
  assetDir = await mkdtemp(join(tmpdir(), 'dsh-feishu-assets-'))
})
after(async () => {
  await rm(dataDir, { recursive: true, force: true })
  await rm(assetDir, { recursive: true, force: true })
})

/** A 1x1 PNG, the smallest real image bytes. */
const PNG = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==',
  'base64',
)

/** A fake client recording every upload and send. */
function fakeClient() {
  const calls = { images: [], files: [], texts: [], posts: [], attachments: [] }
  return {
    calls,
    async botInfo() { return { openId: BOT, name: 'bot' } },
    async uploadImage({ bytes, mime }) {
      calls.images.push({ size: bytes.length, mime })
      return `img_${String(calls.images.length).padStart(28, '0')}`
    },
    async uploadFile({ bytes, fileName, fileType, duration }) {
      calls.files.push({ size: bytes.length, fileName, fileType, duration })
      return `file_${String(calls.files.length).padStart(28, '0')}`
    },
    async replyText(target, text, uuid) {
      calls.texts.push({ target, text, uuid })
      return { messageId: `om_text${String(calls.texts.length).padStart(20, '0')}` }
    },
    async replyWithImages(target, { sender, text, imageKeys }, uuid) {
      calls.posts.push({ target, sender, text, imageKeys, uuid })
      return { messageId: `om_post${String(calls.posts.length).padStart(20, '0')}` }
    },
    async replyFile(target, { fileKey, video }, uuid) {
      calls.attachments.push({ target, fileKey, video, uuid })
      return { messageId: `om_file${String(calls.attachments.length).padStart(20, '0')}` }
    },
  }
}

/** Build a paired bridge with one pending task. */
async function pairedWithTask(client) {
  const connections = []
  const secrets = new Map()
  const bridge = new FeishuBridge({
    sessionId: `session-${++counter}`,
    dataDir,
    logger: { info() {}, warn() {} },
    resolveAgent: async () => ({ agent: { session: { header: { id: 's' } }, followup() {} } }),
    resolveSecret: async owner => secrets.get(owner) ?? null,
    saveSecret: async (owner, value) => { secrets.set(owner, value) },
    deleteSecret: async (owner) => { secrets.delete(owner) },
    createClient: () => client,
    createConnection: (options) => {
      connections.push({ options })
      return { start() {}, async stop() {}, counts: { received: 0, accepted: 0, filtered: 0, errors: 0 } }
    },
  })
  const { pairCode } = await bridge.beginPairing({ appId: 'cli_test', appSecret: 'shh' })
  bridge.acceptEvent({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_pair${String(counter).padStart(24, '0')}`,
        chat_id: CHAT, chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: `@_user_1 ${pairCode}` }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }, { botOpenId: BOT, chatId: null, pairCode })
  await waitFor(bridge, snapshot => snapshot.configured)

  bridge.acceptEvent({
    header: { event_type: 'im.message.receive_v1' },
    event: {
      message: {
        message_id: `om_task${String(counter).padStart(24, '0')}`,
        chat_id: CHAT, chat_type: 'group', message_type: 'text',
        content: JSON.stringify({ text: '@_user_1 please screenshot it' }),
        mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: 'bot' }],
        create_time: '1700000000000',
        root_id: `om_root${String(counter).padStart(24, '0')}`,
      },
      sender: { sender_type: 'user', sender_id: { open_id: SENDER } },
    },
  }, { botOpenId: BOT, chatId: CHAT, pairCode: null })
  await waitFor(bridge, snapshot => snapshot.jobs.total === 1)
  await waitFor(bridge, () => bridge.listPendingJobs()[0]?.status !== JOB_STATUS.received)
  const [task] = bridge.listPendingJobs()
  return { bridge, task }
}

/** Wait for a bridge condition. */
async function waitFor(bridge, predicate) {
  // Generous bound: real file writes plus an atomic-rename retry can exceed a
  // single scheduler tick on a loaded machine.
  const deadline = Date.now() + 15_000
  for (;;) {
    if (predicate(bridge.snapshot())) return
    if (Date.now() > deadline) throw new Error('timed out')
    await new Promise(resolve => setTimeout(resolve, 5))
  }
}

/** Write one asset file and return its path. */
async function asset(name, bytes) {
  const path = join(assetDir, name)
  await writeFile(path, bytes)
  return path
}

test('an image reply uploads then posts with a real @', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('shot.png', PNG)

  const outcome = await bridge.replyJobImages({ jobId: task.jobId, paths: [path], text: '看截图' })
  assert.equal(outcome.status, JOB_STATUS.replied)
  assert.equal(outcome.imageCount, 1)
  // Upload happens before the post, so a failed upload posts nothing.
  assert.equal(client.calls.images.length, 1)
  assert.equal(client.calls.images[0].mime, 'image/png')
  assert.equal(client.calls.posts.length, 1)
  assert.equal(client.calls.posts[0].sender, SENDER)
  // The post targets the thread root, not the triggering message.
  const detail = await bridge.readJob(task.jobId)
  assert.equal(client.calls.posts[0].target, detail.rootId)
  assert.equal(client.calls.posts[0].imageKeys.length, 1)
})

test('repeating an identical image reply does not post twice', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('again.png', PNG)

  await bridge.replyJobImages({ jobId: task.jobId, paths: [path], text: 'same' })
  const second = await bridge.replyJobImages({ jobId: task.jobId, paths: [path], text: 'same' })
  assert.equal(second.duplicate, true)
  assert.equal(client.calls.posts.length, 1, 'the identical retry must not post again')
  assert.equal(client.calls.images.length, 1, 'the identical retry must not re-upload')
})

test('image limits are enforced before any upload', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)

  const unsupported = await asset('doc.gif', PNG)
  await assert.rejects(
    () => bridge.replyJobImages({ jobId: task.jobId, paths: [unsupported] }),
    /只支持 PNG/,
  )

  const relative = await assert.rejects(
    () => bridge.replyJobImages({ jobId: task.jobId, paths: ['shot.png'] }),
    /绝对路径/,
  )
  void relative

  // Three images exceed the per-message ceiling.
  const paths = await Promise.all([1, 2, 3].map(index => asset(`many${index}.png`, PNG)))
  await assert.rejects(
    () => bridge.replyJobImages({ jobId: task.jobId, paths }),
    /最多 2 张/,
  )

  // An oversized image is refused without contacting Feishu.
  const huge = await asset('huge.png', Buffer.alloc(11 * 1024 * 1024))
  await assert.rejects(
    () => bridge.replyJobImages({ jobId: task.jobId, paths: [huge] }),
    /超过飞书/,
  )
  assert.equal(client.calls.images.length, 0, 'no upload may start for invalid input')
  assert.equal(client.calls.posts.length, 0)
})

test('a missing image file is reported, not uploaded', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  await assert.rejects(
    () => bridge.replyJobImages({ jobId: task.jobId, paths: [join(assetDir, 'absent.png')] }),
    /找不到图片文件/,
  )
  assert.equal(client.calls.images.length, 0)
})

test('a file reply sends the caption first, then the attachment', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('report.zip', Buffer.from('PK\u0003\u0004payload'))

  const outcome = await bridge.replyJobFile({ jobId: task.jobId, path, text: '打包好了' })
  assert.equal(outcome.status, JOB_STATUS.replied)
  assert.equal(outcome.fileName, 'report.zip')
  // Upload precedes both messages.
  assert.equal(client.calls.files.length, 1)
  assert.equal(client.calls.files[0].fileName, 'report.zip')
  assert.equal(client.calls.files[0].fileType, 'stream')
  // The caption carries the real @ and is its own message.
  assert.equal(client.calls.texts.length, 1)
  assert.match(client.calls.texts[0].text, new RegExp(`<at user_id="${SENDER}"></at>`))
  // The attachment follows.
  assert.equal(client.calls.attachments.length, 1)
  assert.equal(client.calls.attachments[0].video, false)
})

test('an MP4 is uploaded as a video with its duration', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('clip.mp4', Buffer.from('ftypisom'))

  await bridge.replyJobFile({ jobId: task.jobId, path, text: '录屏', durationMs: 4200 })
  assert.equal(client.calls.files[0].fileType, 'mp4')
  assert.equal(client.calls.files[0].duration, 4200)
  assert.equal(client.calls.attachments[0].video, true)
})

test('an oversized file is refused before uploading', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('big.bin', Buffer.alloc(31 * 1024 * 1024))
  await assert.rejects(
    () => bridge.replyJobFile({ jobId: task.jobId, path }),
    /超过飞书附件上限/,
  )
  assert.equal(client.calls.files.length, 0)
  assert.equal(client.calls.texts.length, 0, 'no caption may be sent for a refused attachment')
})

test('repeating an identical file reply does not re-upload', async () => {
  const client = fakeClient()
  const { bridge, task } = await pairedWithTask(client)
  const path = await asset('twice.zip', Buffer.from('same-bytes'))

  await bridge.replyJobFile({ jobId: task.jobId, path, text: 'once' })
  const second = await bridge.replyJobFile({ jobId: task.jobId, path, text: 'once' })
  assert.equal(second.duplicate, true)
  assert.equal(client.calls.files.length, 1, 'the identical retry must not re-upload')
  assert.equal(client.calls.attachments.length, 1)
})

test('attachment replies are refused for a task from another binding', async () => {
  const client = fakeClient()
  const { bridge } = await pairedWithTask(client)
  const path = await asset('x.png', PNG)
  await assert.rejects(
    () => bridge.replyJobImages({ jobId: 'not-mine', paths: [path] }),
    /不属于当前会话/,
  )
  await assert.rejects(
    () => bridge.replyJobFile({ jobId: 'not-mine', path }),
    /不属于当前会话/,
  )
})
