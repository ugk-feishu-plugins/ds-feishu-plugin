/**
 * Cross-validation of the hand-written pbbp2 codec against frames produced by
 * the official `lark-oapi` Python SDK (see `fixtures/encode_with_sdk.py`).
 *
 * The fixture is the SDK's own output, so matching it proves this plugin speaks
 * the same wire format the reference implementation is pinned to.
 */
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'
import {
  controlHeaders, decodeFrame, encodeFrame, FRAME_METHOD_CONTROL, FRAME_METHOD_DATA,
} from '../lib/feishu/protobuf.js'

const fixtures = JSON.parse(readFileSync(new URL('./fixtures/pbbp2-frames.json', import.meta.url), 'utf8'))
const toBytes = base64 => Uint8Array.from(Buffer.from(base64, 'base64'))
const toBase64 = bytes => Buffer.from(bytes).toString('base64')

test('decodes every frame the official SDK encoded', () => {
  for (const { name, base64, expect } of fixtures) {
    const frame = decodeFrame(toBytes(base64))
    assert.equal(frame.seqId, expect.seqId, `${name}: seqId`)
    assert.equal(frame.logId, expect.logId, `${name}: logId`)
    assert.equal(frame.service, expect.service, `${name}: service`)
    assert.equal(frame.method, expect.method, `${name}: method`)
    assert.deepEqual(Object.fromEntries(frame.headers), expect.headers, `${name}: headers`)
    assert.equal(toBase64(frame.payload), expect.payload, `${name}: payload`)
  }
})

test('re-encodes the SDK frames byte-for-byte', () => {
  for (const { name, base64, expect } of fixtures) {
    const decoded = decodeFrame(toBytes(base64))
    const reencoded = encodeFrame({
      method: decoded.method,
      service: decoded.service,
      seqId: decoded.seqId,
      logId: decoded.logId,
      headers: [...decoded.headers],
      payload: decoded.payload,
    })
    // Field order in the SDK is schema order, which this codec also emits.
    assert.equal(toBase64(reencoded), base64, `${name}: re-encoded bytes`)
    assert.equal(decoded.logId, expect.logId, `${name}: logId survives`)
  }
})

test('builds a control ping frame the SDK can read', () => {
  const encoded = encodeFrame({
    method: FRAME_METHOD_CONTROL, service: 12345, headers: controlHeaders('ping'),
  })
  const decoded = decodeFrame(encoded)
  assert.equal(decoded.method, FRAME_METHOD_CONTROL)
  assert.equal(decoded.service, 12345)
  assert.deepEqual(Object.fromEntries(decoded.headers), { type: 'ping' })
  assert.equal(decoded.payload.length, 0)
})

test('skips unknown fields instead of failing', () => {
  const known = encodeFrame({
    method: FRAME_METHOD_DATA, service: 7, headers: [['type', 'event']], payload: new TextEncoder().encode('hi'),
  })
  // Append an unknown field 42, wire type 2 (length-delimited) and one varint field 43.
  const extra = Uint8Array.from([0xd2, 0x02, 0x03, 0x61, 0x62, 0x63, 0xd8, 0x02, 0x05])
  const combined = new Uint8Array(known.length + extra.length)
  combined.set(known)
  combined.set(extra, known.length)
  const decoded = decodeFrame(combined)
  assert.equal(decoded.method, FRAME_METHOD_DATA)
  assert.equal(decoded.service, 7)
  assert.equal(new TextDecoder().decode(decoded.payload), 'hi')
})

test('rejects truncated input rather than returning garbage', () => {
  assert.throws(() => decodeFrame(Uint8Array.from([0x0a, 0x7f, 0x01])), RangeError)
  assert.throws(() => decodeFrame(Uint8Array.from([0xff])), RangeError)
})
