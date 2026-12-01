import { bodyPreview, cleanHeaders, emptyBody, redactText, sanitizeUrlParts, withoutBodies } from './privacy.js'

export const DEFAULT_POLICY = Object.freeze({
  cacheBodies: false,
  cacheToolBodies: false,
  bodyLimitBytes: 256 * 1024,
  retentionDays: 7,
})

export function normalizePolicy(config = {}) {
  const read = key => typeof config[key]?.get === 'function' ? config[key].get() : config[key]
  const bodyLimit = Number(read('bodyLimitBytes'))
  const retention = Number(read('retentionDays'))
  return {
    cacheBodies: read('cacheBodies') === true,
    cacheToolBodies: read('cacheToolBodies') === true,
    bodyLimitBytes: Number.isInteger(bodyLimit) && bodyLimit >= 1024 && bodyLimit <= 4 * 1024 * 1024
      ? bodyLimit
      : DEFAULT_POLICY.bodyLimitBytes,
    retentionDays: Number.isInteger(retention) && retention >= 0 && retention <= 365
      ? retention
      : DEFAULT_POLICY.retentionDays,
  }
}

export function sanitizeRecord(row, policy = DEFAULT_POLICY, { tool = false } = {}) {
  const allowBodies = tool ? policy.cacheBodies && policy.cacheToolBodies : policy.cacheBodies
  const fallbackUrl = `https://${row.origin}${row.path}`
  const endpoint = sanitizeUrlParts(row.details?.url ?? row.url ?? fallbackUrl)
    ?? sanitizeUrlParts(fallbackUrl)
    ?? { origin: '', path: '/', url: '', parameters: [] }
  let details = {
    ...row.details,
    url: endpoint.url,
    parameters: endpoint.parameters,
    requestHeaders: cleanHeaders(row.details?.requestHeaders ?? []),
    responseHeaders: cleanHeaders(row.details?.responseHeaders ?? []),
    responseUrl: row.details?.responseUrl ? sanitizeUrlParts(row.details.responseUrl)?.url : undefined,
    shellCommand: undefined,
    transportError: row.details?.transportError ? redactText(row.details.transportError) : null,
  }
  if (!allowBodies) {
    details = withoutBodies(details)
  } else {
    const requestType = details.requestHeaders.find(([key]) => key.toLowerCase() === 'content-type')?.[1] ?? 'text/plain'
    const requestBody = details.requestBody?.text
      ? bodyPreview(details.requestBody.text, requestType, details.requestBody.truncated === true, policy.bodyLimitBytes)
      : { ...emptyBody(), ...details.requestBody }
    const responseBody = details.responseBody?.text
      ? bodyPreview(details.responseBody.text, 'text/plain', details.responseBody.truncated === true, policy.bodyLimitBytes)
      : { ...emptyBody(), ...details.responseBody }
    details = { ...details, requestBody, responseBody }
    if (row.details?.shellCommand) {
      const quote = value => "'" + String(value).replaceAll("'", "'\"'\"'") + "'"
      const command = ['curl', '-X', quote(row.method), quote(endpoint.url)]
      for (const [key, value] of details.requestHeaders) command.push('-H', quote(`${key}: ${value}`))
      if (requestBody.text !== null) command.push('--data-raw', quote(requestBody.text))
      details.shellCommand = command.join(' ')
    }
  }
  return { ...row, ...(row.url !== undefined ? { url: endpoint.url } : {}), origin: endpoint.origin, path: endpoint.path, details }
}
