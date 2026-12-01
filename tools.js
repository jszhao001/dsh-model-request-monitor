import { emptyBody } from './privacy.js'

// Tokenize quotes and separators without executing the command or expanding variables.
function shellTokens(command) {
  return Array.from(command.matchAll(/'(?:[^']*)'|"(?:\\.|[^"\\])*"|\\[\s\S]|[;&|\n]|[^\s'"\\;&|]+/g), match => ({
    text: match[0],
    start: match.index,
    end: match.index + match[0].length,
  })).reduce((tokens, token) => {
    const previous = tokens.at(-1)
    if (previous && previous.end === token.start && !/^[;&|\n]$/.test(previous.text) && !/^[;&|\n]$/.test(token.text)) {
      previous.text += token.text
      previous.end = token.end
    } else tokens.push(token)
    return tokens
  }, [])
}

function shellToken(value) {
  return value.replace(/'([^']*)'|"((?:\\.|[^"\\])*)"|\\([\s\S])/g,
    (_, single, double, escaped) => single ?? (double === undefined ? escaped : double.replace(/\\(["\\$`])/g, '$1')))
}

function parseCurlCommand(tokens) {
  let method = ''
  let url = ''
  let head = false
  const headers = []
  const bodies = []
  const bodyOptions = ['-d', '--data', '--data-raw', '--data-binary', '--data-urlencode', '--json']
  const valueOptions = ['-X', '--request', '-H', '--header', '--url', ...bodyOptions,
    '-u', '--user', '-o', '--output', '-m', '--max-time', '--connect-timeout']
  for (let index = 0; index < tokens.length; index++) {
    let token = shellToken(tokens[index].text)
    let value
    const equal = token.indexOf('=')
    if (token.startsWith('--') && equal > 0) {
      value = token.slice(equal + 1)
      token = token.slice(0, equal)
    } else if (/^-[XHd].+/.test(token)) {
      value = token.slice(2)
      token = token.slice(0, 2)
    }
    if (valueOptions.includes(token)) value ??= shellToken(tokens[++index]?.text ?? '')
    if (token === '-X' || token === '--request') method = value.toUpperCase()
    else if (token === '-I' || token === '--head') head = true
    else if (token === '-H' || token === '--header') {
      const split = value.indexOf(':')
      if (split > 0) headers.push([value.slice(0, split).trim(), value.slice(split + 1).trim()])
    } else if (bodyOptions.includes(token)) {
      // @file bodies are unavailable in tool telemetry. Never read arbitrary local files.
      bodies.push({ value, omitted: token !== '--data-raw' && value.startsWith('@') })
    } else if (token === '--url') url = value
    else if (/^https?:\/\//.test(token)) url = token
  }
  if (!url) return null
  try {
    const parsed = new URL(url)
    if (!['http:', 'https:'].includes(parsed.protocol)) return null
    const omitted = bodies.some(body => body.omitted)
    return {
      method: method || (head ? 'HEAD' : bodies.length ? 'POST' : 'GET'),
      origin: parsed.host, path: parsed.pathname, url: parsed.toString(),
      requestHeaders: headers,
      requestBody: bodies.length ? { text: omitted ? null : bodies.map(body => body.value).join('&'), truncated: false, omitted } : emptyBody(),
      responseHeaders: [], responseBody: emptyBody(), transportError: null,
      // Presence signals the policy layer to reconstruct a sanitized command.
      shellCommand: true,
    }
  } catch {
    return null
  }
}

export function extractCurlRequests(command) {
  const tokens = shellTokens(command.replace(/\\\r?\n/g, ''))
  const requests = []
  for (let index = 0; index < tokens.length; index++) {
    if (shellToken(tokens[index].text) !== 'curl') continue
    const start = index + 1
    while (index + 1 < tokens.length && !/^[;&|\n]$/.test(tokens[index + 1].text)) index++
    const request = parseCurlCommand(tokens.slice(start, index + 1))
    if (request) requests.push(request)
  }
  return requests
}

export function extractToolRequests(tool, args, rawArguments = JSON.stringify(args)) {
  if (tool === 'web_fetch' && typeof args?.url === 'string') {
    try {
      const parsed = new URL(args.url)
      if (!['http:', 'https:'].includes(parsed.protocol)) return []
      return [{
        method: 'GET', origin: parsed.host, path: parsed.pathname, url: parsed.toString(),
        requestHeaders: [], requestBody: { text: rawArguments, truncated: false, omitted: false },
        responseHeaders: [], responseBody: emptyBody(), transportError: null,
      }]
    } catch {
      return []
    }
  }
  if (tool === 'bash' && typeof args?.command === 'string') return extractCurlRequests(args.command)
  return []
}
