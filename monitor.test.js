import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { installCapture } from './capture.js'
import { readSessionAttempts } from './projection.js'
import { openRequestStore } from './store.js'
import { DEFAULT_POLICY, sanitizeRecord } from './policy.js'

const route = { provider: 'demo', model: 'test-model' }
const step = { turn: 1, step: 1 }
const response = { source: { kind: 'model', ...route } }
const failure = { code: 'RATE_LIMITED', status: 429, message: 'private provider message' }
const finish = reason => ({ type: 'finish', reason })

function replay() {
  const events = []
  return {
    emit(type, time, data) { events.push({ type, time, seq: events.length, data }) },
    page(options = {}) { return readSessionAttempts(events, { since: 0, until: 10000, ...options }) },
  }
}

test('legacy finish chunks capture failure and retry without double-counting the message', () => {
  const log = replay()
  log.emit('step/start', 100, step)
  log.emit('request/context', 102, route)
  log.emit('assistant/chunk', 150, { ...step, chunk: finish({ kind: 'error', failure }) })
  log.emit('assistant/chunk', 800, { ...step, chunk: { type: 'text-delta', text: 'answer' } })
  log.emit('assistant/chunk', 900, { ...step, chunk: finish({ kind: 'stop' }) })
  log.emit('assistant/message', 905, { ...step, message: response })
  log.emit('turn/end', 910, { turn: 1, reason: { kind: 'completed' } })
  const { rows, retries, failures } = log.page()
  const [retry, first] = rows
  assert.deepEqual(rows.map(row => row.outcome), ['success', 'failed'])
  assert.equal(first.httpStatus, 429)
  assert.equal(first.durationMs, 50)
  assert.equal(retry.durationMs, 100)
  assert.equal(retry.attempt, 2)
  assert.equal(retries, 1)
  assert.equal(failures, 1)
  assert.doesNotMatch(JSON.stringify(rows), /private provider message|answer/)
})

test('compact events preserve trustworthiness of retry time and show cancellation', () => {
  const log = replay()
  log.emit('request/header', 100, { header: { config: route } })
  log.emit('step/start', 110, step)
  const errorAt = time => ({ type: 'chunk', time, chunk: finish({ kind: 'error', failure }) })
  log.emit('assistant/attempt', 150, { ...step, stream: [errorAt(147)] })
  log.emit('assistant/attempt', 200, { ...step, stream: [errorAt(197)] })
  log.emit('assistant/attempt', 405, { ...step, stream: [] })
  log.emit('turn/end', 410, { turn: 1, reason: { kind: 'aborted' } })
  const [third, second, first] = log.page().rows
  assert.equal(first.durationMs, 37)
  assert.equal(second.attempt, 2)
  assert.equal(second.durationMs, null)
  assert.equal(third.attempt, 3)
  assert.equal(third.outcome, 'cancelled')
})

test('historic session attempts can be paged past 100 while window totals stay complete', () => {
  const log = replay()
  for (let turn = 1; turn <= 130; turn++) {
    log.emit('step/start', turn * 10, { turn, step: 1 })
    log.emit('assistant/message', turn * 10 + 2, { turn, step: 1, message: response })
  }
  const frozen = { since: 60, until: 1300 }
  const first = log.page(frozen)
  const second = log.page({ ...frozen, before: first.next })
  const third = log.page({ ...frozen, before: second.next })
  assert.deepEqual([first.count, second.count, third.count], [125, 125, 125])
  assert.deepEqual([first.rows.length, second.rows.length, third.rows.length], [50, 50, 25])
  assert.equal(third.rows.at(-1).turn, 6)
  assert.equal(third.next, null)
})

