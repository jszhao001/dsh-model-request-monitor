import { mkdirSync, openSync, closeSync } from 'node:fs'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'

const PAGE_SIZE = 50
const ENDPOINT_PAGE_SIZE = 100

const rowFields = `id, started_at AS time, session_id AS sessionId, provider, model,
  turn, step, attempt, method, origin, path, status, outcome, duration_ms AS durationMs,
  first_byte_ms AS firstByteMs, source, measurement_kind AS measurementKind,
  protocol_outcome AS protocolOutcome, tool_call_id AS toolCallId, request_index AS requestIndex`

export function openRequestStore(directory) {
  mkdirSync(directory, { recursive: true, mode: 0o700 })
  const path = join(directory, 'requests.sqlite')
  closeSync(openSync(path, 'a', 0o600))
  const db = new DatabaseSync(path)
  try {
    db.exec(`
      PRAGMA busy_timeout = 1000;
      PRAGMA journal_mode = WAL;
      PRAGMA synchronous = NORMAL;
      CREATE TABLE IF NOT EXISTS requests (
        id INTEGER PRIMARY KEY,
        started_at INTEGER NOT NULL,
        session_id TEXT,
        provider TEXT NOT NULL,
        model TEXT NOT NULL,
        turn INTEGER,
        step INTEGER,
        attempt INTEGER,
        method TEXT NOT NULL,
        origin TEXT NOT NULL,
        path TEXT NOT NULL,
        status INTEGER,
        outcome TEXT NOT NULL,
        duration_ms REAL,
        first_byte_ms REAL,
        source TEXT NOT NULL DEFAULT 'model_fetch',
        measurement_kind TEXT NOT NULL DEFAULT 'http',
        protocol_outcome TEXT,
        tool_call_id TEXT,
        request_index INTEGER,
        details TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS requests_time ON requests (started_at DESC, id DESC);
      CREATE INDEX IF NOT EXISTS requests_session_time ON requests (session_id, started_at DESC, id DESC);
    `)
    const columns = new Set(db.prepare('PRAGMA table_info(requests)').all().map(column => column.name))
    for (const [name, declaration] of [
      ['source', "TEXT NOT NULL DEFAULT 'model_fetch'"],
      ['measurement_kind', "TEXT NOT NULL DEFAULT 'http'"],
      ['protocol_outcome', 'TEXT'],
      ['tool_call_id', 'TEXT'],
      ['request_index', 'INTEGER'],
    ]) {
      if (!columns.has(name)) db.exec(`ALTER TABLE requests ADD COLUMN ${name} ${declaration}`)
    }
    db.exec(`
      CREATE INDEX IF NOT EXISTS requests_measurement_time
      ON requests (measurement_kind, started_at DESC, id DESC);
      WITH numbered AS (
        SELECT id, row_number() OVER (PARTITION BY session_id, tool_call_id ORDER BY id) - 1 AS position
        FROM requests WHERE measurement_kind = 'tool' AND tool_call_id IS NOT NULL AND request_index IS NULL
      )
      UPDATE requests SET request_index = (SELECT position FROM numbered WHERE numbered.id = requests.id)
      WHERE id IN (SELECT id FROM numbered);
      CREATE UNIQUE INDEX IF NOT EXISTS requests_tool_identity
      ON requests (session_id, tool_call_id, request_index)
      WHERE measurement_kind = 'tool' AND tool_call_id IS NOT NULL AND request_index IS NOT NULL;
    `)
    db.exec(`CREATE TABLE IF NOT EXISTS monitor_migrations (name TEXT PRIMARY KEY); BEGIN IMMEDIATE;`)
    const migration = db.prepare('INSERT OR IGNORE INTO monitor_migrations (name) VALUES (?)').run('remove-legacy-shell-command-v1')
    if (migration.changes > 0) {
      db.exec(`UPDATE requests SET details = json_remove(details, '$.shellCommand')
        WHERE json_valid(details) AND json_type(details, '$.shellCommand') IS NOT NULL;`)
    }
    db.exec('COMMIT')
  } catch (error) {
    db.close()
    throw error
  }

  const insert = db.prepare(`INSERT INTO requests (
    started_at, session_id, provider, model, turn, step, attempt, method, origin, path,
    status, outcome, duration_ms, first_byte_ms, source, measurement_kind, protocol_outcome, tool_call_id, request_index, details
  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (session_id, tool_call_id, request_index)
    WHERE measurement_kind = 'tool' AND tool_call_id IS NOT NULL AND request_index IS NOT NULL
    DO NOTHING`)
  const detail = db.prepare(`SELECT ${rowFields}, details FROM requests WHERE id = ?`)
  const scopes = [false, true].map(scoped => {
    const where = `started_at >= ? AND started_at <= ?${scoped ? ' AND session_id = ?' : ''}`
    return {
      page: db.prepare(`SELECT ${rowFields} FROM requests WHERE ${where}
        AND (started_at, id) < (?, ?)
        ORDER BY started_at DESC, id DESC LIMIT ${PAGE_SIZE + 1}`),
      totals: db.prepare(`SELECT count(*) AS requests, coalesce(sum(outcome = 'failed'), 0) AS failures,
        coalesce(sum(outcome = 'cancelled'), 0) AS cancellations, coalesce(sum(coalesce(attempt > 1, 0)), 0) AS retries
        FROM requests WHERE ${where}`),
      stats: db.prepare(`SELECT method, origin, path, measurement_kind AS measurementKind, count(*) AS requests,
        sum(outcome = 'failed') AS failures, sum(outcome = 'cancelled') AS cancellations,
        sum(coalesce(attempt > 1, 0)) AS retries, avg(duration_ms) AS averageRtMs,
        avg(first_byte_ms) AS averageFirstByteMs, count(duration_ms) AS completed
        FROM requests WHERE ${where}
        GROUP BY method, origin, path, measurement_kind ORDER BY requests DESC, method, origin, path, measurement_kind LIMIT ${ENDPOINT_PAGE_SIZE + 1}`),
    }
  })
  let closed = false

  return {
    record(row) {
      if (closed) return
      insert.run(row.time, row.sessionId, row.provider, row.model, row.turn, row.step, row.attempt,
        row.method, row.origin, row.path, row.status, row.outcome,
        row.durationMs, row.firstByteMs, row.source ?? 'model_fetch', row.measurementKind ?? 'http',
        row.protocolOutcome ?? null, row.toolCallId ?? null, row.requestIndex ?? null, JSON.stringify(row.details))
    },
    list({ since, until, sessionId, before }) {
      const query = scopes[sessionId == null ? 0 : 1]
      const scope = sessionId == null ? [since, until] : [since, until, sessionId]
      db.exec('BEGIN')
      try {
        const rows = query.page.all(...scope, before?.time ?? until, before?.id ?? Number.MAX_SAFE_INTEGER)
        const endpoints = query.stats.all(...scope)
        const totals = query.totals.get(...scope)
        const endpointsTruncated = endpoints.length > ENDPOINT_PAGE_SIZE
        if (endpointsTruncated) endpoints.pop()
        const hasMore = rows.length > PAGE_SIZE
        if (hasMore) rows.pop()
        const last = rows.at(-1)
        db.exec('COMMIT')
        return { rows, endpoints, endpointsTruncated, totals, next: hasMore ? { time: last.time, id: last.id } : null }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    detail(id) {
      const row = detail.get(id)
      if (!row) return null
      const { details, ...summary } = row
      return { ...summary, ...JSON.parse(details) }
    },
    purge({ before, bodiesOnly = false } = {}) {
      if (!Number.isInteger(before) || before < 0) return { deleted: 0, updated: 0 }
      db.exec('BEGIN')
      try {
        if (bodiesOnly) {
          const result = db.prepare(`UPDATE requests SET details = json_set(details,
            '$.requestBody', json('{"text":null,"truncated":false,"omitted":false}'),
            '$.responseBody', json('{"text":null,"truncated":false,"omitted":false}'),
            '$.shellCommand', null)
            WHERE started_at < ?`).run(before)
          db.exec('COMMIT')
          return { deleted: 0, updated: Number(result.changes) }
        }
        const result = db.prepare('DELETE FROM requests WHERE started_at < ?').run(before)
        db.exec('COMMIT')
        return { deleted: Number(result.changes), updated: 0 }
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    },
    close() {
      if (closed) return
      closed = true
      db.close()
    },
  }
}
