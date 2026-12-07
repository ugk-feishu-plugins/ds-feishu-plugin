/**
 * Browser-half tests: the panel portals out of the composer, labels bind to
 * inputs, the pairing code survives a reopen with a live countdown, failures are
 * announced, and every theme token exists in the running theme.
 *
 * The client module is executed in a sandbox with a small React stand-in
 * (`tests/client-harness.js`), so no DOM or browser is needed.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import vm from 'node:vm'
import { createHarness } from './client-harness.js'

const SOURCE = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/**
 * Load the client module and return its registered plugin.
 * @param {object} options - harness options.
 */
function load(options) {
  const harness = createHarness(options)
  vm.createContext(harness.sandbox)
  vm.runInContext(SOURCE, harness.sandbox)
  const definition = harness.definition
  assert.ok(definition !== undefined, 'the module must register a factory')
  const plugin = definition.factory(harness.sandbox.require)
  let registration = null
  plugin.apply({
    slots: {
      inject(_owner, callback) { callback() },
      register(opts, component) { registration = { opts, component }; return () => {} },
    },
    effect(fn) { fn(); return () => {} },
    locale: {
      // The host takes one flat dictionary per language; capture them so the
      // fake `t` seat resolves real copy.
      register(namespace, dictionaries) {
        if (typeof dictionaries === 'object') Object.assign(harness.dictionaries, dictionaries)
        return () => {}
      },
    },
  })
  return { harness, plugin, registration, definition }
}

test('the module registers under its own package name', () => {
  const { definition } = load({})
  assert.equal(definition.id, '@local/dsh-feishu')
})

test('the panel registers into the composer dock with a distinct id', () => {
  const { registration } = load({})
  assert.equal(registration.opts.name, 'conversation.input.dock')
  // A distinct id keeps the shipped todo/goal/queue entries intact.
  assert.equal(registration.opts.id, 'dsh-feishu')
})

test('a missing session explains itself instead of showing dead controls', () => {
  const { registration, harness } = load({})
  const nodes = harness.walk(registration.component({ t: harness.translate }))
  const text = nodes.filter(node => node.text).map(node => node.text).join(' ')
  assert.match(text, /请先打开一个会话/)
  // No trigger and no portal without a session.
  assert.equal(nodes.some(node => node.type === 'button'), false)
  assert.equal(harness.portals.length, 0)
})

test('the closed state renders a labelled trigger and no portal', () => {
  const { registration, harness } = load({ openPanel: false })
  const nodes = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const trigger = nodes.find(node => node.type === 'button')
  assert.ok(trigger !== undefined, 'the trigger must exist')
  // The accessible name carries both the feature and the live state.
  assert.match(trigger.props['aria-label'], /飞书机器人/)
  assert.match(trigger.props['aria-label'], /已停止/)
  assert.equal(trigger.props['aria-expanded'], false)
  // A closed panel must not portal anything.
  assert.equal(harness.portals.length, 0)
})

test('the open panel portals to document.body, out of the composer', () => {
  const { registration, harness } = load({ openPanel: true })
  const tree = registration.component({ sessionId: 'sess-1', t: harness.translate })
  harness.walk(tree)
  assert.equal(harness.portals.length, 1, 'the panel must portal exactly once')
  // The composer seat is a containing block for fixed children, so the panel
  // must escape to the body.
  assert.equal(harness.portals[0].target, harness.sandbox.document.body)
  const panel = harness.portals[0].node
  assert.equal(panel.props.className, 'dshFeishu_panel')
  assert.equal(panel.props.role, 'dialog')
  assert.equal(panel.props['aria-modal'], false)
  assert.match(panel.props['aria-label'], /飞书机器人/)
})

test('every label is bound to an input and the close button takes focus', () => {
  const { registration, harness } = load({ openPanel: true })
  // Walking the tree invokes the panel, which is what creates the portal.
  harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  assert.equal(harness.portals.length, 1, 'the panel must portal')
  // The portal node is the panel element; walk its children for host elements.
  const nodes = harness.walk(harness.portals[0].node.children)
  const labels = nodes.filter(node => node.type === 'label').map(node => node.props.htmlFor)
  const inputs = nodes.filter(node => node.type === 'input' && node.props.id).map(node => node.props.id)
  assert.ok(labels.length >= 2, 'the credential form must be labelled')
  for (const target of labels) {
    assert.ok(inputs.includes(target), `label "${target}" must point at a real input`)
  }
  const close = nodes.find(node => node.props?.className === 'dshFeishu_close')
  assert.ok(close !== undefined, 'the panel must have a close button')
  // Focus enters the panel so a keyboard user is not left outside it.
  assert.equal(close.props.autoFocus, true)
  assert.match(close.props['aria-label'], /关闭/)
})

test('the secret input is masked and never prefilled', () => {
  const { registration, harness } = load({ openPanel: true })
  const nodes = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const secret = nodes.find(node => node.type === 'input' && node.props.type === 'password')
  assert.ok(secret !== undefined, 'the secret field must be a password input')
  assert.equal(secret.props.value, '')
  assert.equal(secret.props.autoComplete, 'off')
})

