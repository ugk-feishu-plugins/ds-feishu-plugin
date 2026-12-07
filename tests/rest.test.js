/**
 * REST client tests: token caching and refresh, reply idempotency, upload
 * limits, and identifier validation. A fake `fetch` records every request, so
 * nothing contacts Feishu.
 */
import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  createFeishuClient, FeishuError, MAX_FILE_BYTES, MAX_IMAGE_BYTES,
} from '../lib/feishu/rest.js'

const APP_ID = 'cli_testapp0000000000'
const APP_SECRET = 'app-secret-value'
const MESSAGE = 'om_message00000000000000000000000'
const CHAT = 'oc_chat0000000000000000000000000000'
const SENDER = 'ou_user000000000000000000000000000'

/**
 * A fake fetch that answers the token endpoint and dispatches the rest.
 * @param {object} [routes] - per-path handlers returning payloads.
 */
function fakeFetch(routes = {}) {
  const calls = []
  const fetchImpl = async (url, init) => {
    const path = new URL(url).pathname
    calls.push({ path, url, init })
    const handler = routes[path]
    const payload = handler === undefined
      ? { code: 0, data: {} }
      : handler({ path, init, calls })
    return {
      ok: true,
      status: 200,
      headers: new Map([['content-type', 'application/json']]),
      async json() { return payload },
    }
  }
  return { calls, fetchImpl }
}

/** Wrap a client with the token endpoint wired up. */
function client(fetchImpl) {
  return createFeishuClient({ appId: APP_ID, appSecret: APP_SECRET, fetchImpl })
}

test('the tenant token is cached and reused', async () => {
  const { calls, fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({
      code: 0, tenant_access_token: 'tok-1', expire: 7200,
    }),
    '/open-apis/bot/v3/info': () => ({ code: 0, bot: { open_id: 'ou_bot', app_name: 'bot' } }),
  })
  const feishu = client(fetchImpl)
  await feishu.botInfo()
  await feishu.botInfo()
  const tokenCalls = calls.filter(call => call.path.endsWith('/tenant_access_token/internal'))
  assert.equal(tokenCalls.length, 1, 'the token must be cached across calls')
  // The secret travels in the body, never in the URL.
  assert.doesNotMatch(calls[0].url, new RegExp(APP_SECRET))
  assert.equal(JSON.parse(tokenCalls[0].init.body).app_secret, APP_SECRET)
  // Authorized calls carry the token as a bearer header.
  const botCall = calls.find(call => call.path === '/open-apis/bot/v3/info')
  assert.equal(botCall.init.headers.authorization, 'Bearer tok-1')
})

test('an expired token is refreshed once and the call retried', async () => {
  let tokenCount = 0
  let replyCount = 0
  const { fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => {
      tokenCount += 1
      return { code: 0, tenant_access_token: `tok-${tokenCount}`, expire: 7200 }
    },
  })
  const wrapped = async (url, init) => {
    const path = new URL(url).pathname
    if (path.endsWith('/reply')) {
      replyCount += 1
      // The first attempt is rejected as an expired token.
      if (replyCount === 1) {
        return { ok: false, status: 401, headers: new Map(), async json() { return { code: 99991663 } } }
      }
      return {
        ok: true,
        status: 200,
        headers: new Map(),
        async json() { return { code: 0, data: { message_id: 'om_reply00000000000000000000000' } } },
      }
    }
    return fetchImpl(url, init)
  }
  const feishu = client(wrapped)
  const result = await feishu.replyText(MESSAGE, 'hello', 'uuid-1')
  assert.equal(result.messageId, 'om_reply00000000000000000000000')
  assert.equal(replyCount, 2, 'the reply is retried exactly once')
  assert.equal(tokenCount, 2, 'the token is refreshed exactly once')
})

test('a reply targets the thread and carries the deduplication id', async () => {
  const { calls, fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
    [`/open-apis/im/v1/messages/${MESSAGE}/reply`]: () => ({
      code: 0, data: { message_id: 'om_reply00000000000000000000000' },
    }),
  })
  const feishu = client(fetchImpl)
  await feishu.replyText(MESSAGE, 'hello', 'uuid-1')
  const reply = calls.find(call => call.path.endsWith('/reply'))
  const body = JSON.parse(reply.init.body)
  assert.equal(body.msg_type, 'text')
  assert.equal(body.uuid, 'uuid-1')
  // A thread reply keeps the exchange in the original topic.
  assert.equal(body.reply_in_thread, true)
  assert.deepEqual(JSON.parse(body.content), { text: 'hello' })
})

