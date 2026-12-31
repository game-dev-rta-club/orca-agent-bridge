import { execFile } from 'node:child_process'
import { debuglog } from 'node:util'
import { repository } from '../bridge/scope.mjs'

// These failures also invalidate a scan during optional enrichment.
export class AccountMismatch extends Error {}
export class RateLimited extends Error {
  constructor(retryAfterMs = 0) {
    super('GitHub rate limited')
    this.code = 'GITHUB_RATE_LIMIT'
    this.retryAfterMs = retryAfterMs
  }
}

export function backoffMs(error, failures) {
  return Math.max(error.retryAfterMs || 0, 60_000 * 2 ** Math.min(5, failures))
}

// gh --include prints the response headers even on HTTP errors. Do not
// search successful response bodies (which contain untrusted PR text).
export function readResponse(output, failed, stderr = '', now = Date.now()) {
  const match = /^HTTP\/\S+ (\d{3})[^\n]*\n((?:[^\r\n]+\r?\n)*)\r?\n/.exec(output)
  const body = match ? output.slice(match[0].length) : output
  const headers = new Map((match?.[2] ?? '').split(/\r?\n/).map(line => {
    const i = line.indexOf(':')
    return [line.slice(0,i).toLowerCase(),line.slice(i+1).trim()]
  }))
  const status = Number(match?.[1])
  const retry = headers.get('retry-after')
  const exhausted = headers.get('x-ratelimit-remaining') === '0'
  let response
  if (failed) {
    try { response = JSON.parse(body) } catch { /* transport failure */ }
  }
  const throttled = /rate[ _-]?limit|throttl|HTTP 429|abuse detection/i
  if (status === 429 || ((failed || status >= 400) && (retry || exhausted ||
      throttled.test(stderr) || (status === 403 && throttled.test(body)) ||
      (Array.isArray(response?.errors) && response.errors.some(e => e?.type === 'RATE_LIMITED'))))) {
    const after = /^\d+$/.test(retry) ? Number(retry)*1000 : Date.parse(retry) - now
    const reset = exhausted ? Number(headers.get('x-ratelimit-reset'))*1000 - now : 0
    const limit = new RateLimited(Math.max(0, Number.isSafeInteger(after) ? after : 0, Number.isSafeInteger(reset) ? reset : 0))
    limit.rejected = rejected(response)
    throw limit
  }
  return body
}

export class ValidationError extends Error {}
export class CommentError extends Error {
  constructor(code, message) {
    super(message)
    this.code = code
  }
}

export function check(ok, message = 'Incomplete or invalid GitHub response') {
  if (!ok) throw new ValidationError(message)
}

export function string(value) {
  check(typeof value === 'string')
  return value
}

export function id(value) {
  check(/^[A-Za-z0-9_+/=:.-]{1,512}$/.test(string(value)))
  return value
}

export function repoKey(value) {
  check(repository.test(string(value)), 'Invalid repository name')
  return value.toLowerCase()
}

export function prNumber(value) {
  check(Number.isInteger(value) && value > 0 && value <= 2147483647, 'Invalid PR number')
  return value
}

export function login(value) {
  check(/^[a-z0-9][a-z0-9_.-]{0,99}(?:\[bot\])?$/i.test(string(value)), 'Invalid GitHub login')
  return value
}

export function iso(value) {
  const date = new Date(string(value))
  check(/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value)
    && Number.isFinite(date.valueOf()) && date.toISOString().slice(0, 19) === value.slice(0, 19),
  'Invalid UTC timestamp')
  return date.toISOString()
}

// Keep even very long request values, private text and cursors off the command line.
// No shell, interactive prompts, debug traces, or inherited host selection.
export function gh(argv, input, override) {
  // Node's child_process debug channel includes environment values.
  if ((override || argv[0] === 'auth') && debuglog('child_process').enabled) {
    throw new Error('Unsafe child process tracing')
  }
  return new Promise((resolve, reject) => {
    const env = { ...process.env, GH_PROMPT_DISABLED: '1' }
    delete env.GH_DEBUG
    delete env.GH_FORCE_TTY
    if (override || argv[0] === 'auth') {
      delete env.GH_REFRESH_LOG_PATH
      env.GH_TELEMETRY = 'false'
    }
    if (override) {
      env.GH_TOKEN = override.GH_TOKEN
      delete env.GITHUB_TOKEN
    }
    const args = argv[0] === 'api' ? [...argv, '--include'] : argv
    const child = execFile('gh', args, {
      env, shell: false, timeout: 60_000, maxBuffer: argv[0] === 'auth' ? 8192 : 32 * 1024 * 1024,
    }, (error, stdout, stderr) => {
      if (argv[0] === 'api') {
        try { stdout = readResponse(stdout, Boolean(error), stderr) }
        catch (limit) { return reject(limit) }
      }
      if (error) {
        // gh exits nonzero even for HTTP 200 with GraphQL errors.
        // Preserve only definite rejections, never return partial success.
        if (override && error.code === 1 && !error.killed) {
          if (!stdout && stderr.startsWith('GitHub Agent Bridge [GITHUB_NOT_SENT]: ')) {
            return reject(new CommentError('GITHUB_NOT_SENT', 'Local guard blocked the request'))
          }
          try {
            if (rejected(JSON.parse(stdout))) return resolve(stdout)
          } catch { /* unstructured failure */ }
        }
        reject(new Error('gh failed'))
      } else resolve(stdout)
    })
    child.stdin.on('error', reject)
    child.stdin.end(input)
  })
}

