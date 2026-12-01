import assert from 'node:assert/strict'
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { DatabaseSync } from 'node:sqlite'
import { createServer } from 'node:http'
import { DEFAULT_POLICY, normalizePolicy, sanitizeRecord } from './policy.js'
import { bodyPreview } from './privacy.js'
import { extractToolRequests } from './tools.js'
import { installCapture } from './capture.js'
import { openRequestStore } from './store.js'
import { openAsyncRequestStore } from './async-store.js'
import { Config, apply } from './index.js'

const enabled = { ...DEFAULT_POLICY, cacheBodies: true, cacheToolBodies: true }
const sample = {
  time: 1000, sessionId: 'a', provider: '', model: '', turn: 1, step: 1, attempt: null,
  method: 'POST', origin: 'example.invalid', path: '/v1', status: 200, outcome: 'success',
  durationMs: 10, firstByteMs: 3,
}
function temporaryDirectory(t) {
  const path = mkdtempSync(join(tmpdir(), 'dsh-monitor-regression-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('malformed response URLs are tolerated and top-level URLs are sanitized', () => {
  const row = sanitizeRecord({ ...sample,
    url: 'https://user:password@example.invalid/v1?token=secret', details: { responseUrl: 'not a URL' },
  }, enabled)
  assert.doesNotMatch(row.url, /password|secret/)
  assert.equal(row.details.responseUrl, undefined)
})

test('every truncation boundary in nested JSON produces a sanitized preview or omission', () => {
  const text = JSON.stringify({ model: 'visible-model', nested: { password: 'private-value',
    api_key: { value: 'private-object' }, 'to\u006ben': ['private-array'], text: 'a\\b"c' }, finish_reason: 'stop' })
  for (let end = 1; end < text.length; end++) {
    const body = bodyPreview(text.slice(0, end), 'application/json', true)
    assert.doesNotMatch(body.text ?? '', /private-value|private-object|private-array/)
    if (!body.omitted) assert.doesNotThrow(() => JSON.parse(body.text))
  }
  const partial = bodyPreview('{"model":"visible-model","password":"private', 'application/json', true)
  assert.equal(JSON.parse(partial.text).model, 'visible-model')
  assert.equal(JSON.parse(partial.text).password, '[REDACTED]')
  assert.equal(bodyPreview('{bad JSON', 'application/json').omitted, true)
})

test('large JSON request and response keep visible prefixes without retaining partial credentials', async t => {
  const text = JSON.stringify({ model: 'visible-model', password: 'private-value', data: 'x'.repeat(300 * 1024) })
  const row = await captured(t, text, { cacheBodies: true, bodyLimit: 1024 }, 'application/json', {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: text,
  })
  for (const body of [row.details.requestBody, row.details.responseBody]) {
    assert.equal(body.omitted, false)
    assert.equal(body.truncated, true)
    assert.match(body.text, /visible-model/)
    assert.doesNotMatch(body.text, /private-value/)
    assert.ok(Buffer.byteLength(body.text) <= 1024)
  }
})

test('non-SSE preview stops pulling at its budget and leaves unmeasured RT empty', async () => {
  const original = globalThis.fetch
  let pulls = 0
  let response
  const finished = Promise.withResolvers()
  globalThis.fetch = async () => new Response(new ReadableStream({
    pull(controller) {
      pulls++
      controller.enqueue(new Uint8Array(4096))
      if (pulls === 1000) controller.close()
    },
  }), { headers: { 'content-type': 'text/plain' } })
  const capture = installCapture(finished.resolve, finished.reject, { cacheBodies: true, bodyLimit: 1024 })
  const iterator = capture.run(sample, async function* () { yield await fetch('https://example.invalid/v1') })[Symbol.asyncIterator]()
  try {
    response = (await iterator.next()).value
    const row = await finished.promise
    await new Promise(resolve => setImmediate(resolve))
    assert.ok(pulls < 20, `Observer pulled ${pulls} chunks while the adapter was idle`)
    assert.equal(row.durationMs, null)
    assert.equal(row.outcome, 'unknown')
    assert.equal(row.details.transportError, null)
    assert.equal(row.details.responseBody.truncated, true)
  } finally {
    void response?.body.cancel().catch(() => {})
    await iterator.return()
    capture.dispose()
    globalThis.fetch = original
  }
})

test('capped non-SSE preview retains actual Undici transport duration', async () => {
  const text = 'x'.repeat(32 * 1024)
  const server = createServer((_, response) => {
    response.setHeader('content-type', 'text/plain')
    response.end(text)
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  const finished = Promise.withResolvers()
  const capture = installCapture(finished.resolve, finished.reject, { cacheBodies: true, bodyLimit: 1024 })
  try {
    const output = await Array.fromAsync(capture.run(sample, async function* () {
      const response = await fetch(`http://127.0.0.1:${server.address().port}/large`)
      yield await response.text()
    }))
    const row = await finished.promise
    assert.equal(output[0], text)
    assert.equal(row.outcome, 'success')
    assert.ok(row.durationMs >= 0)
    assert.equal(row.details.responseBody.text.length, 1024)
    assert.equal(row.details.responseBody.truncated, true)
  } finally {
    capture.dispose()
    server.closeAllConnections()
    await new Promise(resolve => server.close(resolve))
  }
})

test('legacy shell commands are removed once while other cached bodies survive upgrade', t => {
  const directory = temporaryDirectory(t)
  const initial = openRequestStore(directory)
  initial.record({ ...sample, details: { shellCommand: 'curl -u user:legacy-secret', requestBody: { text: 'keep-body' } } })
  initial.close()
  const db = new DatabaseSync(join(directory, 'requests.sqlite'))
  db.prepare('DELETE FROM monitor_migrations WHERE name = ?').run('remove-legacy-shell-command-v1')
  db.close()
  const upgraded = openRequestStore(directory)
  assert.equal(upgraded.detail(1).shellCommand, undefined)
  assert.equal(upgraded.detail(1).requestBody.text, 'keep-body')
  upgraded.record({ ...sample, details: { shellCommand: 'sanitized command' } })
  upgraded.close()
  const reopened = openRequestStore(directory)
  try { assert.equal(reopened.detail(2).shellCommand, 'sanitized command') } finally { reopened.close() }
})

test('Host installs hooks before worker readiness and drains startup records', async t => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = temporaryDirectory(t)
  const handlers = new Map()
  const disposers = []
  let service
  try {
    const initializing = apply({
      on: (name, handler) => handlers.set(name, handler), effect: factory => disposers.push(factory()),
      provide: (_, value) => { service = value }, typert: { register: () => () => {} },
      logger: { warn: message => assert.fail(message) },
    }, { ...enabled, retentionDays: 0 })
    assert.equal(typeof handlers.get('llm/stream'), 'function')
    const emit = handlers.get('session/event')
    emit({ id: 'startup' }, { type: 'tool/call', time: Date.now(), data: {
      callId: 'early', name: 'web_fetch', arguments: '{"url":"https://example.invalid/v1"}',
    } })
    emit({ id: 'startup' }, { type: 'tool/result', time: Date.now(), data: {
      message: { toolCallId: 'early', content: [] },
    } })
    await initializing
    const page = await service.query({ mode: 'requests', minutes: 0, sessionId: 'startup' })
    assert.equal(page.totals.requests, 1)
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('unloading during worker startup restores Fetch and closes the late worker', async t => {
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = temporaryDirectory(t)
  const originalFetch = globalThis.fetch
  const disposers = []
  try {
    const initializing = apply({
      on: () => {}, effect: factory => disposers.push(factory()), provide: () => {},
      typert: { register: () => () => {} }, logger: { warn: message => assert.fail(message) },
    }, DEFAULT_POLICY)
    assert.notEqual(globalThis.fetch, originalFetch)
    const disposing = Promise.all(disposers.reverse().map(dispose => dispose?.()))
    assert.equal(globalThis.fetch, originalFetch)
    await Promise.all([initializing, disposing])
  } finally {
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('the persisted detail preserves nonsecret query values and sanitizes every URL', t => {
  const store = openRequestStore(temporaryDirectory(t))
  t.after(() => store.close())
  const url = 'https://user:credential@example.invalid/v1?pretty=true&api_key=query-secret'
  const row = sanitizeRecord({ ...sample, details: {
    url, responseUrl: url, requestBody: { text: JSON.stringify({ url, password: 'body-secret' }) },
  } }, enabled, { tool: true })
  store.record(row)
  const detail = store.detail(store.list({ since: 0, until: 2000 }).rows[0].id)
  assert.deepEqual(detail.parameters, [['pretty', 'true'], ['api_key', '[REDACTED]']])
  assert.doesNotMatch(JSON.stringify(detail), /credential|query-secret|body-secret/)
  assert.match(detail.requestBody.text, /pretty=true/)
})

test('curl inline bodies, quoted separators, credentials and replay positions survive the policy boundary', () => {
  const command = `curl -X POST 'https://user:credential@example.invalid/v1?pretty=true&token=url-secret' -H 'Authorization: Bearer header-secret' -H 'Content-Type: application/json' --data-raw '{"password":"body-secret","text":"hello; world | ok"}' && curl https://example.invalid/other -d 'token=form-secret&name=visible'`
  const requests = extractToolRequests('bash', { command })
  assert.equal(requests.length, 2)
  const rows = requests.map(details => sanitizeRecord({ ...sample, details }, enabled, { tool: true }))
  assert.doesNotMatch(JSON.stringify(rows), /credential|url-secret|header-secret|body-secret|form-secret/)
  assert.match(rows[0].details.requestBody.text, /hello; world \| ok/)
  assert.match(rows[1].details.requestBody.text, /name=visible/)
  assert.match(rows[0].details.shellCommand, /\[REDACTED\]/)
  const disabled = sanitizeRecord({ ...sample, details: requests[0] }, DEFAULT_POLICY, { tool: true })
  assert.equal(disabled.details.requestBody.text, null)
  assert.equal(disabled.details.shellCommand, undefined)
  assert.equal(sanitizeRecord({ ...sample, details: requests[0] }, { ...enabled, cacheToolBodies: false }, { tool: true }).details.requestBody.text, null)
  const file = extractToolRequests('bash', { command: 'curl https://example.invalid -d @/tmp/private.json' })[0]
  assert.equal(file.requestBody.omitted, true)
})

test('form bodies and truncated JSON preserve visible fields and redact partial secrets', () => {
  const body = bodyPreview('password=secret&name=visible', 'application/x-www-form-urlencoded')
  assert.equal(new URLSearchParams(body.text).get('password'), '[REDACTED]')
  assert.equal(new URLSearchParams(body.text).get('name'), 'visible')
  const partial = bodyPreview('{"password":"secret', 'application/json', true)
  const row = sanitizeRecord({ ...sample, details: { requestBody: partial } }, enabled)
  assert.equal(row.details.requestBody.omitted, false)
  assert.equal(row.details.requestBody.truncated, true)
  assert.equal(JSON.parse(row.details.requestBody.text).password, '[REDACTED]')
})

test('Config declares live fields and policy reads their changing volatile values', () => {
  for (const key of Object.keys(DEFAULT_POLICY)) assert.equal(Config.dict[key].meta.volatile, true)
  let cacheBodies = false
  const config = { cacheBodies: { get: () => cacheBodies }, bodyLimitBytes: { get: () => 524288 } }
  assert.equal(normalizePolicy(config).cacheBodies, false)
  cacheBodies = true
  assert.equal(normalizePolicy(config).cacheBodies, true)
  assert.equal(normalizePolicy(config).bodyLimitBytes, 524288)
})

async function captured(t, text, options, type = 'text/plain', init = {}) {
  const original = globalThis.fetch
  globalThis.fetch = async () => new Response(text, { headers: { 'content-type': type } })
  const finished = Promise.withResolvers()
  const capture = installCapture(finished.resolve, finished.reject, options)
  try {
    const output = await Array.fromAsync(capture.run(sample, async function* () {
      const response = await fetch('https://example.invalid/v1?pretty=true', init)
      yield await response.text()
    }))
    const row = await finished.promise
    assert.equal(output[0], text)
    return row
  } finally { capture.dispose(); globalThis.fetch = original }
}

test('configured body limits above and below 256 KiB apply to both capture directions', async t => {
  const text = 'x'.repeat(300 * 1024)
  const large = await captured(t, text, { cacheBodies: true, bodyLimit: 512 * 1024 }, 'text/plain', { method: 'POST', body: text })
  assert.equal(large.details.requestBody.text.length, text.length)
  assert.equal(large.details.responseBody.text.length, text.length)
  const small = await captured(t, text, { cacheBodies: true, bodyLimit: 1024 }, 'text/plain', { method: 'POST', body: text })
  assert.ok(Buffer.byteLength(small.details.responseBody.text) <= 1024)
  assert.equal(small.details.responseBody.truncated, true)
  assert.equal(small.details.requestBody.truncated, true)
  assert.equal(small.details.requestBody.text.length, 1024)
  const off = await captured(t, text, {}, 'text/plain', { method: 'POST', body: text })
  assert.equal(off.details.requestBody.text, null)
  assert.equal(off.details.responseBody.text, null)
})

test('SSE failed/incomplete results after the preview limit override HTTP 200 with caching on or off', async t => {
  for (const cacheBodies of [true, false]) {
    for (const terminal of ['failed', 'incomplete', 'completed']) {
      const text = `data: {"text":"${'x'.repeat(300 * 1024)}"}\n\nevent: response.${terminal}\ndata: {"type":"response.${terminal}"}\n\n`
      const row = await captured(t, text, { cacheBodies, bodyLimit: 1024 }, 'text/event-stream')
      assert.equal(row.status, 200)
      assert.equal(row.protocolOutcome, terminal === 'completed' ? 'success' : 'failed')
      assert.equal(row.outcome, row.protocolOutcome)
      assert.ok(row.durationMs >= row.firstByteMs)
      assert.equal(row.details.transportError, null)
    }
  }
})

test('SSE terminal markers split across chunks complete without waiting for EOF', async () => {
  const original = globalThis.fetch
  const encoder = new TextEncoder()
  let cancelled = false
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of ['event: response.fa', 'iled\r\ndata: {"type":"response.failed"}\r\n', '\r\n']) controller.enqueue(encoder.encode(part))
    },
    cancel() { cancelled = true },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const finished = Promise.withResolvers()
  const capture = installCapture(finished.resolve, finished.reject)
  try {
    await Array.fromAsync(capture.run(sample, async function* () {
      const response = await fetch('https://example.invalid/v1')
      const reader = response.body.getReader()
      await reader.read()
      void reader.cancel()
      yield 'adapter returned'
    }))
    const row = await finished.promise
    assert.equal(row.protocolOutcome, 'failed')
    assert.equal(row.outcome, 'failed')
    assert.ok(row.durationMs >= 0)
    await new Promise(resolve => setImmediate(resolve))
    assert.equal(cancelled, true)
  } finally { capture.dispose(); globalThis.fetch = original }
})

test('tool replay deduplicates each request position while preserving sessions and repeated endpoints', t => {
  const store = openRequestStore(temporaryDirectory(t))
  t.after(() => store.close())
  const row = { ...sample, details: {}, measurementKind: 'tool', toolCallId: 'call-1', requestIndex: 0 }
  store.record(row)
  store.record(row)
  store.record({ ...row, requestIndex: 1 })
  store.record({ ...row, sessionId: 'b' })
  store.record({ ...sample, details: {} })
  const result = store.list({ since: 0, until: 2000 })
  assert.equal(result.totals.requests, 4)
  assert.equal(result.endpoints.length, 2)
})

test('legacy SQLite schemas migrate tool positions and retain existing details', t => {
  const directory = temporaryDirectory(t)
  const store = openRequestStore(directory)
  const row = { ...sample, details: { url: 'https://example.invalid/v1' }, measurementKind: 'tool', toolCallId: 'old-call' }
  store.record(row)
  store.record(row)
  store.close()
  const db = new DatabaseSync(join(directory, 'requests.sqlite'))
  db.exec('DROP INDEX requests_tool_identity; ALTER TABLE requests DROP COLUMN request_index;')
  db.close()
  const migrated = openRequestStore(directory)
  t.after(() => migrated.close())
  migrated.record({ ...row, requestIndex: 0 })
  assert.equal(migrated.list({ since: 0, until: 2000 }).totals.requests, 2)
  assert.equal(migrated.detail(1).url, row.details.url)
})

test('endpoint rendering is bounded while totals and detail pagination retain every request', t => {
  const store = openRequestStore(temporaryDirectory(t))
  t.after(() => store.close())
  for (let index = 0; index < 130; index++) store.record({ ...sample, path: `/files/${index}`, details: {} })
  const result = store.list({ since: 0, until: 2000 })
  assert.equal(result.endpoints.length, 100)
  assert.equal(result.endpointsTruncated, true)
  assert.equal(result.totals.requests, 130)
  assert.equal(result.rows.length, 50)
  assert.ok(result.next)
})

test('worker storage orders writes, supports purge, retention and clean shutdown', async t => {
  const store = await openAsyncRequestStore(temporaryDirectory(t))
  try {
    const write = store.record({ ...sample, details: { requestBody: { text: 'body' }, shellCommand: 'curl' } })
    const result = await store.list({ since: 0, until: 2000 })
    await write
    assert.equal(result.totals.requests, 1)
    assert.equal((await store.purge({ before: 1001, bodiesOnly: true })).updated, 1)
    const detail = await store.detail(result.rows[0].id)
    assert.equal(detail.requestBody.text, null)
    assert.equal(detail.shellCommand, null)
    assert.equal((await store.purge({ before: 1001 })).deleted, 1)
  } finally { await store.close() }
})

test('Host event path stores tool sources and request positions, reflects live policy, and exposes purge', async t => {
  const directory = temporaryDirectory(t)
  const originalHome = process.env.DSH_HOME
  process.env.DSH_HOME = directory
  const handlers = new Map()
  const disposers = []
  let service
  let cacheBodies = true
  const config = { ...enabled, retentionDays: 0, cacheBodies: { get: () => cacheBodies } }
  try {
    await apply({
      on: (name, handler) => handlers.set(name, handler),
      effect: factory => disposers.push(factory()),
      provide: (_, value) => { service = value },
      typert: { register: () => () => {} },
      logger: { warn: message => assert.fail(message) },
    }, config)
    const emit = handlers.get('session/event')
    const call = { type: 'tool/call', time: Date.now(), data: { callId: 'test-call', name: 'web_fetch', turn: 1, step: 1,
      arguments: JSON.stringify({ url: 'https://api.zhihu.com/topstory/hot-list?period=hour&api_key=url-secret' }) } }
    const result = { type: 'tool/result', time: Date.now() + 1, data: { meta: { statusCode: 200 },
      message: { toolCallId: 'test-call', content: [{ type: 'text', text: '{"token":"response-secret","data":"visible"}' }] } } }
    emit({ id: 'a' }, call)
    emit({ id: 'a' }, result)
    emit({ id: 'a' }, call)
    emit({ id: 'a' }, result)
    let page = await service.query({ mode: 'requests', minutes: 0, sessionId: 'a' })
    assert.equal(page.totals.requests, 1)
    assert.equal(page.rows[0].source, 'web_fetch')
    let detail = await service.query({ mode: 'detail', id: page.rows[0].id })
    assert.match(detail.responseBody.text, /visible/)
    assert.doesNotMatch(JSON.stringify(detail), /url-secret|response-secret/)
    cacheBodies = false
    emit({ id: 'b' }, call)
    emit({ id: 'b' }, result)
    page = await service.query({ mode: 'requests', minutes: 0, sessionId: 'b' })
    detail = await service.query({ mode: 'detail', id: page.rows[0].id })
    assert.equal(detail.responseBody.text, null)
    const cleared = await service.query({ mode: 'purge', beforeMs: Date.now() + 100, bodiesOnly: true })
    assert.equal(cleared.updated, 2)
  } finally {
    for (const dispose of disposers.reverse()) await dispose?.()
    if (originalHome === undefined) delete process.env.DSH_HOME
    else process.env.DSH_HOME = originalHome
  }
})

test('Client config card uses the package slot key, persists via ConfigForms and calls purge RPC', async () => {
  let plugin
  const registered = new Map()
  const writes = []
  const calls = []
  const messages = []
  const state = { status: 'ready', writable: true, value: { ...DEFAULT_POLICY } }
  const form = { getSnapshot: () => state, subscribe: () => () => {}, set: async (key, value) => { writes.push([key, value]); return true } }
  const React = {
    createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
    useState: initial => [typeof initial === 'function' ? initial() : initial, value => messages.push(value)],
    useEffect: effect => effect(),
  }
  runInNewContext(readFileSync(new URL('./client.js', import.meta.url), 'utf8'), {
    window: { __ModuleLoader__: { load: module => { plugin = module.factory(() => React) } } },
    navigator: { language: 'zh-CN' }, Intl, Date,
  })
  plugin.apply({
    effect: factory => factory(),
    configForms: { get: key => { assert.equal(key, 'model-request-monitor'); return form }, whileServed: (_, register) => register() },
    slots: { inject: (_, register) => register(), register: (options, component) => { registered.set(options.key ?? options.id, { options, component }); return () => {} } },
    connection: { rpc: { call: async (...args) => { calls.push(args); return { ok: true, value: { updated: 3 } } } } },
  })
  const card = registered.get('dsh-model-request-monitor')
  assert.ok(card)
  const tree = card.component(card.options.inject())
  const inputs = []
  let button
  function walk(node) {
    if (!node || typeof node !== 'object') return
    if (node.type === 'input') inputs.push(node)
    if (node.type === 'button') button = node
    for (const child of node.children ?? []) walk(child)
  }
  walk(tree)
  inputs[0].props.onChange({ target: { checked: true } })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(writes[0][0], 'cacheBodies')
  assert.equal(writes[0][1], true)
  button.props.onClick()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(calls[0][2].args.options.mode, 'purge')
  assert.equal(calls[0][2].args.options.bodiesOnly, true)
  assert.ok(messages.some(message => typeof message === 'string' && message.includes('3')))
})