test('an image reply uses a post with a real at tag', async () => {
  const { calls, fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
    [`/open-apis/im/v1/messages/${MESSAGE}/reply`]: () => ({
      code: 0, data: { message_id: 'om_reply00000000000000000000000' },
    }),
  })
  const feishu = client(fetchImpl)
  await feishu.replyWithImages(MESSAGE, {
    sender: SENDER,
    text: 'see the screenshot',
    imageKeys: ['img_key000000000000000000000000'],
  }, 'uuid-2')
  const reply = calls.find(call => call.path.endsWith('/reply'))
  const body = JSON.parse(reply.init.body)
  assert.equal(body.msg_type, 'post')
  const content = JSON.parse(body.content)
  // The @ must be a structured tag, which is what produces a notification.
  assert.equal(content.zh_cn.content[0][0].tag, 'at')
  assert.equal(content.zh_cn.content[0][0].user_id, SENDER)
  assert.equal(content.zh_cn.content[1][0].tag, 'img')
})

test('invalid identifiers are refused before any request', async () => {
  const { calls, fetchImpl } = fakeFetch()
  const feishu = client(fetchImpl)
  await assert.rejects(() => feishu.replyText('om_../escape', 'x', 'uuid'), FeishuError)
  await assert.rejects(() => feishu.replyText(MESSAGE, 'x', ''), FeishuError)
  await assert.rejects(() => feishu.replyWithImages(MESSAGE, { sender: 'bad', imageKeys: ['img_a'] }, 'u'), FeishuError)
  await assert.rejects(() => feishu.replyWithImages(MESSAGE, {
    sender: SENDER,
    imageKeys: ['img_a', 'img_b', 'img_c'],
  }, 'u'), FeishuError)
  assert.equal(calls.length, 0, 'no request may be sent for invalid input')
})

test('an oversized file is refused before uploading', async () => {
  const { calls, fetchImpl } = fakeFetch()
  const feishu = client(fetchImpl)
  const bytes = Buffer.alloc(MAX_FILE_BYTES + 1)
  await assert.rejects(
    () => feishu.uploadFile({ bytes, fileName: 'big.zip' }),
    error => error instanceof FeishuError && /30 MiB/.test(error.message),
  )
  assert.equal(calls.length, 0, 'the upload must not start')
})

test('an oversized image is refused before uploading', async () => {
  const { calls, fetchImpl } = fakeFetch()
  const feishu = client(fetchImpl)
  await assert.rejects(
    () => feishu.uploadImage({ bytes: Buffer.alloc(MAX_IMAGE_BYTES + 1), mime: 'image/png' }),
    FeishuError,
  )
  assert.equal(calls.length, 0)
})

test('a business error surfaces its code without upstream text', async () => {
  const { fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
    '/open-apis/bot/v3/info': () => ({ code: 10003, msg: 'internal detail that must not surface' }),
  })
  const feishu = client(fetchImpl)
  await assert.rejects(() => feishu.botInfo(), (error) => {
    assert.equal(error.code, 10003)
    assert.doesNotMatch(error.message, /internal detail/)
    return true
  })
})

test('a network failure becomes a generic Feishu error', async () => {
  const fetchImpl = async () => { throw new Error('ECONNREFUSED https://secret-host?token=abc') }
  const feishu = client(fetchImpl)
  await assert.rejects(() => feishu.botInfo(), (error) => {
    assert.doesNotMatch(error.message, /secret-host/)
    return error instanceof FeishuError
  })
})

test('invalid credentials are rejected at construction', () => {
  assert.throws(() => createFeishuClient({ appId: 'nope', appSecret: 'x' }), FeishuError)
  assert.throws(() => createFeishuClient({ appId: APP_ID, appSecret: '' }), FeishuError)
})

test('a group text send validates the chat id', async () => {
  const { calls, fetchImpl } = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
  })
  const feishu = client(fetchImpl)
  await assert.rejects(() => feishu.sendGroupText('oc_../bad', 'x', 'u'), FeishuError)
  assert.equal(calls.length, 0)
  // A valid send reaches the create endpoint with the chat id as receive_id.
  const okFetch = fakeFetch({
    '/open-apis/auth/v3/tenant_access_token/internal': () => ({ code: 0, tenant_access_token: 'tok', expire: 7200 }),
    '/open-apis/im/v1/messages': () => ({ code: 0, data: { message_id: 'om_sent000000000000000000000000' } }),
  })
  await client(okFetch.fetchImpl).sendGroupText(CHAT, 'hello', 'uuid-3')
  const send = okFetch.calls.find(call => call.path === '/open-apis/im/v1/messages')
  const body = JSON.parse(send.init.body)
  assert.equal(body.receive_id, CHAT)
  assert.equal(body.uuid, 'uuid-3')
})