test('an in-progress pairing is restored with a live countdown', async () => {
  const expiresAt = new Date(Date.now() + 4 * 60 * 1000).toISOString()
  const { registration, harness } = load({
    openPanel: true,
    fetchPayload: {
      ok: true,
      status: {
        sessionId: 'sess-1',
        configured: false,
        enabled: true,
        state: 'connecting',
        // The Host returns the code so a reopened panel can show it again.
        pairing: { pairCode: '482913', botName: '测试机器人', expiresAt },
        binding: null,
        counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
        filterReasons: {},
        jobs: { total: 0, pending: 0, replied: 0 },
        failed: [],
        lastError: null,
      },
    },
  })

  // First render shows no code, because the status read has not resolved yet.
  const before = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  assert.doesNotMatch(before.filter(node => node.text).map(node => node.text).join(' '), /482913/)

  // Run the panel's effects (the status read), then render again.
  await harness.runEffects()
  const after = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const text = after.filter(node => node.text).map(node => node.text).join(' ')
  assert.match(text, /482913/, 'the pairing code must reappear after a reopen')
  // The countdown must show a plausible remaining time, not a stale zero.
  assert.match(text, /剩余 0[0-4]:\d{2}/, 'the countdown must render with the remaining time')
  // The draining meter is present and announced.
  const meter = after.find(node => node.props?.role === 'progressbar')
  assert.ok(meter !== undefined, 'the pairing ticket must show a draining meter')
  assert.ok(Number(meter.props['aria-valuenow']) > 50, 'most of the window should remain')
})

test('a far-future expiry is clamped to the code lifetime', async () => {
  // A clock skew or a stale response must not render an absurd countdown such
  // as "37905497:31"; the meter and the label are both bounded by the code's
  // own five-minute window.
  const { registration, harness } = load({
    openPanel: true,
    fetchPayload: {
      ok: true,
      status: {
        sessionId: 'sess-1',
        configured: false,
        enabled: true,
        state: 'connecting',
        pairing: { pairCode: '482913', botName: '测试机器人', expiresAt: '2099-01-01T00:04:00.000Z' },
        binding: null,
        counts: { received: 0, accepted: 0, filtered: 0, errors: 0 },
        filterReasons: {},
        jobs: { total: 0, pending: 0, replied: 0 },
        failed: [],
        lastError: null,
      },
    },
  })
  harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  await harness.runEffects()
  const nodes = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const text = nodes.filter(node => node.text).map(node => node.text).join(' ')
  // The remaining time is capped at 05:00, never a huge number of minutes.
  assert.match(text, /剩余 0[0-5]:\d{2}/, 'the countdown must stay inside the five-minute window')
  const meter = nodes.find(node => node.props?.role === 'progressbar')
  assert.equal(Number(meter.props['aria-valuenow']), 100, 'a clamped window reads as full')
})

test('the closed entry reflects the real binding, not the initial state', async () => {
  // The entry is what a user sees before opening anything, so it must read the
  // Host once on mount. Without that read it keeps showing the unbound caption
  // even for a bound session.
  const { registration, harness } = load({
    openPanel: false,
    fetchPayload: {
      ok: true,
      status: {
        sessionId: 'sess-1',
        configured: true,
        enabled: true,
        state: 'connected',
        pairing: null,
        binding: {
          appId: 'cli_abc',
          botOpenId: 'ou_probe',
          botName: '构建机器人',
          chatId: 'oc_group',
          allowBotMentions: false,
          automationTier: 'B',
          createdAt: '2026-12-01T00:00:00.000Z',
        },
        counts: { received: 3, accepted: 2, filtered: 1, errors: 0 },
        filterReasons: {},
        jobs: { total: 3, pending: 2, replied: 1 },
        failed: [],
        lastError: null,
      },
    },
  })
  harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  await harness.runEffects()
  const nodes = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const text = nodes.filter(node => node.text).map(node => node.text).join(' ')
  // The entry names the bound bot rather than the generic description.
  assert.match(text, /构建机器人/, 'the closed entry must show the bound bot')
  // A pending count is surfaced on the entry itself, announced by label.
  const badge = nodes.find(node => node.props?.className === 'dshFeishu_badge')
  assert.ok(badge !== undefined, 'the entry must show a pending badge')
  assert.match(badge.props['aria-label'], /2 待处理/, 'the badge must announce its count')
})

test('a failed action is announced with role=alert', () => {
  const { registration, harness } = load({ openPanel: true })
  // The panel renders the error line only when state holds one; assert the
  // markup contract by checking the source for the alert role on that line.
  assert.match(SOURCE, /role: 'alert'/, 'errors must be announced to assistive tech')
  assert.match(SOURCE, /role: 'status'/, 'state changes must be announced')
  // And the panel itself must not be announced as a modal dialog.
  const nodes = harness.walk(registration.component({ sessionId: 'sess-1', t: harness.translate }))
  const panel = harness.portals[0]?.node ?? nodes.find(node => node.props.className === 'dshFeishu_panel')
  assert.notEqual(panel?.props?.['aria-modal'], true)
})

