/**
 * Filter-ladder tests for `normalizeMessage`. Each case proves one rung of the
 * ladder narrows acceptance, and that every rejection names a stable reason.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { flattenRichText, normalizeMessage } from '../lib/feishu/message.js'

const BOT = 'ou_bot0000000000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'
const MESSAGE = 'om_message00000000000000000000000'

const bound = { botOpenId: BOT, chatId: CHAT, pairCode: null }
const pairing = { botOpenId: BOT, chatId: null, pairCode: 'ABC123' }

/** Build a valid text @ event, overridable per test. */
function event(overrides = {}) {
  const message = {
    message_id: MESSAGE,
    chat_id: CHAT,
    chat_type: 'group',
    message_type: 'text',
    content: JSON.stringify({ text: '@_user_1 帮我跑测试' }),
    mentions: [{ key: '@_user_1', id: { open_id: BOT }, name: '飞书机器人' }],
    create_time: '1700000000000',
    root_id: '',
    ...(overrides.message ?? {}),
  }
  const sender = { sender_type: 'user', sender_id: { open_id: SENDER }, ...(overrides.sender ?? {}) }
  return {
    header: { event_type: 'im.message.receive_v1', ...(overrides.header ?? {}) },
    event: { message, sender, ...(overrides.body ?? {}) },
  }
}

test('accepts a group text @ and normalizes it', () => {
  const result = normalizeMessage(event(), bound)
  assert.equal(result.messageId, MESSAGE)
  assert.equal(result.chatId, CHAT)
  assert.equal(result.senderId, SENDER)
  assert.equal(result.mentionedMe, true)
  assert.equal(result.mentionedAll, false)
  // The mention placeholder is substituted with the real name.
  assert.equal(result.text, '@飞书机器人 帮我跑测试')
  // A top-level message is its own thread root.
  assert.equal(result.rootId, MESSAGE)
})

test('rejects when the bot is not mentioned', () => {
  const reasons = []
  const result = normalizeMessage(event({
    message: { content: JSON.stringify({ text: '没人被 @' }), mentions: [] },
  }), bound, reason => reasons.push(reason))
  assert.equal(result, null)
  assert.deepEqual(reasons, ['no_bot_mention'])
})

test('accepts @所有人 but records it distinctly', () => {
  const result = normalizeMessage(event({
    message: { content: JSON.stringify({ text: '@_all 开会了' }), mentions: [] },
  }), bound)
  assert.equal(result.mentionedAll, true)
  assert.equal(result.mentionedMe, false)
  assert.match(result.text, /@所有人/)
})

test('rejects a message for a different group', () => {
  const reasons = []
  normalizeMessage(event({ message: { chat_id: 'oc_other0000000000000000000000000' } }), bound,
    reason => reasons.push(reason))
  assert.deepEqual(reasons, ['other_chat'])
})

test('rejects a p2p chat', () => {
  const reasons = []
  normalizeMessage(event({ message: { chat_type: 'p2p' } }), bound, reason => reasons.push(reason))
  assert.deepEqual(reasons, ['wrong_chat_type'])
})

test('rejects the bot’s own messages', () => {
  const reasons = []
  normalizeMessage(event({ sender: { sender_type: 'user', sender_id: { open_id: BOT } } }), bound,
    reason => reasons.push(reason))
  assert.deepEqual(reasons, ['own_sender'])
})

test('rejects other bots unless bot mentions are enabled', () => {
  const fromBot = event({ sender: { sender_type: 'bot', sender_id: { open_id: 'ou_otherbot00000000000000000000000' } } })
  const reasons = []
  assert.equal(normalizeMessage(fromBot, bound, reason => reasons.push(reason)), null)
  assert.deepEqual(reasons, ['non_human_sender'])

  // With the opt-in, a bot's direct @ is accepted.
  const accepted = normalizeMessage(fromBot, { ...bound, allowBotMentions: true })
  assert.equal(accepted.senderType, 'bot')
})

test('a bot’s @所有人 does not count as a direct mention', () => {
  const broadcast = event({
    sender: { sender_type: 'bot', sender_id: { open_id: 'ou_otherbot00000000000000000000000' } },
    message: { content: JSON.stringify({ text: '@_all 广播' }), mentions: [] },
  })
  const reasons = []
  assert.equal(normalizeMessage(broadcast, { ...bound, allowBotMentions: true }, reason => reasons.push(reason)), null)
  assert.deepEqual(reasons, ['no_bot_mention'])
})

test('rejects malformed identifiers', () => {
  for (const [mutate, reason] of [
    [{ chat_id: 'oc_../escape' }, 'invalid_chat_id'],
    [{ chat_id: 'oc_' }, 'invalid_chat_id'],
    [{ message_id: `om_${'a'.repeat(300)}` }, 'invalid_message_id'],
    [{ message_id: 'om_../escape' }, 'invalid_message_id'],
  ]) {
    const reasons = []
    normalizeMessage(event({ message: mutate }), bound, value => reasons.push(value))
    assert.deepEqual(reasons, [reason], `expected ${reason}`)
  }
})

