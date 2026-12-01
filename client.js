window.__ModuleLoader__.load({
  id: 'dsh-model-request-monitor',
  factory(require) {
    const { createElement: h, Fragment, useEffect, useState } = require('react')
    const zh = navigator.language?.startsWith('zh')
    const copy = zh ? {
      title: '模型请求', live: 'HTTP 请求', history: '会话步骤', profileTitle: '模型请求汇总',
      window: '时间范围', summary: '接口统计', requestCount: '请求', failures: '失败',
      retries: '重试', cancellations: '取消', loading: '正在读取…', empty: '这个时间范围内没有记录。',
      unavailable: 'HTTP 采集暂不可用。', captureError: '有记录采集失败，当前统计可能不完整。',
      loadError: '读取失败', previous: '上一页', next: '下一页', refresh: '刷新到最新', previousPage: '第', page: '页',
      interface: '接口 / 类型', avgRt: '平均 RT', samples: 'RT 样本', avgFirstByte: '平均首包',
      timing: 'RT 从发出请求到收完响应。取消和断流没有完整 RT。',
      legacy: '会话日志里的模型步骤。≈ 表示耗时含步骤准备，重试耗时从首条流事件起算。',
      time: '时间', model: '模型 / 提供方', attempt: '轮次 / 步骤 / 尝试', outcome: '结果', http: 'HTTP',
      rt: 'RT', error: '错误码', details: '详情', hide: '收起',
      url: '请求 URL', responseUrl: '最终响应 URL', query: 'URL 参数', requestHeaders: '请求头', requestBody: '请求体',
      responseHeaders: '响应头', responseBody: '响应体', events: '流式响应事件', transportError: '传输错误',
      truncated: '正文较长或响应中断，此处展示已记录的片段。', omitted: '此格式或大小的正文无法展示。',
      outcomes: { success: '成功', failed: '失败', cancelled: '取消', unknown: '未知' },
    } : {
      title: 'Model requests', live: 'HTTP requests', history: 'Session steps', profileTitle: 'Model request overview',
      window: 'Time range', summary: 'Endpoint statistics', requestCount: 'Requests', failures: 'Failed',
      retries: 'Retries', cancellations: 'Cancelled', loading: 'Loading…', empty: 'No records in this time range.',
      unavailable: 'HTTP capture is unavailable.', captureError: 'Some records could not be captured.',
      loadError: 'Could not load', previous: 'Previous', next: 'Next', refresh: 'Back to latest', previousPage: 'Page', page: '',
      interface: 'Endpoint / type', avgRt: 'Mean RT', samples: 'RT samples', avgFirstByte: 'Mean first byte',
      timing: 'RT runs from dispatch through the end of the response. Cancelled and interrupted streams have no complete RT.',
      legacy: 'Model steps from the session log. ≈ includes step preparation. Retry timings start at the first recorded stream event.',
      time: 'Time', model: 'Model / provider', attempt: 'Turn / step / attempt', outcome: 'Outcome', http: 'HTTP',
      rt: 'RT', error: 'Error code', details: 'Details', hide: 'Hide',
      url: 'Request URL', responseUrl: 'Final response URL', query: 'URL parameters', requestHeaders: 'Request headers', requestBody: 'Request body',
      responseHeaders: 'Response headers', responseBody: 'Response body', events: 'Streaming response events', transportError: 'Transport error',
      truncated: 'The body is long or interrupted. Showing the recorded portion.', omitted: 'This body format or size cannot be displayed.',
      outcomes: { success: 'Success', failed: 'Failed', cancelled: 'Cancelled', unknown: 'Unknown' },
    }
    const windows = [[1, 'Last 1m', '近 1 分钟'], [5, 'Last 5m', '近 5 分钟'], [10, 'Last 10m', '近 10 分钟'], [60, 'Last 1h', '近 1 小时'], [180, 'Last 3h', '近 3 小时'], [0, 'All time', '全部时间']]
    const timeFormat = new Intl.DateTimeFormat(navigator.language, {
      month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    })
    const styles = `
.dsh-model-monitor { box-sizing: border-box; height: 100%; overflow: auto; padding: 20px 24px 96px; color: var(--dsw-text-primary, currentColor); font-size: 13px; }
.dsh-model-monitor h2, .dsh-model-monitor h3 { margin: 0; font-weight: 650; }
.dsh-model-monitor h2 { font-size: 18px; }
.dsh-model-monitor h3 { margin: 18px 0 6px; font-size: 14px; }
.dsh-model-monitor p { margin: 0; }
.dsh-model-monitor .monitor-top, .dsh-model-monitor .monitor-toolbar, .dsh-model-monitor .monitor-pager { display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; }
.dsh-model-monitor .monitor-top { margin-bottom: 14px; justify-content: space-between; }
.dsh-model-monitor .monitor-toolbar { margin-bottom: 10px; }
.dsh-model-monitor .monitor-toolbar label { display: inline-flex; align-items: center; gap: 6px; }
.dsh-model-monitor button, .dsh-model-monitor select { border: 1px solid color-mix(in srgb, currentColor 18%, transparent); color: inherit; background: transparent; border-radius: 6px; padding: 5px 8px; font: inherit; }
.dsh-model-monitor option { background: var(--dsw-bg-primary, Canvas); color: var(--dsw-text-primary, CanvasText); }
.dsh-model-monitor button { cursor: pointer; }
.dsh-model-monitor button[aria-pressed="true"], .dsh-model-monitor button[aria-expanded="true"] { background: color-mix(in srgb, currentColor 10%, transparent); }
.dsh-model-monitor button:disabled { opacity: .45; cursor: default; }
.dsh-model-monitor .monitor-stats { display: flex; flex-wrap: wrap; gap: 10px 20px; margin: 14px 0; color: var(--dsw-text-secondary, currentColor); }
.dsh-model-monitor .monitor-stats strong { margin-inline-start: 6px; font-variant-numeric: tabular-nums; }
.dsh-model-monitor .monitor-note { margin: 8px 0; opacity: .7; font-size: 12px; }
.dsh-model-monitor .monitor-scroll { overflow-x: auto; }
.dsh-model-monitor table { width: 100%; min-width: 640px; border-collapse: collapse; text-align: start; font-variant-numeric: tabular-nums; }
.dsh-model-monitor th, .dsh-model-monitor td { padding: 8px 9px; border-bottom: 1px solid color-mix(in srgb, currentColor 14%, transparent); text-align: start; vertical-align: top; }
.dsh-model-monitor th { font-size: 12px; font-weight: 600; white-space: nowrap; }
.dsh-model-monitor .monitor-nowrap { white-space: nowrap; }
.dsh-model-monitor .monitor-route { min-width: 110px; max-width: 250px; overflow-wrap: anywhere; }
.dsh-model-monitor .monitor-endpoint { min-width: 155px; max-width: 400px; overflow-wrap: anywhere; }
.dsh-model-monitor .monitor-provider { display: block; opacity: .65; font-size: 11px; }
.dsh-model-monitor [data-outcome="success"] { color: var(--dsw-text-success, light-dark(#137052, #70caaa)); }
.dsh-model-monitor [data-outcome="failed"], .dsh-model-monitor [role="alert"] { color: var(--dsw-text-danger, light-dark(#b52735, #ff8994)); }
.dsh-model-monitor .monitor-empty { padding: 12px 0; opacity: .7; }
.dsh-model-monitor .monitor-pager { margin-top: 12px; }
.dsh-model-monitor .monitor-detail { max-width: min(100%, 1000px); padding: 6px 4px 14px; }
.dsh-model-monitor .monitor-detail p { margin-bottom: 8px; overflow-wrap: anywhere; }
.dsh-model-monitor .monitor-detail pre { max-height: 230px; overflow: auto; margin: 5px 0 12px; padding: 9px; background: color-mix(in srgb, currentColor 5%, transparent); border-radius: 5px; white-space: pre-wrap; overflow-wrap: anywhere; }
`

    function formatDuration(ms) {
      if (ms == null) return '—'
      return ms >= 1000 ? `${(ms / 1000).toFixed(2)} s` : `${Math.round(ms)} ms`
    }

    function endpointLabel(row) {
      return `${row.method} ${row.origin}${row.path}`
    }

    function tableHead(columns) {
      return h('thead', null, h('tr', null, columns.map(label => h('th', { key: label, scope: 'col' }, label))))
    }

    function DataBlock({ label, body }) {
      let content = body?.text ?? '—'
      if (body?.text) {
        try { content = JSON.stringify(JSON.parse(body.text), null, 2) } catch { /* text or SSE */ }
      }
      return h(Fragment, null, h('strong', null, label),
        h('pre', null, body?.omitted ? copy.omitted : content),
        body?.truncated && h('p', { className: 'monitor-note' }, copy.truncated))
    }

    function Detail({ id, query }) {
      const [detail, setDetail] = useState(null)
      const [error, setError] = useState(false)
      useEffect(() => {
        const controller = new AbortController()
        query({ mode: 'detail', id }, controller.signal).then(value => {
          if (!controller.signal.aborted) setDetail(value)
        }).catch(() => {
          if (!controller.signal.aborted) setError(true)
        })
        return () => controller.abort()
      }, [id, query])
      if (error) return h('p', { role: 'alert' }, copy.loadError)
      if (!detail) return h('p', { role: 'status' }, copy.loading)
      const block = (label, entries) => h(DataBlock, { label, body: { text: JSON.stringify(entries) } })
      const isStream = (detail.responseHeaders ?? []).some(([key, value]) => key.toLowerCase() === 'content-type' && value.toLowerCase().includes('text/event-stream'))
      return h('div', { className: 'monitor-detail' },
        h('p', null, h('strong', null, `${copy.url} `), `${detail.method} ${detail.url}`),
        detail.responseUrl && h('p', null, h('strong', null, `${copy.responseUrl} `), detail.responseUrl),
        h('p', null, `HTTP ${detail.status ?? '—'} · ${copy.rt} ${formatDuration(detail.durationMs)}`),
        detail.transportError && h('p', null, `${copy.transportError} ${detail.transportError}`),
        block(copy.query, detail.parameters), block(copy.requestHeaders, detail.requestHeaders),
        h(DataBlock, { label: copy.requestBody, body: detail.requestBody }),
        block(copy.responseHeaders, detail.responseHeaders),
        h(DataBlock, { label: isStream ? copy.events : copy.responseBody, body: detail.responseBody }),
      )
    }

    function EndpointStats({ endpoints, truncated }) {
      if (!endpoints.length) return null
      return h('div', null, h('h3', null, copy.summary),
        h('p', { className: 'monitor-note' }, copy.timing),
        truncated && h('p', { className: 'monitor-note' }, zh ? '展示请求量最多的 100 个接口，顶部计数包含整个时间范围。' : 'Showing the 100 busiest endpoints. Totals cover the full time range.'),
        h('div', { className: 'monitor-scroll', tabIndex: 0 }, h('table', null,
          tableHead([copy.interface, copy.requestCount, copy.failures, copy.cancellations, copy.avgRt, copy.samples, copy.avgFirstByte]),
          h('tbody', null, endpoints.map(row => h('tr', { key: endpointLabel(row) + ':' + row.measurementKind },
            h('td', { className: 'monitor-endpoint' }, endpointLabel(row) + ' · ' + (row.measurementKind === 'tool' ? (zh ? '工具耗时' : 'Tool duration') : 'HTTP')),
            h('td', null, row.requests), h('td', null, row.failures), h('td', null, row.cancellations),
            h('td', { className: 'monitor-nowrap' }, formatDuration(row.averageRtMs)), h('td', null, row.completed),
            h('td', { className: 'monitor-nowrap' }, formatDuration(row.averageFirstByteMs)),
          ))),
        )),
      )
    }

    function RequestTable({ rows, history, query, expanded, setExpanded }) {
      const columns = [copy.time, copy.model, history ? copy.error : copy.interface, copy.attempt, copy.outcome, copy.http, copy.rt]
      if (!history) columns.push(copy.details)
      return h('div', { className: 'monitor-scroll', tabIndex: 0 }, h('table', null, tableHead(columns),
        h('tbody', null, rows.map(row => h(Fragment, { key: row.id ?? row.seq },
          h('tr', null,
            h('td', { className: 'monitor-nowrap' }, h('time', { dateTime: new Date(row.time).toISOString() }, timeFormat.format(row.time))),
            h('td', { className: 'monitor-route' }, row.model || '—', h('span', { className: 'monitor-provider' }, row.provider)),
            h('td', { className: 'monitor-endpoint' }, history ? row.errorCode ?? '—' : endpointLabel(row)),
            h('td', { className: 'monitor-nowrap' }, row.turn == null ? '—' : `${row.turn} / ${row.step} / ${row.attempt}`),
            h('td', { 'data-outcome': row.outcome }, copy.outcomes[row.outcome]),
            h('td', null, (history ? row.httpStatus : row.status) ?? '—'),
            h('td', { className: 'monitor-nowrap' }, `${row.timing === 'step' ? '≈ ' : ''}${formatDuration(row.durationMs)}`),
            !history && h('td', null, h('button', { type: 'button', 'aria-expanded': expanded === row.id,
              onClick: () => setExpanded(expanded === row.id ? null : row.id) }, expanded === row.id ? copy.hide : copy.details)),
          ),
          !history && expanded === row.id && h('tr', null, h('td', { colSpan: columns.length }, h(Detail, { id: row.id, query }))),
        ))),
      ))
    }

    function Dashboard({ sessionId, query, profile = false }) {
      const [mode, setMode] = useState('requests')
      const [minutes, setMinutes] = useState(60)
      const [pages, setPages] = useState([])
      const [data, setData] = useState(null)
      const [error, setError] = useState(null)
      const [expanded, setExpanded] = useState(null)
      const history = mode === 'history'
      const page = pages.at(-1)

      useEffect(() => {
        const controller = new AbortController()
        const selectedSession = history || !profile ? sessionId : null
        let pending = false
        setData(null)
        setError(null)
        async function load() {
          if (pending) return
          pending = true
          try {
            const options = { mode, minutes, sessionId: selectedSession, ...page }
            const value = await query(options, controller.signal)
            if (!controller.signal.aborted) {
              setData(value)
              setError(null)
            }
          } catch (error) {
            if (!controller.signal.aborted) setError(error.message)
          } finally {
            pending = false
          }
        }
        void load()
        const timer = page || history ? null : setInterval(load, 5000)
        return () => {
          if (timer !== null) clearInterval(timer)
          controller.abort()
        }
      }, [mode, minutes, sessionId, history, page, query, profile])

      function change(setter, value) {
        setter(value)
        setPages([])
        setData(null)
        setExpanded(null)
      }

      const totals = history ? [[copy.requestCount, data?.count], [copy.failures, data?.failures], [copy.retries, data?.retries]]
        : [[copy.requestCount, 'requests'], [copy.failures, 'failures'], [copy.retries, 'retries'], [copy.cancellations, 'cancellations']]
          .map(([label, key]) => [label, data?.totals?.[key] ?? data?.endpoints.reduce((sum, row) => sum + row[key], 0)])
      return h('section', { className: 'dsh-model-monitor', 'aria-label': profile ? copy.profileTitle : copy.title },
        h('style', null, styles),
        h('div', { className: 'monitor-top' }, h('h2', null, profile ? copy.profileTitle : copy.title),
          !profile && h('div', { className: 'monitor-toolbar' },
            h('button', { type: 'button', 'aria-pressed': !history, onClick: () => { if (history) change(setMode, 'requests') } }, copy.live),
            h('button', { type: 'button', 'aria-pressed': history, onClick: () => { if (!history) change(setMode, 'history') } }, copy.history))),
        h('div', { className: 'monitor-toolbar' },
          h('label', null, copy.window, h('select', { value: minutes, onChange: event => change(setMinutes, Number(event.target.value)) },
            windows.map(([value, en, cn]) => h('option', { key: value, value }, zh ? cn : en)))),
        ),
        error && h('p', { role: 'alert' }, `${copy.loadError} · ${error}`),
        !data && !error && h('p', { className: 'monitor-empty', role: 'status' }, copy.loading),
        data && h(Fragment, null,
          h('p', { className: 'monitor-stats' }, totals.map(([label, value]) => h('span', { key: label }, label, h('strong', null, value ?? 0)))),
          history && h('p', { className: 'monitor-note' }, copy.legacy),
          !history && !data.capturing && h('p', { role: 'alert' }, copy.unavailable),
          !history && data.capturing && data.captureErrors > 0 && h('p', { role: 'alert' }, copy.captureError),
          !history && h(EndpointStats, { endpoints: data.endpoints, truncated: data.endpointsTruncated }),
          data.rows.length ? h(Fragment, null,
            !history && h('h3', null, copy.live), h(RequestTable, { rows: data.rows, history, query, expanded, setExpanded }))
            : h('p', { className: 'monitor-empty' }, copy.empty),
          (page || data.next) && h('div', { className: 'monitor-pager' },
            h('button', { type: 'button', disabled: !page, onClick: () => { setPages(pages.slice(0, -1)); setExpanded(null) } }, copy.previous),
            h('span', null, `${copy.previousPage} ${pages.length + 1} ${copy.page}`),
            h('button', { type: 'button', disabled: !data.next, onClick: () => {
              setPages([...pages, { until: data.until, before: data.next }]); setExpanded(null)
            } }, copy.next),
            page && h('button', { type: 'button', onClick: () => { setPages([]); setExpanded(null) } }, copy.refresh),
          ),
        ),
      )
    }

    function ConfigCard({ settingsForm: form, query }) {
      const [state, setState] = useState(() => form.getSnapshot())
      const [pending, setPending] = useState(false)
      const [message, setMessage] = useState(null)
      const [failed, setFailed] = useState(false)
      useEffect(() => {
        setState(form.getSnapshot())
        return form.subscribe(() => setState(form.getSnapshot()))
      }, [form])
      const value = state.value ?? {}
      const writable = state.status === 'ready' && state.writable && !pending
      async function set(key, next) {
        setPending(true)
        setMessage(null)
        setFailed(false)
        try {
          const accepted = await form.set(key, next)
          if (!accepted) throw new Error(zh ? '保存失败，请重试。' : 'Save failed. Please retry.')
          setMessage(zh ? '已保存，对后续请求生效。' : 'Saved. Applies to subsequent requests.')
        } catch (error) {
          setFailed(true)
          setMessage(error.message)
        } finally { setPending(false) }
      }
      async function clearBodies() {
        setPending(true)
        setMessage(null)
        setFailed(false)
        try {
          const result = await query({ mode: 'purge', beforeMs: Date.now() + 1, bodiesOnly: true })
          setMessage(zh ? `已清理 ${result.updated} 条记录的正文。` : `Cleared bodies from ${result.updated} records.`)
        } catch (error) {
          setFailed(true)
          setMessage(error.message)
        } finally { setPending(false) }
      }
      return h('section', { className: 'dsh-model-monitor-config' },
        h('style', null, '.dsh-model-monitor-config label { display: flex; align-items: center; gap: 8px; margin: 12px 0; }'),
        h('p', null, zh ? '配置自动保存，对后续请求生效。正文缓存默认关闭，工具正文需要同时开启两个开关。保留天数为 0 时持续保留记录。' : 'Changes save automatically and apply to subsequent requests. Body caching is off by default. Tool bodies require both switches. Set retention to 0 to keep records indefinitely.'),
        state.status !== 'ready' && h('p', { role: 'status' }, zh ? '正在等待插件配置…' : 'Waiting for plugin configuration…'),
        h('label', null, h('input', { type: 'checkbox', disabled: !writable, checked: value.cacheBodies === true, onChange: e => void set('cacheBodies', e.target.checked) }), zh ? '缓存模型请求正文' : 'Cache model bodies'),
        h('label', null, h('input', { type: 'checkbox', disabled: !writable, checked: value.cacheToolBodies === true, onChange: e => void set('cacheToolBodies', e.target.checked) }), zh ? '缓存工具正文' : 'Cache tool bodies'),
        h('label', null, zh ? '正文上限（字节）' : 'Body limit (bytes)', h('input', { type: 'number', disabled: !writable, min: 1024, max: 4194304, step: 1024, value: value.bodyLimitBytes ?? 262144, onChange: e => { if (e.target.value && e.target.validity.valid) void set('bodyLimitBytes', Number(e.target.value)) } })),
        h('label', null, zh ? '保留天数' : 'Retention days', h('input', { type: 'number', disabled: !writable, min: 0, max: 365, step: 1, value: value.retentionDays ?? 7, onChange: e => { if (e.target.value && e.target.validity.valid) void set('retentionDays', Number(e.target.value)) } })),
        h('button', { type: 'button', disabled: pending, onClick: () => void clearBodies() }, zh ? '清理已保存正文' : 'Clear saved bodies'),
        message && h('p', { role: failed ? 'alert' : 'status' }, message),
      )
    }

    return {
      inject: ['slots', 'connection', 'configForms'],
      apply(ctx) {
        const query = async (options, signal) => {
          const result = await ctx.connection.rpc.call('/api', 'modelRequestMonitor/query', { args: { options } }, signal)
          if (!result.ok) throw new Error(result.error.message)
          if (result.value === null) throw new Error(copy.empty)
          return result.value
        }
        function RequestMonitor({ sessionId }) {
          return h(Dashboard, { key: sessionId, sessionId, query })
        }
        function ProfileMonitor() {
          return h(Dashboard, { sessionId: null, query, profile: true })
        }
        function MonitorIcon({ size = 18 }) {
          return h('svg', { width: size, height: size, viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor',
            strokeWidth: 1.8, strokeLinecap: 'round', strokeLinejoin: 'round', 'aria-hidden': 'true' },
            h('path', { d: 'M4 19V9m5 10V5m6 14v-7m5 7V3' }))
        }
        const form = ctx.configForms.get('model-request-monitor')
        ctx.effect(() => ctx.configForms.whileServed(['model-request-monitor'], () =>
          ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
            name: 'plugins.bundle.config', key: 'dsh-model-request-monitor', inject: () => ({ settingsForm: form, query }),
          }, ConfigCard))))
        ctx.slots.inject('main', () => ctx.slots.register({
          name: 'main', key: 'model-request-monitor',
        }, ProfileMonitor))
        ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
          name: 'sidebar.panellist', id: 'model-request-monitor', order: 30, label: () => copy.profileTitle,
        }, MonitorIcon))
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view', id: 'model-request-monitor', order: 20, label: () => copy.title,
          inject: sessionId => ({ sessionId }),
        }, RequestMonitor))
      },
    }
  },
})