// A lost reply, partial mutation result or resolver error may follow a write.
// Only classify a denial when the response rules out comment creation.
function rejected(response) {
  if (!response || typeof response !== 'object' || response.data?.addComment != null) return false
  const noData = !Object.hasOwn(response, 'data')
  if (response.status !== undefined) {
    return noData && ['401', '403', '404', '422', '429', 401, 403, 404, 422, 429].includes(response.status)
  }
  const errors = response.errors
  if (!Array.isArray(errors) || !errors.length) return false
  return errors.every(error => {
    if (!error || typeof error !== 'object') return false
    if (error.path != null && !(Array.isArray(error.path) && error.path.length === 1
      && error.path[0] === 'addComment')) return false
    // GraphQL request errors omit data. Execution errors normally include it.
    if (noData && !error.path && !error.type && !error.extensions && typeof error.message === 'string') return true
    return ['FORBIDDEN', 'UNAUTHORIZED', 'NOT_FOUND', 'RATE_LIMITED', 'BAD_USER_INPUT'].includes(error.type)
  })
}

// Hold the selected credential for one post only. No global environment changes,
// credential arguments, file writes or calls to the real gh from an injected run.
export async function pinCredential(run) {
  async function selected() {
    try {
      const output = await run(['auth', 'token', '--hostname', 'github.com'], '')
      const token = string(output).replace(/\r?\n$/, '')
      if (/^[A-Za-z0-9._~+\/-]{1,4096}={0,2}$/.test(token)) return token
    } catch { /* discard all credential output and transport errors */ }
    throw new Error('Cannot verify selected GitHub credential')
  }
  const token = await selected()
  return {
    run: (argv, input) => run(argv, input, { GH_TOKEN: token }),
    async verify() {
      check(await selected() === token, 'GitHub authentication changed during comment preflight')
    },
  }
}

export async function writeSession(run = gh, account) {
  const bound = await pinCredential(run)
  return { request:createApi(bound.run,account), verify:bound.verify }
}

export function createApi(run = gh, account) {
  let expected = account === undefined ? null : login(account).toLowerCase()
  return async function request(query, variables = {}) {
    let response
    try {
      const output = await run(['api', 'graphql', '--hostname', 'github.com', '--input', '-'],
        JSON.stringify({ query, variables }))
      response = JSON.parse(output)
    } catch (error) {
      // Never propagate process errors, which can include stderr and private data.
      if (error instanceof CommentError && error.code === 'GITHUB_NOT_SENT')
        throw new CommentError('GITHUB_NOT_SENT','Local guard blocked the request')
      if (error instanceof RateLimited) {
        if (query.startsWith('mutation') && error.rejected)
          throw new CommentError('GITHUB_REJECTED', 'GitHub rejected the comment')
        throw error
      }
      if (/rate.limit|throttl|HTTP 429/i.test(error?.message)) throw new RateLimited()
      throw new Error('GitHub request failed. Check gh authentication, access and availability.')
    }
    check(response && typeof response === 'object')
    if (query.startsWith('mutation') && rejected(response)) {
      throw new CommentError('GITHUB_REJECTED', 'GitHub rejected the comment')
    }
    // A partial CI response can still reveal that gh switched accounts.
    if (query.startsWith('query') && response.data?.viewer?.login != null) {
      const actual = login(response.data.viewer.login).toLowerCase()
      expected ??= actual
      if (expected !== actual) throw new AccountMismatch('Unexpected GitHub account')
    }
    if (response.errors !== undefined) {
      check(Array.isArray(response.errors))
      if (response.errors.some(e => e?.type === 'RATE_LIMITED')) throw new RateLimited()
      check(!response.errors.length, 'GitHub returned errors or partial data. Check repository access.')
    }
    check(response.data && typeof response.data === 'object')
    if (query.startsWith('query') && !response.data.viewer?.login) {
      throw new AccountMismatch('Cannot verify GitHub account')
    }
    return response.data
  }
}

export const page = 'totalCount pageInfo { hasNextPage endCursor }'

// Count unique nodes, not pages. Refuse a truncated, drifting or stalled walk.
// Discovery can stop deliberately once it has crossed the lower time bound.
export async function* pages(first, next, key = node => id(node.id)) {
  const count = first?.totalCount
  check(Number.isSafeInteger(count) && count >= 0)
  const seen = new Map()
  const cursors = new Set()
  let connection = first
  while (true) {
    check(connection?.totalCount === count && Array.isArray(connection.nodes))
    const { hasNextPage, endCursor } = connection.pageInfo ?? {}
    check(typeof hasNextPage === 'boolean')
    const before = seen.size
    for (const node of connection.nodes) {
      check(node && typeof node === 'object')
      const k = key(node)
      if (seen.has(k)) {
        check(JSON.stringify(seen.get(k)) === JSON.stringify(node), 'GitHub changed during pagination')
        continue
      }
      seen.set(k, node)
      check(seen.size <= count)
      yield node
    }
    if (!hasNextPage) {
      check(seen.size === count, 'Truncated GitHub connection')
      return
    }
    check(seen.size > before && seen.size < count && typeof endCursor === 'string'
      && endCursor.length > 0 && endCursor.length <= 4096 && !cursors.has(endCursor),
    'Invalid GitHub pagination cursor')
    cursors.add(endCursor)
    connection = await next(endCursor)
  }
}

export function matchRepository(repository, repo, expected) {
  id(repository?.id)
  check(repoKey(repository?.nameWithOwner) === repoKey(repo), 'Unexpected GitHub repository')
  check(['READ', 'TRIAGE', 'WRITE', 'MAINTAIN', 'ADMIN'].includes(repository.viewerPermission),
    'GitHub repository access could not be verified')
  if (expected) {
    check(expected.id === repository.id && expected.viewerPermission === repository.viewerPermission,
      'GitHub repository identity or permission changed')
  }
  return repository
}