test('SQLite keeps all attempts and aggregates only the requested window and session', t => {
  const directory = mkdtempSync(join(tmpdir(), 'dsh-monitor-tests-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const store = openRequestStore(directory)
  t.after(() => store.close())
  assert.equal(statSync(join(directory, 'requests.sqlite')).mode & 0o777, 0o600)
  const sample = { ...step, ...route, time: 1000, attempt: 1, sessionId: 'a', method: 'POST', origin: 'test.invalid', path: '/v1/messages',
    status: 200, outcome: 'success', durationMs: 10, firstByteMs: 3, details: { requestBody: { text: 'body' } } }
  for (let index = 0; index < 130; index++) store.record(sample)
  store.record({ ...sample, attempt: 2, time: 1001, status: 429, outcome: 'failed', durationMs: 20 })
  store.record({ ...sample, time: 1002, outcome: 'cancelled', durationMs: null })
  store.record({ ...sample, time: 1003, sessionId: 'b', path: '/v1/responses' })
  store.record({ ...sample, time: 999 })
  const range = { since: 1000, until: 1003, sessionId: 'a' }
  const first = store.list(range)
  const second = store.list({ ...range, before: first.next })
  const third = store.list({ ...range, before: second.next })
  assert.equal(new Set([...first.rows, ...second.rows, ...third.rows].map(row => row.id)).size, 132)
  assert.equal(first.rows[0].time, 1002)
  assert.equal(third.next, null)
  assert.deepEqual({ ...first.endpoints[0] }, {
    method: 'POST', origin: 'test.invalid', path: '/v1/messages', measurementKind: 'http', requests: 132, failures: 1, cancellations: 1,
    retries: 1, averageRtMs: 1320 / 131, averageFirstByteMs: 3, completed: 131,
  })
  assert.equal(store.list({ ...range, sessionId: null }).endpoints.length, 2)
  assert.equal(store.detail(first.rows[0].id).requestBody.text, 'body')
  assert.equal(Object.hasOwn(first.rows[0], 'details'), false)
  store.close()
  const reopened = openRequestStore(directory)
  assert.equal(reopened.list(range).endpoints[0].requests, 132)
  reopened.close()
})

test('HTTP capture preserves the adapter stream, redacts details, and ignores unrelated fetches', async t => {
  const realFetch = globalThis.fetch
  const recorded = Promise.withResolvers()
  const rows = []
  globalThis.fetch = async () => new Response('event: part\ndata: {"token":"response-secret","text":"visible"}\n\n', {
    status: 429, headers: { 'content-type': 'text/event-stream', 'set-cookie': 'response-cookie' },
  })
  const fixtureFetch = globalThis.fetch
  const capture = installCapture(row => {
    const clean = sanitizeRecord(row, { ...DEFAULT_POLICY, cacheBodies: true })
    rows.push(clean)
    recorded.resolve(clean)
  }, () => recorded.reject(new Error('capture failed')), { cacheBodies: true })
  t.after(() => { capture.dispose(); globalThis.fetch = realFetch })
  await globalThis.fetch('https://outside.invalid')
  const metadata = { ...route, ...step, sessionId: 'a', attempt: 1 }
  const stream = capture.run(metadata, async function* () {
    const result = await fetch('https://example.invalid/messages?api_key=query-secret&pretty=true', {
      method: 'POST', headers: { 'content-type': 'application/json', Authorization: 'Bearer request-secret' },
      body: JSON.stringify({ password: 'body-secret', model: 'test-model' }),
    })
    yield await result.text()
  })
  const output = await Array.fromAsync(stream)
  const row = await recorded.promise
  assert.match(output[0], /response-secret/)
  assert.equal(row.status, 429)
  assert.equal(row.outcome, 'failed')
  assert.ok(row.durationMs >= row.firstByteMs)
  assert.equal(row.path, '/messages')
  assert.deepEqual(row.details.parameters, [['api_key', '[REDACTED]'], ['pretty', 'true']])
  assert.doesNotMatch(JSON.stringify(row), /query-secret|body-secret|request-secret|response-secret|response-cookie/)
  assert.match(row.details.responseBody.text, /visible/)
  assert.equal(rows.length, 1)
  capture.dispose()
  assert.equal(globalThis.fetch, fixtureFetch)
})

test('an SSE terminal event followed by adapter abort still records a completed RT', async t => {
  const realFetch = globalThis.fetch
  const finished = Promise.withResolvers()
  const cancelled = new AbortController()
  const encoder = new TextEncoder()
  globalThis.fetch = async () => new Response(new ReadableStream({
    start(controller) {
      controller.enqueue(encoder.encode('event: message_stop\ndata: {"type":"message_stop"}\n\n'))
      cancelled.signal.addEventListener('abort', () => controller.error(cancelled.signal.reason))
    },
  }), { headers: { 'content-type': 'text/event-stream' } })
  const capture = installCapture(finished.resolve, () => finished.reject(new Error('capture failed')), { cacheBodies: true })
  t.after(() => { capture.dispose(); globalThis.fetch = realFetch })
  const iterator = capture.run({ ...route, ...step, sessionId: 'a', attempt: 2 }, async function* () {
    const response = await fetch('https://example.invalid/v1/messages', { signal: cancelled.signal })
    const reader = response.body.getReader()
    yield await reader.read()
  })[Symbol.asyncIterator]()
  await iterator.next()
  // Let the observer receive the same frame before the adapter closes its stream.
  await new Promise(resolve => setImmediate(resolve))
  cancelled.abort()
  await iterator.return()
  const row = await finished.promise
  assert.equal(row.outcome, 'success')
  assert.ok(row.durationMs >= row.firstByteMs)
  assert.equal(row.details.transportError, null)
  assert.match(row.details.responseBody.text, /message_stop/)
})
