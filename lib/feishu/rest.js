/**
 * Feishu REST client: tenant token, bot identity, replies, uploads, downloads.
 *
 * Design rules, all of which are load-bearing:
 *  - The tenant access token lives only in this closure. It is never persisted,
 *    never returned to a caller, and never written to a log.
 *  - Request targets are built from validated identifiers only. No URL ever
 *    comes from message text or model output, so an injected string cannot
 *    redirect a call.
 *  - A reply always targets a specific message and is sent as a thread reply,
 *    with a caller-supplied deduplication UUID so a retry cannot double-post.
 *
 * Official contracts:
 *  - https://open.feishu.cn/document/server-docs/authentication-management/access-token/tenant_access_token_internal
 *  - https://open.feishu.cn/document/client-docs/bot-v3/obtain-bot-info
 *  - https://open.feishu.cn/document/server-docs/im-v1/message/reply
 *  - https://open.feishu.cn/document/server-docs/im-v1/message/create
 *  - https://open.feishu.cn/document/server-docs/im-v1/image/create
 *  - https://open.feishu.cn/document/server-docs/im-v1/file/create
 *
 * @module lib/feishu/rest
 */

const ORIGIN = 'https://open.feishu.cn'
const TOKEN_PATH = '/open-apis/auth/v3/tenant_access_token/internal'
const BOT_PATH = '/open-apis/bot/v3/info'
const IMAGE_PATH = '/open-apis/im/v1/images'
const FILE_PATH = '/open-apis/im/v1/files'
const MESSAGE_PATH = '/open-apis/im/v1/messages'

/** Token failures that mean "refresh and retry once". */
const INVALID_TOKEN_CODES = new Set([99_991_663, 99_991_665])

const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,256}$/
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,256}$/
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,256}$/
const IMAGE_KEY = /^img_[A-Za-z0-9_-]{1,256}$/
const FILE_KEY = /^file_[A-Za-z0-9_-]{1,256}$/

/** Hard limits enforced before any bytes are uploaded. */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024
export const MAX_FILE_BYTES = 30 * 1024 * 1024
export const MAX_REPLY_IMAGES = 2

/** Accepted image media types, mapped to the filename Feishu expects. */
const IMAGE_FILENAMES = Object.freeze({
  'image/png': 'image.png',
  'image/jpeg': 'image.jpg',
  'image/webp': 'image.webp',
})

/** A Feishu request failure carrying only a safe message and business code. */
export class FeishuError extends Error {
  /**
   * @param {string} message - user-facing Chinese message, never upstream text.
   * @param {number|null} [code] - Feishu business code when one was returned.
   */
  constructor(message = '飞书请求失败，请检查配置、权限或网络。', code = null) {
    const businessCode = Number.isSafeInteger(code) ? code : null
    super(businessCode === null ? message : `${message}（错误码 ${businessCode}）`)
    this.name = 'FeishuError'
    this.code = businessCode
  }
}

/** A caller-supplied value failed local validation. */
function invalidInput(detail) {
  return new FeishuError(detail)
}

/** True when a string is non-empty, bounded, and free of control characters. */
function nonemptyString(value, maximum = 4096) {
  return typeof value === 'string' && value.length > 0 && value.length <= maximum
    && !/[\x00-\x1f\x7f]/.test(value) && value.trim().length > 0
}

/** Anchored identifier test: a prefix match must never pass. */
function matchesId(pattern, value) {
  return typeof value === 'string' && pattern.exec(value)?.[0] === value
}

/**
 * Detect a binary download response as opposed to a JSON error body.
 * @param {Response} response - raw response.
 * @returns {boolean} whether the body is a file.
 */
function isFileResponse(response) {
  if (response.status !== 200 || response.body === null) return false
  const disposition = response.headers.get('content-disposition') ?? ''
  if (/^\s*attachment\s*(?:;|$)/i.test(disposition)) return true
  const mime = response.headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase()
  return Boolean(mime && !/(?:^|[+/])json$|^text\/(?:plain|html)$/.test(mime))
}

