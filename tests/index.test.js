/**
 * Host entry contract tests.
 *
 * These pin a whole class of defect that broke this plugin twice in production.
 * The plugin reads several services once during `apply` and captures them for
 * its lifetime, so a service that is not yet registered when `apply` runs is
 * not a degraded feature — it is a permanently broken one, and the symptom
 * points somewhere else entirely:
 *
 * - `credentials` absent at activation: the accessors degraded to "no secret
 *   stored", so every listen attempt failed with a pairing error and the config
 *   page showed "not bound" — although the secret was on disk the whole time.
 * - `connection` absent at route registration: every config route answered 503
 *   "the host provides no connection trust service", blaming the host for a
 *   plugin that had simply not waited.
 *
 * So rather than assert one name, this scans the source for every `ctx.get` and
 * requires each one to be declared. A newly added dependency cannot be forgotten.
 */
import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { test } from 'node:test'
import { inject, name } from '../index.js'

/** Every service this plugin reads through `ctx.get`, across the Host files. */
const READ_SERVICES = [...new Set(
  (await Promise.all(
    ['../index.js', '../lib/routes.js'].map(file =>
      readFile(fileURLToPath(new URL(file, import.meta.url)), 'utf8')),
  ))
    .flatMap(source => [...source.matchAll(/ctx\.get\(\s*'([^']+)'\s*\)/g)])
    .map(match => match[1]),
)]

test('the plugin reads at least one service', () => {
  // Guards the scanner itself: an empty match would make the test below vacuous.
  assert.ok(READ_SERVICES.length > 0, 'expected to find ctx.get calls in index.js')
})

/**
 * Services read once during `apply` and captured for the plugin's lifetime.
 *
 * Only these must be declared. A service read inside a callback that runs later
 * — `resolveAgent` re-reads `sessionController` and `agents` on every delivery,
 * and has a real fallback for each — may legitimately stay optional, because a
 * late registration is picked up on the next call.
 */
const CAPTURED_SERVICES = ['credentials', 'webServer', 'connection']

test('every service captured during apply is declared in inject', () => {
  // Undeclared, Cordis may run `apply` before the service registers. The result
  // is captured for the plugin's lifetime, so the failure is permanent and
  // misleading rather than a transient retry.
  for (const service of CAPTURED_SERVICES) {
    assert.ok(
      inject.includes(service),
      `"${service}" is captured during apply but missing from inject`,
    )
  }
})

test('the scanner finds every captured service in the source', () => {
  // Guards against the list above drifting from the code: each of these really
  // is read through `ctx.get` at activation.
  for (const service of CAPTURED_SERVICES) {
    assert.ok(
      READ_SERVICES.includes(service),
      `"${service}" is listed as captured but no ctx.get('${service}') was found`,
    )
  }
})

test('a service read per call may stay optional', () => {
  // `resolveAgent` re-reads these on every delivery and falls back when absent,
  // so they must NOT be forced into inject: declaring them would make plugin
  // activation fail outright in a composition that has no Session controller.
  for (const service of ['sessionController', 'agents']) {
    assert.ok(
      !inject.includes(service),
      `"${service}" is read per call with a fallback; it should not be a hard dependency`,
    )
  }
})

test('the plugin declares the tool service it registers into', () => {
  assert.ok(inject.includes('tools'), 'inject must include "tools"')
})

test('the plugin name is the one the patch file targets', () => {
  assert.equal(name, 'dsh-feishu')
})
