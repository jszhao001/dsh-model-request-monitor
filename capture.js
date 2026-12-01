import { AsyncLocalStorage } from 'node:async_hooks'
import { channel } from 'node:diagnostics_channel'

import { bodyPreview, emptyBody, sanitizeUrlParts as urlDetails } from './privacy.js'

// Keep protocol detection independent of the retained body preview. A bounded
// line prefix also supports terminal data.type fields on very large SSE frames.
function streamProtocol(type) {
  let line = ''
  let event = null
  let outcome = null
  let endedAt = null
  const decoder = new TextDecoder()
  function acceptLine() {
    const value = line.replace(/\r$/, '')
    if (value === '') {
      if (event && endedAt === null) {
        outcome = event
        endedAt = performance.now()
      }
      event = null
    } else if (/^event:\s*response\.(failed|incomplete)\s*$/.test(value)) event = 'failed'
    else if (/^event:\s*(message_stop|response\.completed)\s*$/.test(value)) event = 'success'
    else if (value.startsWith('data:')) {
      const data = value.slice(5).trim()
      if (data === '[DONE]') event = 'success'
      else {
        let terminalType
        try { terminalType = JSON.parse(data).type } catch {
          terminalType = /^\{\s*"type"\s*:\s*"(response\.(?:completed|failed|incomplete)|message_stop)"/.exec(data)?.[1]
        }
        if (terminalType === 'response.failed' || terminalType === 'response.incomplete') event = 'failed'
        else if (terminalType === 'response.completed' || terminalType === 'message_stop') event = 'success'
      }
    }
    line = ''
  }
  return {
    push(bytes, final = false) {
      if (!type.includes('text/event-stream') || endedAt !== null) return
      const text = decoder.decode(bytes, { stream: !final })
      let start = 0
      while (start < text.length) {
        const newline = text.indexOf('\n', start)
        const end = newline < 0 ? text.length : newline
        line += text.slice(start, Math.min(end, start + Math.max(0, 65536 - line.length)))
        if (newline < 0) break
        acceptLine()
        if (endedAt !== null) break
        start = newline + 1
      }
      if (final && line) acceptLine()
    },
    get outcome() { return outcome },
    get endedAt() { return endedAt },
  }
}

async function readStream(body, { onFirstByte, drain, limit, protocol }) {
  if (!body) return { text: null, truncated: false, completed: true }
  if (!drain && limit === 0) return { text: null, truncated: false, completed: false, previewStopped: true }
  const reader = body.getReader()
  const parts = []
  let size = 0
  let truncated = false
  let seen = false
  let completed = false
  let previewStopped = false
  try {
    while (true) {
      const { value, done } = await reader.read()
      if (done) {
        protocol?.push(undefined, true)
        completed = true
        break
      }
      if (!value.byteLength) continue
      if (!seen) onFirstByte?.()
      seen = true
      protocol?.push(value)
      const remaining = Math.max(0, limit - size)
      if (remaining > 0) {
        const part = value.subarray(0, remaining)
        parts.push(Buffer.from(part))
        size += part.byteLength
      }
      if (value.byteLength > remaining) truncated = true
      if (protocol?.endedAt !== null && protocol?.endedAt !== undefined) break
      if (!drain && size >= limit) {
        truncated = true
        previewStopped = true
        break
      }
    }
  } catch {
    truncated = true
  } finally {
    if (!completed) void reader.cancel().catch(() => {})
    reader.releaseLock()
  }
  return { text: limit ? Buffer.concat(parts, size).toString() : null, truncated, completed, previewStopped }
}

async function requestBody(input, init, contentType, limit) {
  const body = init?.body
  if (body instanceof URLSearchParams) return bodyPreview(body.toString(), 'application/x-www-form-urlencoded', false, limit)
  if (typeof body === 'string' || body instanceof Uint8Array) {
    const size = typeof body === 'string' ? Buffer.byteLength(body) : body.byteLength
    const bytes = typeof body === 'string' ? Buffer.from(body) : Buffer.from(body.buffer, body.byteOffset, body.byteLength)
    return bodyPreview(bytes.subarray(0, limit).toString(), contentType, size > limit, limit)
  }
  if (body != null) return { text: null, truncated: false, omitted: true }
  if (input instanceof Request && input.body) {
    const result = await readStream(input.clone().body, { drain: false, limit })
    return bodyPreview(result.text, contentType, result.truncated, limit)
  }
  return emptyBody()
}

function transportCode(error) {
  const code = error?.cause?.code ?? error?.code ?? error?.name
  return typeof code === 'string' && /^[\w.-]{1,64}$/.test(code) ? code : 'NETWORK_ERROR'
}

/** Watch the Fetch transport only while a model adapter is executing. */
export function installCapture(record, onStorageError, options = {}) {
  const scope = new AsyncLocalStorage()
  const transportScope = new AsyncLocalStorage()
  const transports = new WeakMap()
  const activeTransports = new Set()
  const create = channel('undici:request:create')
  const trailers = channel('undici:request:trailers')
  const error = channel('undici:request:error')
  const bodyChunk = channel('undici:request:bodyChunkReceived')
  const onCreate = ({ request }) => {
    const transport = transportScope.getStore()
    if (!transport) return
    transports.set(request, transport)
    activeTransports.add(transport)
    transport.observed = true
    transport.firstByte = null
    transport.ended = null
  }
  const onBody = ({ request, chunk }) => {
    const transport = transports.get(request)
    if (transport && transport.firstByte === null && chunk?.byteLength) transport.firstByte = performance.now()
  }
  const onEnd = ({ request }) => {
    const transport = transports.get(request)
    if (transport) {
      transport.ended = performance.now()
      transport.finished.resolve()
      activeTransports.delete(transport)
    }
    transports.delete(request)
  }
  const onError = ({ request }) => {
    const transport = transports.get(request)
    transport?.finished.resolve()
    activeTransports.delete(transport)
    transports.delete(request)
  }
  const originalFetch = globalThis.fetch
  let active = true

  async function save(row, details, request) {
    try {
      details.requestBody = await request
      if (active) await record({ ...row, details })
    } catch {
      onStorageError()
    }
  }

  async function captureResponse(response, started, signal, metadata, details, request, transport, policy) {
    if (response.redirected && response.url) {
      const redirected = urlDetails(response.url)
      if (redirected) details.responseUrl = redirected.url
    }
    let firstByteMs = null
    const type = response.headers.get('content-type') ?? ''
    const protocol = streamProtocol(type)
    const result = await readStream(response.body, {
      drain: type.includes('text/event-stream'), limit: policy.cacheBodies ? policy.bodyLimitBytes : 0, protocol,
      onFirstByte() { firstByteMs = performance.now() - started },
    })
    // A capped preview must not consume the whole non-SSE response ahead of
    // the adapter. Undici can still report the real transport completion.
    if (result.previewStopped && transport.observed && transport.ended === null) await transport.finished.promise
    const protocolOutcome = protocol.outcome
    const completed = result.completed || transport.ended !== null || protocol.endedAt !== null
    const durationMs = completed ? (protocol.endedAt ?? transport.ended ?? performance.now()) - started : null
    const outcome = completed
      ? response.ok && protocolOutcome !== 'failed' ? 'success' : 'failed'
      : signal?.aborted ? 'cancelled' : result.previewStopped && !transport.observed && response.ok ? 'unknown' : 'failed'
    details.responseHeaders = Array.from(response.headers)
    details.responseBody = policy.cacheBodies ? bodyPreview(result.text, type, result.truncated, policy.bodyLimitBytes) : emptyBody()
    details.transportError = completed || (result.previewStopped && !transport.observed && !signal?.aborted)
      ? null : signal?.aborted ? 'ABORTED' : 'INCOMPLETE_RESPONSE'
    const firstByte = transport.firstByte === null ? firstByteMs : transport.firstByte - started
    details.protocolOutcome = protocolOutcome
    await save({ ...metadata, status: response.status, outcome, protocolOutcome, durationMs, firstByteMs: firstByte }, details, request)
  }

  async function observedFetch(input, init) {
    const trace = scope.getStore()
    if (!active || !trace?.active) return Reflect.apply(originalFetch, this, arguments)
    let endpoint, headers, method, signal
    try {
      endpoint = urlDetails(input instanceof Request ? input.url : input)
      if (!endpoint) return Reflect.apply(originalFetch, this, arguments)
      headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined))
      method = (init?.method ?? (input instanceof Request ? input.method : 'GET')).toUpperCase()
      signal = init?.signal ?? (input instanceof Request ? input.signal : undefined)
    } catch {
      return Reflect.apply(originalFetch, this, arguments)
    }

    const { origin, path, url, parameters } = endpoint
    const details = { url, parameters, requestHeaders: Array.from(headers), responseHeaders: [], responseBody: null }
    const policy = options.getPolicy?.() ?? { cacheBodies: options.cacheBodies === true, bodyLimitBytes: options.bodyLimit ?? 256 * 1024 }
    const request = policy.cacheBodies
      ? requestBody(input, init, headers.get('content-type') ?? '', policy.bodyLimitBytes)
        .catch(() => ({ text: null, truncated: false, omitted: true }))
      : Promise.resolve(emptyBody())
    const { sessionId, provider, model, turn, step, attempt } = trace
    const metadata = { sessionId, provider, model, turn, step, attempt, time: Date.now(), method, origin, path }
    const transport = { firstByte: null, ended: null, observed: false, finished: Promise.withResolvers() }
    const started = performance.now()
    let response
    try {
      response = await transportScope.run(transport, () => Reflect.apply(originalFetch, this, arguments))
    } catch (error) {
      details.transportError = signal?.aborted ? 'ABORTED' : transportCode(error)
      void save({ ...metadata, status: null, outcome: signal?.aborted ? 'cancelled' : 'failed',
        durationMs: null, firstByteMs: null }, details, request)
      throw error
    }

    try {
      void captureResponse(response.clone(), started, signal, metadata, details, request, transport, policy).catch(onStorageError)
    } catch {
      onStorageError()
    }
    return response
  }

  create.subscribe(onCreate)
  trailers.subscribe(onEnd)
  error.subscribe(onError)
  bodyChunk.subscribe(onBody)
  globalThis.fetch = observedFetch
  return {
    run(trace, next) {
      const modelCall = { ...trace, active: true }
      let stream
      try {
        stream = scope.run(modelCall, next)
      } catch (error) {
        modelCall.active = false
        throw error
      }
      return {
        [Symbol.asyncIterator]() {
          const iterator = scope.run(modelCall, () => stream[Symbol.asyncIterator]())
          async function advance(method, args) {
            try {
              const result = await scope.run(modelCall, () => method.apply(iterator, args))
              if (result.done) modelCall.active = false
              return result
            } catch (error) {
              modelCall.active = false
              throw error
            }
          }
          return {
            next: (...args) => advance(iterator.next, args),
            async return(...args) {
              try {
                return iterator.return ? await advance(iterator.return, args) : { done: true, value: args[0] }
              } finally {
                modelCall.active = false
              }
            },
            ...(iterator.throw && { throw: (...args) => advance(iterator.throw, args) }),
          }
        },
      }
    },
    dispose() {
      active = false
      create.unsubscribe(onCreate)
      trailers.unsubscribe(onEnd)
      error.unsubscribe(onError)
      bodyChunk.unsubscribe(onBody)
      for (const transport of activeTransports) transport.finished.resolve()
      activeTransports.clear()
      if (globalThis.fetch === observedFetch) globalThis.fetch = originalFetch
    },
  }
}
