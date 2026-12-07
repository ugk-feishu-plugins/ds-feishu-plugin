/**
 * Feishu `im.message.receive_v1` normalization and the acceptance filter.
 *
 * Every rejection names a stable reason so the config page can show *why* a
 * message was dropped without ever exposing message text, sender identity, or
 * group identity. The ladder is ordered cheapest-and-safest first; a missing or
 * malformed field always narrows, never widens, what is accepted.
 *
 * @module lib/feishu/message
 */

/** Feishu identifier shapes. Each is anchored, so a prefix match never passes. */
const MESSAGE_ID = /^om_[A-Za-z0-9_-]{1,256}$/
const TOPIC_ID = /^omt_[A-Za-z0-9_-]{1,256}$/
const CHAT_ID = /^oc_[A-Za-z0-9_-]{1,256}$/
const OPEN_ID = /^ou_[A-Za-z0-9_-]{1,256}$/
/** Uploaded resource keys carried by image and file message content. */
const IMAGE_KEY = /^img_[A-Za-z0-9_-]{1,256}$/
const FILE_KEY = /^file_[A-Za-z0-9_-]{1,256}$/
/** The `@所有人` token Feishu embeds in message text. */
const ALL_TOKEN = /(?<!\w)@_all(?!\w)/

/** Refuse absurd payloads before parsing them. */
const MAX_CONTENT_BYTES = 1024 * 1024

/** Pairing-code alphabet and length, mirrored by the UI. */
export const PAIR_CODE_PATTERN = /^[A-Z0-9]{6,12}$/

/**
 * Read a property from either a plain object or a class instance.
 * @param {unknown} value - object or instance.
 * @param {string} name - property name.
 * @param {unknown} [fallback] - value when absent.
 * @returns {unknown} the value.
 */
function field(value, name, fallback = undefined) {
  if (value === null || value === undefined) return fallback
  if (typeof value === 'object') {
    const direct = value[name]
    return direct === undefined ? fallback : direct
  }
  return fallback
}

