/**
 * Localization: the console must render complete copy in both shipped
 * languages, through the host's translate seat, with every key present in both
 * dictionaries.
 *
 * This renders the real component in each language and asserts on the produced
 * text, so a missing key (which the host renders as the raw key) fails here.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import vm from 'node:vm'
import { test } from 'node:test'
import { createHarness } from './client-harness.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** A bound, connected session, so every labelled region renders. */
const BOUND = {
  sessionId: 's',
  configured: true,
  enabled: true,
  state: 'connected',
  pairing: null,
  binding: {
    appId: 'cli_a1b2c3d4e5',
    botOpenId: 'ou_probe',
    botName: 'bot-name',
    chatId: 'oc_group',
    allowBotMentions: false,
    automationTier: 'B',
    createdAt: '2026-12-01T00:00:00.000Z',
  },
  counts: { received: 12, accepted: 9, filtered: 3, errors: 0 },
  filterReasons: { no_bot_mention: 2, other_chat: 1 },
  jobs: { total: 9, pending: 2, replied: 7 },
  failed: [],
  lastError: null,
  startedAt: '2026-12-01T00:00:00.000Z',
}

/**
 * Render the open panel in one language and collect its visible text.
 * @param {'zh'|'en'} language - active language.
 * @param {object} [status] - status payload to serve.
 * @param {object} [extra] - extra status overrides.
 * @returns {Promise<{text: string, nodes: object[], harness: object}>} rendered facts.
 */
async function render(language, status = BOUND, extra = {}) {
  const harness = createHarness({
    openPanel: true,
    language,
    fetchPayload: { ok: true, status: { ...status, ...extra } },
  })
  vm.createContext(harness.sandbox)
  vm.runInContext(SOURCE, harness.sandbox)
  const plugin = harness.definition.factory(harness.sandbox.require)
  let registration = null
  plugin.apply({
    slots: {
      inject(_owner, callback) { callback() },
      register(opts, component) { registration = { opts, component }; return () => {} },
    },
    effect(fn) { fn(); return () => {} },
    locale: {
      register(_namespace, dictionaries) {
        Object.assign(harness.dictionaries, dictionaries)
        return () => {}
      },
    },
  })
  harness.walk(registration.component({ sessionId: 's', t: harness.translate }))
  await harness.runEffects()
  harness.portals.length = 0
  harness.walk(registration.component({ sessionId: 's', t: harness.translate }))
  const nodes = harness.walk(harness.portals[0].node.children)
  return {
    text: nodes.filter(node => node.text).map(node => node.text).join(' '),
    nodes,
    harness,
  }
}

test('the bound console renders complete Chinese copy', async () => {
  const { text } = await render('zh')
  for (const expected of [
    '飞书机器人', '已连接', '标识', '已绑定群', '待处理', '已回复',
    '停止监听', '解除绑定', '授权档位', '中等及以下', '活动', '被过滤的原因',
    '没有 @ 这个机器人', '发在其他群',
  ]) {
    assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `zh is missing ${expected}`)
  }
  // A raw key in the output means a dictionary entry was missing.
  assert.doesNotMatch(text, /\b(?:filterReason|tier|pendingCount)\./, 'zh rendered a raw key')
})

test('the bound console renders complete English copy', async () => {
  const { text } = await render('en')
  for (const expected of [
    'Feishu bot', 'Connected', 'Identifiers', 'Group', 'Pending', 'Replied',
    'Stop', 'Unbind', 'Automation tier', 'Medium', 'Activity', 'Filtered because',
    'Bot not @-mentioned', 'Different group',
  ]) {
    assert.match(text, new RegExp(expected.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')), `en is missing ${expected}`)
  }
  assert.doesNotMatch(text, /\b(?:filterReason|tier|pendingCount)\./, 'en rendered a raw key')
})

test('interpolated values appear in both languages', async () => {
  for (const language of ['zh', 'en']) {
    const { text } = await render(language)
    // The pending count, the tier labels and the bot name are all interpolated.
    assert.match(text, /2/, `${language} must show the pending count`)
    assert.match(text, /A · /, `${language} must show a tier label`)
    assert.match(text, /bot-name/, `${language} must show the bound bot name`)
  }
  // The two languages must not produce identical copy.
  const zh = await render('zh')
  const en = await render('en')
  assert.notEqual(zh.text, en.text)
})

test('the unbound console is translated in both languages', async () => {
  const unbound = { ...BOUND, configured: false, binding: null, jobs: { total: 0, pending: 0, replied: 0 } }
  const zh = await render('zh', unbound)
  const en = await render('en', unbound)
  assert.match(zh.text, /接入机器人/)
  assert.match(zh.text, /为本会话创建飞书应用/)
  assert.match(en.text, /Connect a bot/)
  assert.match(en.text, /Create a Feishu app for this session/)
})

test('the pairing ticket is translated in both languages', async () => {
  const pairing = {
    ...BOUND,
    configured: false,
    binding: null,
    state: 'connecting',
    pairing: { pairCode: '482913', botName: 'bot-name', expiresAt: '2099-01-01T00:04:00.000Z' },
  }
  const zh = await render('zh', pairing)
  const en = await render('en', pairing)
  assert.match(zh.text, /配对码/)
  assert.match(zh.text, /482913/)
  assert.match(zh.text, /取消/)
  assert.match(en.text, /Pairing code/)
  assert.match(en.text, /482913/)
  assert.match(en.text, /Cancel/)
})

test('every language the plugin registers has the same key set', () => {
  const harness = createHarness({})
  vm.createContext(harness.sandbox)
  vm.runInContext(SOURCE, harness.sandbox)
  const plugin = harness.definition.factory(harness.sandbox.require)
  plugin.apply({
    slots: { inject(_o, cb) { cb() }, register() { return () => {} } },
    effect(fn) { fn(); return () => {} },
    locale: {
      register(_ns, dictionaries) {
        Object.assign(harness.dictionaries, dictionaries)
        return () => {}
      },
    },
  })
  const languages = Object.keys(harness.dictionaries)
  assert.deepEqual(languages.sort(), ['en', 'zh'], 'the plugin must ship zh and en')
  const [first, second] = languages
  assert.deepEqual(
    Object.keys(harness.dictionaries[first]).sort(),
    Object.keys(harness.dictionaries[second]).sort(),
    'zh and en must declare the same keys',
  )
})

test('no literal copy is left in the render code', () => {
  // Every user-visible string must come from the dictionary. The brand glyph
  // ('飞') is artwork, not copy, so it is the one allowed literal.
  const renderStart = SOURCE.indexOf('function FeishuDock')
  assert.ok(renderStart > 0)
  const render = SOURCE.slice(renderStart)
  const cjk = [...render.matchAll(/'([^']*[\u4e00-\u9fff][^']*)'/g)]
    .map(match => match[1])
    .filter(value => value !== '飞')
  assert.deepEqual(cjk, [], `untranslated CJK copy in the render code: ${cjk.join(', ')}`)
})