/**
 * Read a small JSON error body from a failed download response.
 * @param {Response} response - response whose body is a JSON error.
 * @returns {Promise<object|null>} parsed payload, or null.
 */
async function readDownloadError(response) {
  if (response.body === null) return null
  const reader = response.body.getReader()
  const chunks = []
  let size = 0
  try {
    for (;;) {
      const { done, value } = await reader.read()
      if (done) return JSON.parse(Buffer.concat(chunks, size).toString('utf8'))
      size += value.byteLength
      if (size > 64 * 1024) return null
      chunks.push(value)
    }
  } catch {
    return null
  } finally {
    await reader.cancel().catch(() => {})
    reader.releaseLock()
  }
}

/**
 * Create a bound Feishu client.
 *
 * @param {object} options - client options.
 * @param {string} options.appId - Feishu app id (`cli_…`).
 * @param {string} options.appSecret - Feishu app secret.
 * @param {typeof fetch} [options.fetchImpl] - fetch implementation (tests).
 * @returns {object} frozen client with the operations this plugin needs.
 */
export function createFeishuClient({ appId, appSecret, fetchImpl = globalThis.fetch } = {}) {
  if (!nonemptyString(appId, 256) || !/^cli_[A-Za-z0-9_-]+$/.test(appId)
    || !nonemptyString(appSecret) || typeof fetchImpl !== 'function') {
    throw invalidInput('飞书应用凭据不完整或格式不正确。')
  }

  let cachedToken = null
  let expiresAt = 0
  let tokenRequest = null

  /**
   * Perform one HTTP request, normalizing transport failures.
   * @param {string} path - origin-relative path with query string.
   * @param {object} [options] - request options.
   * @returns {Promise<object|Response>} normalized result, or a raw file response.
   */
  async function request(path, { method = 'GET', body, token, timeout = 20_000, download = false } = {}) {
    let response
    const multipart = body instanceof FormData
    try {
      response = await fetchImpl(ORIGIN + path, {
        method,
        headers: {
          ...(multipart ? {} : { 'content-type': 'application/json; charset=utf-8' }),
          ...(token === undefined ? {} : { authorization: `Bearer ${token}` }),
        },
        ...(body === undefined ? {} : { body: multipart ? body : JSON.stringify(body) }),
        redirect: 'error',
        credentials: 'omit',
        signal: AbortSignal.timeout(timeout),
      })
    } catch {
      // Native fetch errors can embed URLs, proxy credentials, or headers.
      throw new FeishuError('飞书网络请求失败，请检查网络后重试。')
    }
    if (download && isFileResponse(response)) return { file: response }
    let payload = null
    try {
      payload = download ? await readDownloadError(response) : await response.json()
    } catch {
      // A non-JSON body is indistinguishable from an empty one here.
      payload = null
    }
    if (payload === null || typeof payload !== 'object' || Array.isArray(payload)) payload = null
    return { ok: response.ok === true, status: Number.isInteger(response.status) ? response.status : null, payload }
  }

  /**
   * Assert a payload reports success and return it.
   * @param {object} result - normalized request result.
   * @returns {object} the payload.
   */
  function success(result) {
    const code = result.payload?.code
    if (!result.ok || code !== 0) {
      throw new FeishuError(undefined, Number.isSafeInteger(code) ? code : null)
    }
    return result.payload
  }

  /**
   * Return a cached tenant token, refreshing it when expired.
   * @returns {Promise<string>} the token.
   */
  async function getTenantToken() {
    if (cachedToken !== null && Date.now() < expiresAt) return cachedToken
    if (tokenRequest !== null) return tokenRequest
    tokenRequest = (async () => {
      const data = success(await request(TOKEN_PATH, {
        method: 'POST', body: { app_id: appId, app_secret: appSecret },
      }))
      if (!nonemptyString(data.tenant_access_token, 16_384) || !Number.isFinite(data.expire) || data.expire <= 0) {
        throw new FeishuError('飞书认证响应无效，请稍后重试。')
      }
      cachedToken = data.tenant_access_token
      // Refresh slightly early so an in-flight request never races expiry.
      const margin = Math.min(60, data.expire * 0.1)
      expiresAt = Date.now() + (data.expire - margin) * 1000
      return cachedToken
    })().finally(() => { tokenRequest = null })
    return tokenRequest
  }

  /**
   * Run one authorized request, refreshing the token once on rejection.
   * @param {string} path - request path.
   * @param {object} [options] - request options.
   * @returns {Promise<object|Response>} the payload or file response.
   */
  async function authorized(path, options) {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await getTenantToken()
      const result = await request(path, { ...options, token })
      if (result.file !== undefined) return result.file
      const expired = result.status === 401 || INVALID_TOKEN_CODES.has(result.payload?.code)
      if (expired) {
        // A slow request holding an older token must not erase a newer refresh.
        if (cachedToken === token) { cachedToken = null; expiresAt = 0 }
        if (attempt === 0) continue
      }
      if (options?.download === true) {
        const code = result.payload?.code
        if (code === 234_037) throw new FeishuError('该附件超过飞书单文件 100 MB 下载上限。', code)
        throw new FeishuError('飞书未返回可下载的附件，请检查群权限或文件状态。', code)
      }
      return success(result)
    }
    throw new FeishuError()
  }

  /**
   * Reply into one message's thread.
   * @param {string} messageId - target message id.
   * @param {string} msgType - Feishu message type.
   * @param {object} content - type-specific content object.
   * @param {string} uuid - deduplication id; a retry with the same value is idempotent.
   * @returns {Promise<{messageId: string}>} the created reply.
   */
  async function replyToMessage(messageId, msgType, content, uuid) {
    if (!matchesId(MESSAGE_ID, messageId) || !nonemptyString(uuid, 50)) throw invalidInput('飞书回复参数无效。')
    const body = {
      msg_type: msgType,
      content: JSON.stringify(content),
      // Always answer inside the originating thread, never as a new group post.
      reply_in_thread: true,
      uuid,
    }
    const data = await authorized(`${MESSAGE_PATH}/${encodeURIComponent(messageId)}/reply`, { method: 'POST', body })
    const replyId = data.data?.message_id
    if (!MESSAGE_ID.test(replyId ?? '')) throw new FeishuError('飞书回复响应无效，请稍后核对消息状态。')
    return { messageId: replyId }
  }

  return Object.freeze({
    /**
     * Read this bot's own identity, which the filter ladder needs.
     * @returns {Promise<{openId: string, name: string}>} bot identity.
     */
    async botInfo() {
      const data = await authorized(BOT_PATH)
      // This legacy endpoint returns `bot` at the root, unlike IM's `data`.
      const bot = data.bot
      if (bot === undefined || !OPEN_ID.test(bot.open_id ?? '') || typeof bot.app_name !== 'string') {
        throw new FeishuError('飞书机器人信息响应无效，请检查机器人能力。')
      }
      return { openId: bot.open_id, name: bot.app_name }
    },

    /**
     * Reply with plain text. The caller injects the real `@` prefix.
     * @param {string} messageId - target message id.
     * @param {string} text - message text.
     * @param {string} uuid - deduplication id.
     * @returns {Promise<{messageId: string}>} the created reply.
     */
    async replyText(messageId, text, uuid) {
      if (typeof text !== 'string' || text.length === 0) throw invalidInput('飞书回复正文不能为空。')
      return replyToMessage(messageId, 'text', { text }, uuid)
    },

    /**
     * Reply with a rich-text post carrying a real `@` mention and images.
     * @param {string} messageId - target message id.
     * @param {object} options - reply content.
     * @param {string} options.sender - the `ou_…` id to mention.
     * @param {string} [options.text] - caption placed after the mention.
     * @param {string[]} options.imageKeys - uploaded image keys.
     * @param {string} uuid - deduplication id.
     * @returns {Promise<{messageId: string}>} the created reply.
     */
    async replyWithImages(messageId, { sender, text = '', imageKeys } = {}, uuid) {
      if (!matchesId(OPEN_ID, sender) || typeof text !== 'string'
        || !Array.isArray(imageKeys) || imageKeys.length === 0 || imageKeys.length > MAX_REPLY_IMAGES) {
        throw invalidInput('飞书图文回复参数无效。')
      }
      // A post mention is the only form that produces a real notification.
      const intro = [{ tag: 'at', user_id: sender }]
      if (text !== '') intro.push({ tag: 'text', text: ` ${text}` })
      const content = [intro]
      for (const imageKey of imageKeys) {
        if (!matchesId(IMAGE_KEY, imageKey)) throw invalidInput('飞书图片标识无效。')
        content.push([{ tag: 'img', image_key: imageKey }])
      }
      return replyToMessage(messageId, 'post', { zh_cn: { title: '', content } }, uuid)
    },

    /**
     * Reply with one uploaded file or video.
     * @param {string} messageId - target message id.
     * @param {object} options - attachment facts.
     * @param {string} options.fileKey - uploaded file key.
     * @param {boolean} [options.video] - send as a playable video message.
     * @param {string} [options.imageKey] - video cover image.
     * @param {string} uuid - deduplication id.
     * @returns {Promise<{messageId: string}>} the created reply.
     */
    async replyFile(messageId, { fileKey, video = false, imageKey } = {}, uuid) {
      if (!matchesId(FILE_KEY, fileKey) || typeof video !== 'boolean'
        || (imageKey !== undefined && (!video || !matchesId(IMAGE_KEY, imageKey)))) {
        throw invalidInput('飞书附件回复参数无效。')
      }
      const content = { file_key: fileKey }
      if (imageKey !== undefined) content.image_key = imageKey
      return replyToMessage(messageId, video ? 'media' : 'file', content, uuid)
    },

    /**
     * Upload one image for use in a message.
     * @param {object} options - image bytes and media type.
     * @returns {Promise<string>} the image key.
     */
    async uploadImage({ bytes, mime } = {}) {
      if (!Buffer.isBuffer(bytes) || bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES
        || typeof mime !== 'string' || !Object.hasOwn(IMAGE_FILENAMES, mime)) {
        throw invalidInput('飞书图片参数无效或超过 10 MiB。')
      }
      const body = new FormData()
      body.set('image_type', 'message')
      body.set('image', new Blob([bytes], { type: mime }), IMAGE_FILENAMES[mime])
      const data = await authorized(IMAGE_PATH, { method: 'POST', body })
      const imageKey = data.data?.image_key
      if (!matchesId(IMAGE_KEY, imageKey)) throw new FeishuError('飞书图片上传响应无效，请稍后重试。')
      return imageKey
    },

    /**
     * Upload one file for use in a message.
     * @param {object} options - file bytes and metadata.
     * @returns {Promise<string>} the file key.
     */
    async uploadFile({ bytes, fileName, fileType = 'stream', duration } = {}) {
      if (!nonemptyString(fileName, 255) || /[\\/]/.test(fileName) || fileName === '.' || fileName === '..'
        || !Buffer.isBuffer(bytes) || bytes.length === 0 || !['stream', 'mp4'].includes(fileType)
        || (duration !== undefined && (!Number.isSafeInteger(duration) || duration <= 0 || duration > 2_147_483_647))) {
        throw invalidInput('飞书文件参数无效。')
      }
      if (bytes.length > MAX_FILE_BYTES) {
        // Report the real size and the ceiling before uploading anything.
        throw new FeishuError(
          `文件「${fileName}」大小为 ${bytes.length} 字节（${(bytes.length / 1024 / 1024).toFixed(2)} MiB），`
          + `超过飞书附件上限 ${MAX_FILE_BYTES} 字节（30 MiB）。`,
        )
      }
      const body = new FormData()
      body.set('file_type', fileType)
      body.set('file_name', fileName)
      if (duration !== undefined) body.set('duration', String(duration))
      body.set('file', new Blob([bytes], { type: fileType === 'mp4' ? 'video/mp4' : 'application/octet-stream' }), fileName)
      const data = await authorized(FILE_PATH, { method: 'POST', body, timeout: 120_000 })
      const fileKey = data.data?.file_key
      if (!matchesId(FILE_KEY, fileKey)) throw new FeishuError('飞书文件上传响应无效，请稍后重试。')
      return fileKey
    },

    /**
     * Read one message by id.
     *
     * A reply that quotes an earlier message carries only the parent's id, not
     * its content, so a quoted picture or file has to be fetched separately.
     *
     * @param {string} messageId - the message to read.
     * @returns {Promise<{messageType: string, content: object|null, parentId: string|null, rootId: string|null}>}
     *   the message's type and parsed content.
     */
    async getMessage(messageId) {
      if (!matchesId(MESSAGE_ID, messageId)) throw invalidInput('飞书消息标识无效。')
      const data = await authorized(`${MESSAGE_PATH}/${encodeURIComponent(messageId)}`)
      const items = data.data?.items
      const item = Array.isArray(items) ? items[0] : undefined
      if (item === undefined || typeof item !== 'object') {
        throw new FeishuError('飞书未返回该消息，请检查应用的消息读取权限。')
      }
      let content = null
      const body = item.body?.content
      if (typeof body === 'string' && body.length <= 1024 * 1024) {
        try {
          const parsed = JSON.parse(body)
          content = typeof parsed === 'object' && parsed !== null ? parsed : null
        } catch {
          content = null
        }
      }
      return {
        messageType: typeof item.msg_type === 'string' ? item.msg_type : '',
        content,
        parentId: typeof item.parent_id === 'string' && item.parent_id !== '' ? item.parent_id : null,
        rootId: typeof item.root_id === 'string' && item.root_id !== '' ? item.root_id : null,
      }
    },

    /**
     * Download one attachment from a message.
     *
     * Feishu serves images and files through the same endpoint but separates
     * them by the `type` query parameter, so the caller must say which it holds.
     *
     * @param {object} options - target coordinates.
     * @param {string} options.messageId - the message that carries the resource.
     * @param {string} options.fileKey - the `img_` or `file_` key.
     * @param {'file'|'image'} [options.type] - resource family.
     * @returns {Promise<Response>} the streaming body.
     */
    async downloadMessageFile({ messageId, fileKey, type = 'file' } = {}) {
      if (type !== 'file' && type !== 'image') throw invalidInput('飞书附件类型无效。')
      // An image key is `img_`, a file key is `file_`; accept the shape the
      // declared type requires rather than one fixed pattern.
      const keyPattern = type === 'image' ? IMAGE_KEY : FILE_KEY
      if (!matchesId(MESSAGE_ID, messageId) || !matchesId(keyPattern, fileKey)) {
        throw invalidInput('飞书附件下载参数无效。')
      }
      const resource = `${MESSAGE_PATH}/${encodeURIComponent(messageId)}/resources/${encodeURIComponent(fileKey)}`
      return authorized(`${resource}?type=${type}`, { download: true, timeout: 120_000 })
    },

    /**
     * Send a new text message into a group's main timeline.
     * @param {string} chatId - target group id.
     * @param {string} text - message text.
     * @param {string} uuid - deduplication id.
     * @returns {Promise<{messageId: string}>} the created message.
     */
    async sendGroupText(chatId, text, uuid) {
      if (!matchesId(CHAT_ID, chatId) || typeof text !== 'string' || text.trim() === ''
        || !nonemptyString(uuid, 50)) {
        throw invalidInput('飞书群消息参数无效。')
      }
      const body = { receive_id: chatId, msg_type: 'text', content: JSON.stringify({ text }), uuid }
      const data = await authorized(`${MESSAGE_PATH}?receive_id_type=chat_id`, { method: 'POST', body })
      const messageId = data.data?.message_id
      if (!MESSAGE_ID.test(messageId ?? '')) throw new FeishuError('飞书发送响应无效，请先核对消息状态。')
      return { messageId }
    },
  })
}