/** Coerce to a string, mapping every non-string to the empty string. */
function string(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Parse a Feishu content blob, which arrives as a JSON string.
 * @param {unknown} value - raw content.
 * @returns {object|null} the parsed object, or null when unusable.
 */
function parseContent(value) {
  if (typeof value === 'object' && value !== null) return value
  if (typeof value !== 'string' || value.length > MAX_CONTENT_BYTES) return null
  try {
    const parsed = JSON.parse(value)
    return typeof parsed === 'object' && parsed !== null ? parsed : null
  } catch {
    return null
  }
}

/**
 * Flatten a Feishu rich-text (`post`) body into plain text.
 *
 * Post bodies nest rows of tags and wrap translations in locale keys. The walk
 * returns on the first locale it finds so Chinese and English renderings of one
 * message are never concatenated into duplicated text.
 *
 * An `img` tag inside a post carries its own `image_key`; those keys are
 * collected rather than dropped, because a picture sent together with a caption
 * arrives exactly this way.
 *
 * @param {unknown} content - parsed post content.
 * @param {boolean} [removeMentions] - drop `at` tags entirely (pairing codes).
 * @returns {{text: string, atIds: Set<string>, imageKeys: string[]}} flattened text,
 *   mentioned ids, and any embedded image keys in order.
 */
export function flattenRichText(content, removeMentions = false) {
  const atIds = new Set()
  const imageKeys = []
  let budget = 10_000

  const walk = (value, depth) => {
    budget -= 1
    if (depth > 64 || budget < 0) return ''
    if (Array.isArray(value)) {
      const separator = value.some(item => Array.isArray(item)) ? '\n' : ''
      return value.map(item => walk(item, depth + 1)).filter(Boolean).join(separator)
    }
    if (typeof value !== 'object' || value === null) return ''
    const tag = string(value.tag)
    if (tag === 'at') {
      const identity = string(value.user_id) || string(value.open_id)
      if (identity !== '') atIds.add(identity)
      if (removeMentions) return ''
      const name = string(value.user_name)
      if (name !== '') return `@${name}`
      return identity === 'all' || identity === '@_all' ? '@所有人' : '@成员'
    }
    if (tag === 'text' || tag === 'a' || tag === 'md' || tag === 'code' || tag === 'code_block') {
      const text = string(value.text)
      if (text !== '') return text
      return tag === 'a' ? string(value.href) : ''
    }
    if (tag === 'img') {
      const imageKey = string(value.image_key)
      if (imageKey !== '') imageKeys.push(imageKey)
      return '[图片]'
    }
    if ('title' in value || 'content' in value) {
      const title = string(value.title)
      const body = walk(value.content, depth + 1)
      return [title, body].filter(Boolean).join('\n')
    }
    for (const locale of ['zh_cn', 'en_us', 'ja_jp']) {
      const nested = value[locale]
      if (Array.isArray(nested) || (typeof nested === 'object' && nested !== null)) {
        return walk(nested, depth + 1)
      }
    }
    for (const nested of Object.values(value)) {
      if (Array.isArray(nested) || (typeof nested === 'object' && nested !== null)) {
        return walk(nested, depth + 1)
      }
    }
    return ''
  }

  return { text: walk(content, 0), atIds, imageKeys }
}

/**
 * Decide whether one raw event is an acceptable group @ message for this binding.
 *
 * @param {unknown} event - decoded event payload (the `event` field or whole body).
 * @param {object} settings - current binding settings.
 * @param {string} settings.botOpenId - this bot's `ou_…` id.
 * @param {string|null} settings.chatId - bound group id, null while pairing.
 * @param {string|null} settings.pairCode - active pairing code, null when bound.
 * @param {boolean} [settings.allowBotMentions] - accept direct @s from other bots.
 * @param {(reason: string) => void} [report] - rejection-reason observer.
 * @returns {object|null} the normalized message, or null when filtered.
 */
export function normalizeMessage(event, settings, report) {
  const reject = (reason) => {
    if (typeof report === 'function') report(reason)
    return null
  }

  const botOpenId = string(field(settings, 'botOpenId'))
  const chatId = string(field(settings, 'chatId'))
  const pairCode = string(field(settings, 'pairCode'))
  if (!OPEN_ID.test(botOpenId)) return reject('invalid_settings')
  const pairing = pairCode !== '' && chatId === ''
  if (pairing && !PAIR_CODE_PATTERN.test(pairCode)) return reject('invalid_settings')
  if (!pairing && !CHAT_ID.test(chatId)) return reject('invalid_settings')

  const header = field(event, 'header')
  const eventType = field(header, 'event_type')
  if (eventType !== undefined && eventType !== null && eventType !== 'im.message.receive_v1') {
    return reject('wrong_event_type')
  }
  const body = field(event, 'event') ?? event
  const message = field(body, 'message')
  const sender = field(body, 'sender')
  if (message === null || message === undefined || sender === null || sender === undefined) {
    return reject('missing_message')
  }

  const messageChatId = string(field(message, 'chat_id'))
  const messageId = string(field(message, 'message_id'))
  if (!CHAT_ID.test(messageChatId)) return reject('invalid_chat_id')
  if (!MESSAGE_ID.test(messageId)) return reject('invalid_message_id')
  // Only group chats: a p2p message has no @ semantics to honour.
  if (field(message, 'chat_type') !== 'group') return reject('wrong_chat_type')
  if (!pairing && messageChatId !== chatId) return reject('other_chat')

  const senderType = string(field(sender, 'sender_type'))
  const senderId = string(field(field(sender, 'sender_id'), 'open_id'))
  const fromBot = senderType === 'bot'
  const allowBotMentions = field(settings, 'allowBotMentions') === true
  if (senderType !== 'user' && !(fromBot && !pairing && allowBotMentions)) return reject('non_human_sender')
  if (!OPEN_ID.test(senderId)) return reject('missing_sender_id')
  // The bot's own messages can echo its replies back through the subscription.
  if (senderId === botOpenId) return reject('own_sender')

  const messageType = string(field(message, 'message_type'))
  const content = parseContent(field(message, 'content'))
  if (content === null) return reject('invalid_content')

  const rawMentions = field(message, 'mentions')
  const mentions = Array.isArray(rawMentions) ? rawMentions : []
  let mentionedMe = false
  let mentionedAll = false
  const substitutions = new Map()
  const mentionKeys = []
  for (const mention of mentions) {
    const identity = string(field(field(mention, 'id'), 'open_id'))
    const key = string(field(mention, 'key'))
    if (identity === botOpenId) mentionedMe = true
    const isAll = key === '@_all' || identity === 'all' || identity === '@_all'
      || field(mention, 'mentioned_type') === 'all'
    if (isAll) mentionedAll = true
    if (key !== '' && key.length < 256 && (identity !== '' || isAll)) {
      mentionKeys.push(key)
      const name = string(field(mention, 'name'))
      substitutions.set(key, `@${name !== '' ? name : (isAll ? '所有人' : '成员')}`)
    }
  }

  let text = ''
  let pairingText = ''
  /** An image embedded in a post body, when the message carried one. */
  let postImageKey = null
  if (messageType === 'text') {
    const raw = string(content.text)
    mentionedAll = mentionedAll || ALL_TOKEN.test(raw)
    // Mention keys appear in the raw text as placeholders like `@_user_1`.
    pairingText = raw
    for (const key of [...mentionKeys].sort((a, b) => b.length - a.length)) {
      pairingText = pairingText.split(key).join('')
    }
    if (mentionedAll) pairingText = pairingText.replace(ALL_TOKEN, '')
    text = raw
    for (const [key, name] of [...substitutions].sort((a, b) => b[0].length - a[0].length)) {
      text = text.split(key).join(name)
    }
    if (mentionedAll) text = text.replace(ALL_TOKEN, '@所有人')
  } else if (messageType === 'post') {
    const rich = flattenRichText(content)
    text = rich.text
    // A post body carries `at` tags, which are authoritative for bots because
    // their mention metadata is often absent.
    if (!fromBot && rich.atIds.has(botOpenId)) mentionedMe = true
    if (rich.atIds.has('all') || rich.atIds.has('@_all')) mentionedAll = true
    // Pictures sent together with a caption arrive as `img` tags inside the
    // post, not as a separate image message. Keep the first key so the task can
    // point at the picture.
    const firstImage = rich.imageKeys.find(key => IMAGE_KEY.test(key))
    if (firstImage !== undefined) postImageKey = firstImage
    pairingText = flattenRichText(content, true).text
    for (const key of [...mentionKeys].sort((a, b) => b.length - a.length)) {
      pairingText = pairingText.split(key).join('')
    }
    if (mentionedAll) pairingText = pairingText.replace(ALL_TOKEN, '')
  } else if (messageType === 'image') {
    // An image on its own is a real message: the author sent a picture and
    // nothing else. Its `content` is `{ image_key }`, and the text is empty by
    // nature, so the mention gate below is satisfied by the mention metadata
    // that accompanies the message. Without this branch the message would be
    // silently dropped as "no bot mention".
    const imageKey = string(content.image_key)
    if (!IMAGE_KEY.test(imageKey)) return reject('invalid_content')
    // The model needs to know a picture is attached; it fetches the bytes with
    // the attachment tool rather than receiving them inline.
    text = '[图片]'
    pairingText = ''
  } else if (messageType === 'file' || messageType === 'audio' || messageType === 'media') {
    // Same reasoning as an image: an attachment with no caption is still work.
    const fileKey = string(content.file_key)
    if (!FILE_KEY.test(fileKey)) return reject('invalid_content')
    const fileName = string(content.file_name)
    text = fileName === '' ? '[附件]' : `[附件] ${fileName}`
    pairingText = ''
  } else if (fromBot) {
    return reject('invalid_content')
  }

  // A bot must @ this bot *specifically*; a broadcast from another bot would
  // otherwise wake every bound session in the group at once.
  const hasMention = fromBot ? mentionedMe && !mentionedAll : mentionedMe || mentionedAll
  if (!hasMention) return reject('no_bot_mention')

  if (pairing && !new RegExp(`^(?:连接|链接)?[\\s\\u3000]*${escapeRegExp(pairCode)}$`).test(pairingText.trim())) {
    return reject('pairing_mismatch')
  }

  const rootId = string(field(message, 'root_id')) || messageId
  if (!MESSAGE_ID.test(rootId)) return reject('invalid_root_id')
  const topicId = field(message, 'thread_id')
  if (fromBot && topicId !== null && topicId !== undefined && topicId !== '' && !TOPIC_ID.test(string(topicId))) {
    return reject('invalid_root_id')
  }
  const parentId = string(field(message, 'parent_id'))
  const createTime = normalizeCreateTime(field(message, 'create_time'))

  const normalized = {
    messageId,
    rootId,
    chatId: messageChatId,
    senderId,
    senderType,
    messageType,
    createTime,
    text,
    mentionedMe,
    mentionedAll,
  }
  if (TOPIC_ID.test(string(topicId))) normalized.topicId = string(topicId)
  if (MESSAGE_ID.test(parentId)) normalized.parentId = parentId
  // Carry the resource key so the task record can point at the attachment the
  // author actually sent. Without it the picture or file is unreachable.
  if (messageType === 'image') {
    const imageKey = string(content.image_key)
    if (IMAGE_KEY.test(imageKey)) normalized.imageKey = imageKey
  } else if (messageType === 'post') {
    // A caption-plus-picture post carries its picture as an img tag.
    if (postImageKey !== null) normalized.imageKey = postImageKey
  } else if (messageType === 'file' || messageType === 'audio' || messageType === 'media') {
    const fileKey = string(content.file_key)
    if (FILE_KEY.test(fileKey)) normalized.fileKey = fileKey
    const fileName = string(content.file_name)
    if (fileName !== '') normalized.fileName = fileName
  }
  if (pairing) {
    // The pairing message is not a task: its text is replaced by a fixed token.
    normalized.pairing = true
    normalized.text = '连接 ' + pairCode
  }
  return normalized
}

/** Escape a literal string for use inside a RegExp. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * Normalize Feishu's millisecond `create_time` (a string or number) to digits.
 * @param {unknown} value - raw value.
 * @returns {string} decimal digits, or `'0'` when unusable.
 */
function normalizeCreateTime(value) {
  if (typeof value === 'number' && Number.isInteger(value) && value >= 0) return String(value)
  if (typeof value === 'string' && /^\d+$/.test(value)) return value
  return '0'
}
