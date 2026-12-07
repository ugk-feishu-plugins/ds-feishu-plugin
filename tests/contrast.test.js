/**
 * Contrast pairing: a surface painted with `brand-primary` must use a text
 * color that inverts with the theme.
 *
 * This is the check that catches invisible text. In the dark theme
 * `--dsw-alias-brand-primary` resolves to a near-white neutral while
 * `--dsw-alias-label-on-color` stays pure white in *both* themes, so that
 * pairing renders white-on-white. The host's own primary button pairs the fill
 * with `--dsw-alias-label-primary-foreground`, which flips to near-black in the
 * dark theme.
 *
 * The test resolves the installed theme's actual values rather than hardcoding
 * hex colors, so a future theme change is reported instead of assumed.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { test } from 'node:test'

const CLIENT = readFileSync(new URL('../client.js', import.meta.url), 'utf8')

const THEME_DIR = join(
  process.env.DSH_CHECKOUT ?? 'C:/Users/29485/AppData/Roaming/npm/node_modules/@deepseek-ai/dsh',
  'node_modules/@deepseek-ai/dsh-client-ui-theme/src/styles',
)

/** The stylesheet body of the client module. */
function stylesheet() {
  const start = CLIENT.indexOf('const STYLES = `')
  assert.ok(start > 0)
  const from = start + 'const STYLES = `'.length
  return CLIENT.slice(from, CLIENT.indexOf('`', from))
}

/**
 * Classify every token declaration in the platform stylesheet by the theme
 * block it belongs to.
 *
 * The file interleaves several `body` and `body[data-ds-dark-theme]` blocks, so
 * a declaration is attributed to whichever block header most recently precedes
 * it. The last occurrence wins for each token, which is what the cascade does.
 *
 * @returns {{light: Map<string,string>, dark: Map<string,string>}} per-theme declarations.
 */
function themes() {
  const css = readFileSync(join(THEME_DIR, 'design-platform.css'), 'utf8')
  const headers = [...css.matchAll(/(?:body\[data-ds-dark-theme\]|body)\s*\{/g)]
    .map(match => ({ index: match.index, dark: match[0].startsWith('body[') }))
  assert.ok(headers.some(header => header.dark), 'the dark theme block must exist')
  assert.ok(headers.some(header => !header.dark), 'the light theme block must exist')

  const light = new Map()
  const dark = new Map()
  for (const match of css.matchAll(/(--dsw-[a-z0-9-]+)\s*:\s*([^;]+);/g)) {
    const preceding = headers.filter(header => header.index < match.index).at(-1)
    if (preceding === undefined) continue
    const target = preceding.dark ? dark : light
    target.set(match[1], match[2].trim())
  }
  return { light, dark }
}

/** Resolve one token through the `var()` chain using a declaration map. */
function resolve(map, token, depth = 0) {
  if (depth > 8) return null
  const raw = map.get(token)
  if (raw === undefined) return null
  const reference = /^var\((--dsw-[a-z0-9-]+)\)$/.exec(raw)
  return reference === null ? raw : resolve(map, reference[1], depth + 1)
}

test('a brand-primary surface that carries text uses an inverting foreground', () => {
  const { light, dark } = themes()
  const styles = stylesheet()

  // Only rules that also set a text color are judged: a pure decorative bar
  // (the countdown meter fill) has no label to lose.
  const rules = [...styles.matchAll(/\.[^{}]+\{[^}]*background:\s*var\(--dsw-alias-brand-primary\)[^}]*\}/g)]
    .map(match => match[0])
    .filter(rule => /\bcolor:\s*var\(--dsw-alias-/.test(rule))
  assert.ok(rules.length > 0, 'the console must paint at least one text-bearing brand surface')

  for (const rule of rules) {
    const selector = rule.slice(0, rule.indexOf('{')).trim()
    const foreground = /color:\s*var\((--dsw-alias-[a-z0-9-]+)\)/.exec(rule)
    assert.ok(foreground !== null, `${selector} must declare an explicit foreground`)

    for (const [name, map] of [['light', light], ['dark', dark]]) {
      const fill = resolve(map, '--dsw-alias-brand-primary')
      const text = resolve(map, foreground[1])
      assert.ok(fill !== null && text !== null, `${name}: tokens must resolve`)
      assert.notEqual(
        fill, text,
        `${selector} in the ${name} theme paints ${foreground[1]} on brand-primary: `
        + `fill ${fill} and text ${text} are identical, so the text is invisible`,
      )
    }
  }
})

test('the dark theme really does invert brand-primary', () => {
  // Guard the premise of the test above: if the theme stops inverting, the
  // pairing rule should be revisited rather than silently kept.
  const { light, dark } = themes()
  const lightFill = resolve(light, '--dsw-alias-brand-primary')
  const darkFill = resolve(dark, '--dsw-alias-brand-primary')
  assert.notEqual(lightFill, darkFill, 'brand-primary must differ between themes')
})

test('label-on-color is not used on a brand-primary surface', () => {
  // Named explicitly because it is the token that caused invisible text: it is
  // white in both themes, so it is only safe on a genuinely dark fill.
  const styles = stylesheet()
  const brandRules = [...styles.matchAll(/\.[^{}]+\{[^}]*background:\s*var\(--dsw-alias-brand-primary\)[^}]*\}/g)]
    .map(match => match[0])
  for (const rule of brandRules) {
    assert.doesNotMatch(
      rule, /color:\s*var\(--dsw-alias-label-on-color\)/,
      'label-on-color is white in both themes and disappears on a brand surface',
    )
  }
})
