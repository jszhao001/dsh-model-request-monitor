import { homedir } from 'node:os'
import { dirname, join, resolve, sep } from 'node:path'
import { fileURLToPath } from 'node:url'
import { z } from 'zod'
import { installCapture } from './capture.js'
import { readSessionAttempts } from './projection.js'
import { openAsyncRequestStore } from './async-store.js'
import { DEFAULT_POLICY, normalizePolicy, sanitizeRecord } from './policy.js'
import { emptyBody, redactText } from './privacy.js'
import { extractToolRequests } from './tools.js'
import schemastery from '@deepseek-ai/schemastery'

export const name = 'model-request-monitor'
export const inject = ['llm', 'sessions', 'typert']
export const Config = schemastery.object({
  cacheBodies: schemastery.boolean().default(DEFAULT_POLICY.cacheBodies).volatile(),
  cacheToolBodies: schemastery.boolean().default(DEFAULT_POLICY.cacheToolBodies).volatile(),
  bodyLimitBytes: schemastery.number().min(1024).max(4 * 1024 * 1024).step(1024).default(DEFAULT_POLICY.bodyLimitBytes).volatile(),
  retentionDays: schemastery.number().min(0).max(365).step(1).default(DEFAULT_POLICY.retentionDays).volatile(),
})

const packageName = 'dsh-model-request-monitor'
const serviceKey = 'modelRequestMonitor'
const sessionId = z.string().min(1).max(512)
const timestamp = z.number().int().min(0)
const windowFields = {
  minutes: z.union([z.literal(0), z.literal(1), z.literal(5), z.literal(10), z.literal(60), z.literal(180)]),
  until: timestamp.optional(),
  before: z.object({ time: timestamp, id: timestamp }).optional(),
}
const querySchema = z.discriminatedUnion('mode', [
  z.object({ mode: z.literal('requests'), ...windowFields, sessionId: sessionId.nullable() }),
  z.object({ mode: z.literal('history'), ...windowFields, sessionId }),
  z.object({ mode: z.literal('detail'), id: z.number().int().positive() }),
  z.object({ mode: z.literal('purge'), beforeMs: timestamp, bodiesOnly: z.boolean().optional() }),
])

function profileStorageDirectory() {
  const path = dirname(fileURLToPath(import.meta.url))
  const parts = path.split(sep)
  const profiles = parts.lastIndexOf('profiles')
  if (profiles >= 0 && parts[profiles + 2] === 'node_modules') {
    return join(parts.slice(0, profiles + 2).join(sep), 'model-request-monitor')
  }
  return resolve(process.env.DSH_HOME?.trim() || join(homedir(), '.dsh'), 'model-request-monitor')
}

function registerQuery(ctx, query) {
  const service = { query }
  service.typertRemote = Object.freeze({ service, serviceKey, namespace: serviceKey })
  ctx.provide(serviceKey, service)
  const codec = (name, schema) => ({ mode: 'strict', typeSymbol: `${packageName}#${name}`, schema, create: () => schema })
  const dispose = ctx.typert.register({
    package: packageName,
    face: 'host',
    schemas: [],
    model: { services: [], types: [] },
    invocations: [{
      id: `${packageName}#${serviceKey}/query`,
      service: serviceKey,
      namespace: serviceKey,
      method: 'query',
      invocation: { kind: 'direct' },
      parameters: [{ name: 'options', wire: 'options', source: 'json',
        codec: codec('query', querySchema) }],
      cancellation: { parameter: 'signal' },
      result: codec('result', z.unknown()),
    }],
  })
  ctx.effect(() => dispose)
}

