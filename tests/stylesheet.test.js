/**
 * Stylesheet hygiene: every class the CSS declares must be used by the render
 * code, and every class the render code names must be declared.
 *
 * A dead rule is harmless but rots; a missing rule is an unstyled control, which
 * is a real visual defect this check catches.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')
const STYLE_MARK = 'const STYLES = `'

/** Split the module into its stylesheet text and the code that renders it. */
function split() {
  const start = CLIENT.indexOf(STYLE_MARK)
  assert.ok(start > 0, 'the client must declare a STYLES template')
  const from = start + STYLE_MARK.length
  const end = CLIENT.indexOf('`', from)
  return { styles: CLIENT.slice(from, end), body: CLIENT.slice(end + 1) }
}

test('every declared class is used by the render code', () => {
  const { styles, body } = split()
  const declared = [...new Set([...styles.matchAll(/\.(dshFeishu_[A-Za-z0-9]+)/g)].map(m => m[1]))]
  assert.ok(declared.length > 20, 'the stylesheet must declare the console surface')
  const unused = declared.filter(name => !body.includes(name))
  assert.deepEqual(unused, [], `declared but never used: ${unused.join(', ')}`)
})

test('every class the render code names is declared', () => {
  const { styles, body } = split()
  const declared = new Set([...styles.matchAll(/\.(dshFeishu_[A-Za-z0-9]+)/g)].map(m => m[1]))
  // Only className values count: `dshFeishu_appId` and `dshFeishu_appSecret` are
  // element ids bound by htmlFor, not classes.
  const used = [...new Set([...body.matchAll(/className:\s*'([^']+)'/g)].flatMap(m => m[1].split(/\s+/)))]
    .filter(name => name.startsWith('dshFeishu_'))
  assert.ok(used.length > 20, 'the render code must style the console')
  const undeclared = used.filter(name => !declared.has(name))
  assert.deepEqual(undeclared, [], `used but never declared: ${undeclared.join(', ')}`)
})

test('every CSS animation is defined and reduced-motion is honored', () => {
  const { styles } = split()
  // `animation: none` is a keyword, not an animation name.
  const used = [...new Set([...styles.matchAll(/animation:\s*([A-Za-z][A-Za-z0-9]*)/g)]
    .map(m => m[1])
    .filter(name => name !== 'none'))]
  assert.ok(used.length > 0, 'the console must define its motion')
  for (const name of used) {
    assert.match(styles, new RegExp(`@keyframes\\s+${name}\\b`), `missing @keyframes ${name}`)
  }
  // Motion must be suppressible for users who ask for less of it.
  assert.match(styles, /@media\s*\(prefers-reduced-motion:\s*reduce\)/)
})

test('the console defines the states it switches on', () => {
  const { styles } = split()
  // The signal lamp and meter are state-driven; each state must be styled.
  for (const state of ['connected', 'connecting', 'error']) {
    assert.match(styles, new RegExp(`\\.dshFeishu_lamp\\[data-state="${state}"\\]`), `missing lamp state ${state}`)
  }
  for (const tone of ['ok', 'warn', 'muted']) {
    assert.match(styles, new RegExp(`\\.dshFeishu_barFill\\[data-tone="${tone}"\\]`), `missing bar tone ${tone}`)
  }
  // The meter's urgent and expired treatments must both exist.
  assert.match(styles, /\.dshFeishu_meterFill\[data-urgent="true"\]/)
  assert.match(styles, /\.dshFeishu_meterFill\[data-expired="true"\]/)
})
