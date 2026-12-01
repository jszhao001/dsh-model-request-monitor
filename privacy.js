const REDACTED = '[REDACTED]'
const DEFAULT_BODY_LIMIT = 256 * 1024

function isSecret(name) {
  const key = String(name).toLowerCase().replace(/[^a-z0-9]/g, '')
  return /authorization|cookie|credential|password|passwd|apikey|secret|signature|sessionid/.test(key)
    || /^(key|sig|auth|token|session|jwt)$/.test(key)
    || /token$/.test(key)
}

export function redactText(text) {
  return String(text ?? '')
    .replace(/https?:\/\/[^\s"'<>]+/gi, raw => {
      try {
        const url = new URL(raw)
        url.username = ''
        url.password = ''
        for (const key of new Set(url.searchParams.keys())) {
          if (isSecret(key)) url.searchParams.set(key, REDACTED)
        }
        return url.toString()
      } catch { return raw }
    })
    .replace(/\b(?:Bearer|Basic)\s+[a-z0-9._~+/-]+=*|\b(?:sk-[a-z0-9_-]{8,}|gh[opusr]_[a-z0-9_]{8,}|github_pat_[a-z0-9_]{8,})/gi, REDACTED)
    .replace(/\b([a-z][a-z0-9_-]{1,40})(\s*[:=]\s*)("[^"\r\n]*"|'[^'\r\n]*'|[^\s,;&]+)(?=\s|[,;&]|$)/gi,
      (match, key, separator) => isSecret(key) ? `${key}${separator}${REDACTED}` : match)
}

export function redactJson(text) {
  return JSON.stringify(JSON.parse(text), (key, value) => {
    if (isSecret(key)) return REDACTED
    return typeof value === 'string' ? redactText(value) : value
  })
}

export function cleanHeaders(headers) {
  return Array.from(headers, ([key, value]) => [key, isSecret(key) ? REDACTED : redactText(value).slice(0, 2048)])
}

// Complete only recognized JSON tokens. Partial strings are discarded before
// JSON.parse and field-based redaction, including partially received secrets.
function completeJsonPrefix(text) {
  const token = /"(?:[^"\\\u0000-\u001f]|\\(?:["\\/bfnrt]|u[\da-fA-F]{4}))*"|[{}\[\]:,]|-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/y
  const frames = [{ kind: 'root', state: 'value' }]
  const output = []
  let position = 0
  while (position < text.length) {
    while (/\s/.test(text[position] ?? '') && position < text.length) position++
    token.lastIndex = position
    const match = token.exec(text)
    if (!match) break
    const value = match[0]
    const frame = frames.at(-1)
    if (frame.state === 'key' || frame.state === 'keyOrEnd') {
      if (value === '}' && frame.state === 'keyOrEnd') frames.pop()
      else if (value.startsWith('"')) frame.state = 'colon'
      else break
    } else if (frame.state === 'colon') {
      if (value !== ':') break
      frame.state = 'value'
    } else if (frame.state === 'commaOrEnd') {
      if (value === (frame.kind === 'object' ? '}' : ']')) frames.pop()
      else if (value === ',') frame.state = frame.kind === 'object' ? 'key' : 'value'
      else break
    } else if (frame.state === 'value' || frame.state === 'valueOrEnd') {
      if (value === ']' && frame.state === 'valueOrEnd') frames.pop()
      else {
        if (/^[}\]:,]$/.test(value)) break
        frame.state = frame.kind === 'root' ? 'done' : 'commaOrEnd'
        if (value === '{' || value === '[') {
          if (frames.length >= 100) return null
          frames.push({ kind: value === '{' ? 'object' : 'array', state: value === '{' ? 'keyOrEnd' : 'valueOrEnd' })
        }
      }
    } else break
    output.push(value)
    position = token.lastIndex
  }
  if (output.length === 0) return null
  while (frames.length > 1) {
    const frame = frames.pop()
    if (frame.state === 'colon') output.push(':', 'null')
    else if (frame.state === 'value') {
      if (frame.kind === 'array') output.pop()
      else output.push('null')
    } else if (frame.state === 'key') output.pop()
    output.push(frame.kind === 'object' ? '}' : ']')
  }
  return output.join('')
}

export function bodyPreview(text, type, truncated = false, limit = DEFAULT_BODY_LIMIT) {
  if (text === null || text === undefined) return { text: null, truncated, omitted: false }
  let clean
  if (type.includes('text/event-stream')) {
    const frames = text.split(/\r?\n\r?\n/)
    if (truncated) frames.pop()
    clean = frames.filter(Boolean).map(frame => frame.split(/\r?\n/).map(line => {
      if (!line.startsWith('data:')) return redactText(line)
      const data = line.slice(5).trim()
      if (data === '[DONE]') return 'data: [DONE]'
      try {
        return `data: ${redactJson(data)}`
      } catch {
        return 'data: [Non-JSON event data omitted]'
      }
    }).join('\n')).join('\n\n')
  } else if (type.includes('json') || /^\s*[{[]/.test(text)) {
    try {
      clean = redactJson(text)
    } catch {
      const prefix = truncated ? completeJsonPrefix(text) : null
      if (prefix === null) return { text: null, truncated, omitted: true }
      try { clean = redactJson(prefix) } catch {
        return { text: null, truncated, omitted: true }
      }
    }
  } else if (type.includes('application/x-www-form-urlencoded')) {
    clean = new URLSearchParams(Array.from(new URLSearchParams(text), ([key, value]) => [key, isSecret(key) ? REDACTED : redactText(value)])).toString()
  } else if (!type || type.startsWith('text/')) {
    clean = redactText(text)
  } else {
    return { text: null, truncated, omitted: true }
  }
  const bytes = Buffer.from(clean)
  return {
    text: bytes.subarray(0, limit).toString(),
    truncated: truncated || bytes.length > limit,
    omitted: false,
  }
}

export function sanitizeUrlParts(input) {
  let url
  try { url = new URL(input) } catch { return null }
  if (!['http:', 'https:'].includes(url.protocol)) return null
  url.username = ''
  url.password = ''
  url.hash = ''
  const parameters = Array.from(url.searchParams, ([key, value]) => [redactText(key), isSecret(key) ? REDACTED : redactText(value)])
  url.search = new URLSearchParams(parameters).toString()
  url.pathname = redactText(url.pathname)
  return { origin: url.host, path: url.pathname, url: url.toString(), parameters }
}

export function emptyBody() {
  return { text: null, truncated: false, omitted: false }
}

export function withoutBodies(details) {
  return {
    ...details,
    requestBody: emptyBody(),
    responseBody: emptyBody(),
    shellCommand: undefined,
  }
}