test('rejects an event of another type', () => {
  const reasons = []
  normalizeMessage(event({ header: { event_type: 'im.chat.updated_v1' } }), bound, reason => reasons.push(reason))
  assert.deepEqual(reasons, ['wrong_event_type'])
})

test('rejects unusable content', () => {
  const reasons = []
  normalizeMessage(event({ message: { content: 'not json' } }), bound, reason => reasons.push(reason))
  assert.deepEqual(reasons, ['invalid_content'])
})

test('flattens rich text without duplicating locales', () => {
  const post = {
    zh_cn: { title: '标题', content: [[{ tag: 'text', text: '正文' }, { tag: 'at', user_id: 'all' }]] },
    en_us: { title: 'Title', content: [[{ tag: 'text', text: 'Body' }]] },
  }
  const { text, atIds } = flattenRichText(post)
  assert.match(text, /标题/)
  assert.match(text, /正文/)
  // Chinese wins; the English translation is never appended.
  assert.doesNotMatch(text, /Title/)
  assert.ok(atIds.has('all'))
})

test('accepts a rich-text post that @s the bot via an at tag', () => {
  const post = {
    zh_cn: { title: '', content: [[{ tag: 'at', user_id: BOT, user_name: '机器人' }, { tag: 'text', text: ' 部署一下' }]] },
  }
  // No mention metadata: the post body's at tag is the authority.
  const result = normalizeMessage(event({
    message: { message_type: 'post', content: JSON.stringify(post), mentions: [] },
  }), bound)
  assert.equal(result.mentionedMe, true)
  assert.match(result.text, /部署一下/)
})

test('pairing accepts the bare code and the 连接 prefix', () => {
  for (const text of ['ABC123', '连接ABC123', '链接ABC123', '连接 ABC123', '连接\u3000ABC123']) {
    const result = normalizeMessage(event({
      message: { chat_id: CHAT, content: JSON.stringify({ text: `@_user_1 ${text}` }) },
    }), pairing)
    assert.notEqual(result, null, `expected pairing to accept ${JSON.stringify(text)}`)
    assert.equal(result.pairing, true)
    assert.equal(result.text, '连接 ABC123')
  }
})

test('pairing rejects a wrong or malformed code', () => {
  for (const text of ['ABC124', 'ABC12', 'hello', '连接']) {
    const reasons = []
    normalizeMessage(event({
      message: { content: JSON.stringify({ text: `@_user_1 ${text}` }) },
    }), pairing, reason => reasons.push(reason))
    assert.deepEqual(reasons, ['pairing_mismatch'], `expected mismatch for ${JSON.stringify(text)}`)
  }
})

test('pairing learns the group it is paired from', () => {
  // While pairing, chatId is unknown, so the first group that echoes the code
  // wins — that is exactly how the binding learns its group.
  const result = normalizeMessage(event({
    message: {
      chat_id: 'oc_anywhere000000000000000000000',
      content: JSON.stringify({ text: '@_user_1 ABC123' }),
    },
  }), pairing)
  assert.notEqual(result, null)
  assert.equal(result.chatId, 'oc_anywhere000000000000000000000')
})

test('invalid settings never widen acceptance', () => {
  for (const [settings, reason] of [
    [{ botOpenId: 'not-an-open-id', chatId: CHAT, pairCode: null }, 'invalid_settings'],
    [{ botOpenId: BOT, chatId: null, pairCode: null }, 'invalid_settings'],
    [{ botOpenId: BOT, chatId: 'oc_', pairCode: null }, 'invalid_settings'],
    [{ botOpenId: BOT, chatId: null, pairCode: 'lower' }, 'invalid_settings'],
    // A well-formed but different chat id is refused as the wrong group.
    [{ botOpenId: BOT, chatId: 'oc_bad', pairCode: null }, 'other_chat'],
  ]) {
    const reasons = []
    assert.equal(normalizeMessage(event(), settings, value => reasons.push(value)), null)
    assert.deepEqual(reasons, [reason])
  }
})

test('missing event or sender is rejected, not widened', () => {
  const reasons = []
  normalizeMessage({ header: { event_type: 'im.message.receive_v1' }, event: {} }, bound,
    reason => reasons.push(reason))
  assert.deepEqual(reasons, ['missing_message'])
})

test('replies inside a thread keep the thread root', () => {
  const result = normalizeMessage(event({
    message: { root_id: 'om_root00000000000000000000000000', thread_id: 'omt_topic000000000000000000000000' },
  }), bound)
  assert.equal(result.rootId, 'om_root00000000000000000000000000')
  assert.equal(result.topicId, 'omt_topic000000000000000000000000')
})
