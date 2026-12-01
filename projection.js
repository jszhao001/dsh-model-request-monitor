function init() {
  return { route: { provider: '', model: '' }, active: null, latest: null }
}

function routeFrom(source, fallback) {
  return {
    provider: typeof source?.provider === 'string' ? source.provider.slice(0, 160) : fallback.provider,
    model: typeof source?.model === 'string' ? source.model.slice(0, 240) : fallback.model,
  }
}

function matchesStep(active, data) {
  return active?.turn === data.turn && active?.step === data.step
}

function failureFields(failure) {
  return {
    errorCode: typeof failure?.code === 'string' && /^[\w.-]{1,64}$/.test(failure.code) ? failure.code : null,
    httpStatus: Number.isInteger(failure?.status) && failure.status >= 100 && failure.status <= 599
      ? failure.status
      : null,
  }
}

function record(state, event, { outcome, failure, source, firstChunkAt, endedAt }) {
  const { active } = state
  const start = active.count === 0 ? active.startedAt : firstChunkAt
  const timing = active.count === 0 ? 'step' : start !== null && start < endedAt ? 'stream' : null
  const row = {
    seq: event.seq,
    turn: active.turn,
    step: active.step,
    attempt: active.count + 1,
    time: start ?? event.time,
    ...routeFrom(source, state.route),
    outcome,
    ...failureFields(failure),
    durationMs: timing === null ? null : Math.max(0, endedAt - start),
    timing,
  }
  return {
    ...state,
    active: { ...active, count: row.attempt, firstChunkAt: null, finishedAt: null },
    latest: row,
  }
}

function apply(state, event) {
  const { type, data, time } = event
  switch (type) {
    case 'request/header':
    case 'request/context': {
      const route = routeFrom(type === 'request/header' ? data.header?.config : data, state.route)
      return route.provider === state.route.provider && route.model === state.route.model
        ? state
        : { ...state, route }
    }
    case 'step/start':
      return {
        ...state,
        active: { turn: data.turn, step: data.step, startedAt: time, count: 0, firstChunkAt: null, finishedAt: null },
      }
    case 'assistant/chunk': {
      const { active } = state
      if (!matchesStep(active, data)) return state
      const firstChunkAt = active.firstChunkAt ?? time
      const reason = data.chunk.type === 'finish' ? data.chunk.reason : undefined
      if (reason?.kind === 'error' || reason?.kind === 'aborted') {
        return record(state, event, {
          outcome: reason.kind === 'aborted' ? 'cancelled' : 'failed',
          failure: reason.failure,
          firstChunkAt,
          endedAt: time,
        })
      }
      if (reason) return { ...state, active: { ...active, firstChunkAt, finishedAt: time } }
      return active.firstChunkAt === null ? { ...state, active: { ...active, firstChunkAt } } : state
    }
    case 'assistant/message':
    case 'assistant/attempt': {
      const { active } = state
      if (!matchesStep(active, data)) return state
      const source = data.message?.source
      if (type === 'assistant/message' && source?.kind !== 'model') return state

      const first = data.stream?.[0]
      const finish = data.stream?.findLast(item => item.type === 'chunk' && item.chunk.type === 'finish')
      const reason = finish?.chunk.reason
      let outcome = type === 'assistant/message' ? 'success' : 'unknown'
      if (reason?.kind === 'error') outcome = 'failed'
      if (reason?.kind === 'aborted' || data.interrupted) outcome = 'cancelled'

      return record(state, event, {
        outcome,
        failure: reason?.failure,
        source,
        firstChunkAt: first?.time ?? first?.time0 ?? active.firstChunkAt,
        endedAt: data.interrupted ? time : finish?.time ?? active.finishedAt ?? time,
      })
    }
    case 'turn/end': {
      const { active, latest } = state
      if (active?.turn !== data.turn) return state
      const reason = data.reason
      const outcome = reason?.kind === 'aborted' ? 'cancelled' : reason?.kind === 'error' ? 'failed' : 'unknown'
      if (active.firstChunkAt !== null) {
        const settled = record(state, event, {
          outcome,
          failure: reason?.error,
          firstChunkAt: active.firstChunkAt,
          endedAt: time,
        })
        return { ...settled, active: null }
      }
      if (latest?.outcome === 'unknown' && matchesStep(active, latest) && outcome !== 'unknown') {
        return {
          ...state,
          active: null,
          latest: { ...latest, outcome, ...failureFields(reason.error) },
        }
      }
      return { ...state, active: null }
    }
    default:
      return state
  }
}

/** Replay existing DSH records without assuming that an HTTP request was observed. */
export function readSessionAttempts(events, { since, until, before }, pageSize = 50) {
  let state = init()
  const bySeq = new Map()
  for (const event of events) {
    const previous = state.latest
    state = apply(state, event)
    const row = state.latest
    if (row !== previous && row.time >= since && row.time <= until) {
      bySeq.set(row.seq, row)
    }
  }
  const all = [...bySeq.values()].sort((a, b) => b.time - a.time || b.seq - a.seq)
  const start = before ? all.findIndex(row => row.time < before.time || row.time === before.time && row.seq < before.id) : 0
  const rows = start === -1 ? [] : all.slice(start, start + pageSize)
  const last = rows.at(-1)
  return {
    rows,
    count: all.length,
    failures: all.filter(row => row.outcome === 'failed').length,
    retries: all.filter(row => row.attempt > 1).length,
    next: last && start + rows.length < all.length ? { time: last.time, id: last.seq } : null,
  }
}