test('the stylesheet uses only theme tokens and no literal colors', () => {
  // Artwork may use its own colors; the stylesheet may not.
  assert.doesNotMatch(SOURCE, /#[0-9a-fA-F]{3,8}\b/, 'the stylesheet must not hardcode colors')
  // Read only the stylesheet, so a token named in a comment is not counted.
  const styleStart = SOURCE.indexOf('const STYLES = `')
  const styleEnd = SOURCE.indexOf('`', styleStart + 'const STYLES = `'.length)
  assert.ok(styleStart > 0 && styleEnd > styleStart)
  const styles = SOURCE.slice(styleStart, styleEnd)
  const tokens = [...styles.matchAll(/var\(--dsw-([a-z0-9-]+)\)/g)].map(match => match[1])
  assert.ok(tokens.length > 0)
  // Exact declaration is checked against the installed theme by
  // `tests/theme-tokens.test.js`; here the point is that every color, radius,
  // shadow, and type ramp is themed rather than hardcoded. `specific-*` and
  // `menu-*` are the host's own surface and backdrop tokens.
  for (const token of tokens) {
    assert.match(
      token,
      /^(?:alias|static|specific|menu)-|^radius-|^elevation-|^font-|^focus-|^composer-/,
      `unexpected token: ${token}`,
    )
  }
  // Every token must be used with a `var(...)`, never a bare fallback literal.
  assert.doesNotMatch(styles, /var\(--dsw-[a-z0-9-]+\s*,/)
})

test('the client requires no Harness Client package as a module', () => {
  const required = [...SOURCE.matchAll(/require\(\s*'([^']+)'\s*\)/g)].map(match => match[1])
  for (const name of required) {
    assert.ok(name === 'react' || name === 'react-dom', `unexpected module import: ${name}`)
  }
})

test('both dictionaries carry the same keys, and every read key exists', () => {
  const { harness } = load({})
  const { zh, en } = harness.dictionaries
  assert.ok(zh !== undefined && en !== undefined, 'the plugin must register zh and en')

  // Key parity: a key present in one language and missing in the other would
  // silently fall back to the key name for those users.
  const zhKeys = Object.keys(zh).sort()
  const enKeys = Object.keys(en).sort()
  assert.deepEqual(zhKeys, enKeys, 'zh and en must declare the same key set')
  assert.ok(zhKeys.length > 40, 'the namespace must cover the console')

  // Every key the component passes to t() must exist.
  const reads = [...new Set([...SOURCE.matchAll(/\bt\('([a-zA-Z][a-zA-Z0-9.]*)'/g)].map(m => m[1]))]
  assert.ok(reads.length > 30, 'the component must read through t()')
  const missing = reads.filter(key => !(key in zh))
  assert.deepEqual(missing, [], `keys read but not declared: ${missing.join(', ')}`)

  // Interpolated keys must keep their placeholders in both languages.
  for (const key of ['pendingCount', 'pairCountdown', 'botLabel', 'tierOption']) {
    for (const [language, table] of [['zh', zh], ['en', en]]) {
      assert.match(table[key], /\{\w+\}/, `${language}.${key} must keep a placeholder`)
    }
  }
})

test('every computed tier key exists in both dictionaries', () => {
  const { harness } = load({})
  const { zh, en } = harness.dictionaries
  // The panel renders `t(\`tier.${tier}\`)` for A/B/S.
  for (const tier of ['A', 'B', 'S']) {
    for (const [language, table] of [['zh', zh], ['en', en]]) {
      assert.ok(`tier.${tier}` in table, `${language} is missing tier.${tier}`)
    }
  }
  // Filter reasons are looked up the same way.
  for (const reason of ['no_bot_mention', 'other_chat', 'pairing_mismatch']) {
    assert.ok(`filterReason.${reason}` in zh, `zh is missing filterReason.${reason}`)
    assert.ok(`filterReason.${reason}` in en, `en is missing filterReason.${reason}`)
  }
})

test('the same key renders different copy in the two languages', () => {
  // Proves the dictionaries are actually distinct rather than one copied twice,
  // and that the fake seat resolves through the active language.
  const zh = load({ language: 'zh' })
  const en = load({ language: 'en' })
  assert.equal(zh.harness.translate('title'), '飞书机器人')
  assert.equal(en.harness.translate('title'), 'Feishu bot')
  assert.notEqual(zh.harness.translate('verify'), en.harness.translate('verify'))
  // An unknown key falls back to the key itself, as the host does.
  assert.equal(zh.harness.translate('no.such.key'), 'no.such.key')
  // Placeholders expand from the call's params in both languages.
  assert.equal(zh.harness.translate('pendingCount', { count: 3 }), '3 待处理')
  assert.equal(en.harness.translate('pendingCount', { count: 3 }), '3 pending')
})
