/**
 * Verify every `--dsw-*` token the client stylesheet uses is actually declared
 * by the installed theme, and that the stylesheet hardcodes no colors.
 *
 * This is the check that catches a mistyped token name, which would otherwise
 * silently degrade a surface in one of the two themes.
 */
import assert from 'node:assert/strict'
import { readdirSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

/** The installed theme's stylesheet directory. */
const THEME_DIR = join(
  process.env.DSH_CHECKOUT ?? 'C:/Users/29485/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh',
  'node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles',
)

/** Extract the STYLES template literal from the client module. */
function stylesheet() {
  const start = CLIENT.indexOf('const STYLES = `')
  assert.ok(start > 0, 'the client must declare a STYLES template')
  const from = start + 'const STYLES = `'.length
  const end = CLIENT.indexOf('`', from)
  assert.ok(end > from, 'the STYLES template must terminate')
  return CLIENT.slice(from, end)
}

/** Every token name the installed theme declares. */
function declaredTokens() {
  const tokens = new Set()
  for (const file of readdirSync(THEME_DIR).filter(name => name.endsWith('.css'))) {
    const css = readFileSync(join(THEME_DIR, file), 'utf8')
    for (const match of css.matchAll(/(--dsw-[a-z0-9-]+)\s*:/g)) tokens.add(match[1])
  }
  return tokens
}

test('every theme token used is declared by the installed theme', () => {
  const declared = declaredTokens()
  assert.ok(declared.size > 100, 'the theme token table must be readable')
  const used = [...new Set([...stylesheet().matchAll(/var\((--dsw-[a-z0-9-]+)\)/g)].map(m => m[1]))]
  assert.ok(used.length > 20, 'the stylesheet must use the theme')
  const missing = used.filter(token => !declared.has(token))
  assert.deepEqual(missing, [], `undeclared theme tokens: ${missing.join(', ')}`)
})

test('the stylesheet hardcodes no colors', () => {
  const styles = stylesheet()
  assert.doesNotMatch(styles, /#[0-9a-fA-F]{3,8}\b/, 'no hex colors')
  // `rgb(` / `hsl(` outside a token value would also bypass the theme.
  assert.doesNotMatch(styles, /\b(?:rgb|hsl)a?\(/, 'no raw color functions')
})

test('no token is used with a literal fallback', () => {
  // A fallback would mask a renamed token instead of failing loudly.
  assert.doesNotMatch(stylesheet(), /var\(--dsw-[a-z0-9-]+\s*,/)
})

test('the only locally rebound token is the elevation stroke color', () => {
  // The host's own surfaces rebind `--dsw-elevation-stroke-color` per element so
  // each one re-resolves the stroke against its own border token. That is the
  // single sanctioned exception; any other bare `--dsw-*` declaration would
  // shadow the theme inside the plugin.
  const styles = stylesheet()
  const declared = [...styles.matchAll(/^\s*(--dsw-[a-z0-9-]+)\s*:/gm)].map(match => match[1])
  assert.deepEqual([...new Set(declared)], ['--dsw-elevation-stroke-color'])
})