export async function apply(ctx, config) {
  const positions = new WeakMap()
  let store
  let capture
  let disposed = false
  let retentionTimer
  let pendingRecords = 0
  const storageReady = Promise.withResolvers()
  const getPolicy = () => normalizePolicy(config)
  let captureErrors = 0
  const reportStorageError = error => {
    if (++captureErrors === 1) {
      const reason = redactText(error?.message ?? 'Unknown storage error').slice(0, 1024)
      ctx.logger?.warn?.(`Model request monitor: ${reason}`)
    }
  }
  const record = async (row, { tool = false } = {}) => {
    if (disposed) return
    const clean = sanitizeRecord(row, getPolicy(), { tool })
    if (!store) {
      if (pendingRecords >= 1000) throw new Error('Request store initialization queue is full')
      pendingRecords++
      try { await storageReady.promise } finally { pendingRecords-- }
    }
    if (!disposed && store) await store.record(clean)
  }
  // Register cleanup before starting any asynchronous initialization.
  ctx.effect(() => async () => {
    disposed = true
    clearInterval(retentionTimer)
    capture?.dispose()
    await storageReady.promise
    await store?.close()
  })
  try {
    capture = installCapture(record, reportStorageError, { getPolicy })
  } catch (error) {
    reportStorageError(error)
  }

  ctx.on('agent/request', ({ turn, step, signal }, next) => {
    if (signal) {
      const current = positions.get(signal)
      if (current?.turn !== turn || current?.step !== step) positions.set(signal, { turn, step, count: 0 })
    }
    return next()
  }, { prepend: true, global: true })

  ctx.on('llm/stream', (options, next) => {
    if (!capture) return next()
    const position = options.signal && positions.get(options.signal)
    return capture.run({
      sessionId: options.sessionId ?? null,
      provider: options.provider ?? '',
      model: options.model ?? '',
      turn: position?.turn ?? null,
      step: position?.step ?? null,
      attempt: position ? ++position.count : null,
    }, next)
  }, { prepend: true, global: true })

  // Shell tools run outside the Fetch transport. Their events provide command
  // arguments and the tool execution interval, rather than HTTP timing.
  const shellCalls = new Map()
  const pendingTtlMs = 60 * 60 * 1000
  const pendingLimit = 1000
  const cleanupCalls = () => {
    const cutoff = Date.now() - pendingTtlMs
    for (const [key, call] of shellCalls) if (call.receivedAt < cutoff) shellCalls.delete(key)
  }
  const pendingTimer = setInterval(cleanupCalls, 60000)
  pendingTimer.unref?.()
  ctx.effect(() => () => { clearInterval(pendingTimer); shellCalls.clear() })
  const shellCallKey = (session, callId) => `${session.id}\0${callId}`
  ctx.on('session/event', (session, event) => {
    if (event.type === 'tool/call') {
      cleanupCalls()
      let args
      try { args = JSON.parse(event.data.arguments) } catch { return }
      const requests = extractToolRequests(event.data.name, args, event.data.arguments)
      if (requests.length > 0) {
        if (shellCalls.size >= pendingLimit) shellCalls.delete(shellCalls.keys().next().value)
        shellCalls.set(shellCallKey(session, event.data.callId), {
          receivedAt: Date.now(), tool: event.data.name, startedAt: event.time,
          turn: event.data.turn, step: event.data.step, requests,
        })
      }
      return
    }
    if (event.type !== 'tool/result') return
    const callId = event.data.message?.toolCallId ?? event.data.message?.source?.callId
    const key = shellCallKey(session, callId)
    const call = shellCalls.get(key)
    if (!call) return
    shellCalls.delete(key)
    const status = Number.isInteger(event.data.meta?.statusCode) ? event.data.meta.statusCode : null
    const outcome = status == null
      ? (event.data.message?.isError === true ? 'failed' : 'unknown')
      : (status >= 200 && status < 400 && event.data.message?.isError !== true ? 'success' : 'failed')
    const responseText = Array.isArray(event.data.message?.content)
      ? event.data.message.content.flatMap(block => block?.type === 'text' && typeof block.text === 'string' ? [block.text] : []).join('\n')
      : ''
    for (const [requestIndex, request] of call.requests.entries()) {
      void record({
        time: call.startedAt,
        sessionId: session.id,
        provider: '', model: '', turn: call.turn ?? null, step: call.step ?? null, attempt: null,
        method: request.method, origin: request.origin, path: request.path,
        source: call.tool === 'web_fetch' ? 'web_fetch' : 'bash_curl',
        measurementKind: 'tool',
        toolCallId: callId, requestIndex,
        status, outcome, durationMs: Math.max(0, event.time - call.startedAt), firstByteMs: null,
        details: {
          ...request, outcome,
          ...(event.data.meta?.url ? { responseUrl: event.data.meta.url } : {}),
          responseBody: responseText
            ? { text: responseText, truncated: event.data.meta?.truncated === true, omitted: false }
            : emptyBody(),
        },
      }, { tool: true }).catch(reportStorageError)
    }
  })

  registerQuery(ctx, async (query, signal) => {
    if (query.mode !== 'history') await storageReady.promise
    if (query.mode === 'detail') return await store?.detail(query.id) ?? null
    if (query.mode === 'purge') {
      const before = query.beforeMs ?? Date.now()
      return await store?.purge({ before, bodiesOnly: query.bodiesOnly === true }) ?? { deleted: 0, updated: 0 }
    }
    const now = Date.now()
    const until = Math.min(query.until ?? now, now)
    const since = query.minutes === 0 ? 0 : Math.max(0, until - query.minutes * 60000)
    const range = { since, until, before: query.before }
    if (query.mode === 'history') {
      const live = ctx.sessions.get(query.sessionId)
      if (live) return { until, ...readSessionAttempts(live.snapshotEvents?.() ?? live.events, range) }

      const queryService = ctx.get('sessionQuery')
      if (queryService?.observeSession) {
        const observation = await queryService.observeSession(query.sessionId, { signal, projectionMode: 'none' })
        try {
          return { until, ...readSessionAttempts(observation.events, range) }
        } finally {
          observation[Symbol.dispose]()
        }
      }
      const persisted = await ctx.get('sessionPersistence')?.inspect(query.sessionId, signal)
      return { until, ...readSessionAttempts(persisted?.events ?? [], range) }
    }
    const data = await store?.list({ ...range, sessionId: query.sessionId }) ?? { rows: [], endpoints: [], next: null }
    return { ...data, until, captureErrors, capturing: Boolean(store) }
  })

  let opened
  try {
    opened = await openAsyncRequestStore(profileStorageDirectory())
    if (disposed) {
      await opened.close()
      return
    }
    const cleanup = async () => {
      const policy = getPolicy()
      if (policy.retentionDays > 0) await opened.purge({ before: Date.now() - policy.retentionDays * 86400000 })
    }
    await cleanup()
    if (disposed) {
      await opened.close()
      return
    }
    store = opened
    retentionTimer = setInterval(() => { void cleanup().catch(reportStorageError) }, 3600000)
    retentionTimer.unref?.()
  } catch (error) {
    await opened?.close().catch(reportStorageError)
    reportStorageError(error)
  } finally {
    storageReady.resolve()
  }
}
