/**
 * Host entry contract tests.
 *
 * These pin the one thing that broke in production: the plugin declared only
 * `tools` in `inject`, so activation could race the credential service's own
 * registration. `ctx.get('credentials')` then returned `undefined`, the
 * accessors degraded to "no secret stored", and every listen attempt failed
 * with a pairing error although the secret was on disk the whole time.
 *
 * The symptom is misleading — the config page says "not bound" and invites a
 * re-pair that would overwrite a perfectly intact binding — so the dependency
 * is asserted directly rather than through behaviour.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { inject, name } from '../index.js'

test('the plugin declares its credential dependency', () => {
  // Without this, activation may run before the credential service exists and
  // silently lose every stored App Secret.
  assert.ok(
    inject.includes('credentials'),
    'inject must include "credentials" so Cordis activates the credential service first',
  )
})

test('the plugin declares the tool service it registers into', () => {
  assert.ok(inject.includes('tools'), 'inject must include "tools"')
})

test('the plugin name is the one the patch file targets', () => {
  assert.equal(name, 'dsh-feishu')
})
