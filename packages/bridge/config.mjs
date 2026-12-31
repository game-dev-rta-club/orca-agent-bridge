import { readFile, readdir, realpath, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { dirname, resolve } from 'node:path'
import { homedir } from 'node:os'
import { inScope, repository as repo } from './scope.mjs'

export { inScope }

export const defaultConfig = resolve(homedir(), '.config/github-agent-bridge/config.json')
export const defaultStateDir = resolve(homedir(), '.local/state/github-agent-bridge')
const login = /^[a-z0-9][a-z0-9_-]{0,99}$/i
const id = /^[a-z0-9][a-z0-9_.-]{0,127}$/i
const bot = /^(?:bot:|@)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,127}$/
const plain = x => x && typeof x === 'object' && !Array.isArray(x)
const matches = (value, regex) => typeof value === 'string' && regex.test(value)
export const lower = value => value.toLowerCase()

function check(condition) {
  if (!condition) throw Error('INVALID_CONFIG')
}
export function utc(value) {
  return matches(value, /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0,19) === value.slice(0,19)
}
function list(value, regex, empty = false) {
  check(Array.isArray(value) && (empty || value.length) && value.every(v => matches(v, regex)))
  return [...new Set(value.map(lower))]
}

export function validateRule(rule) {
  check(plain(rule) && matches(rule.id, id))
  check(Object.keys(rule).every(k =>
    ['id', 'contains', 'types', 'repos', 'authors', 'scope', 'bot', 'enabledAt',
      'notificationName', 'notificationDefaults', 'nextAction', 'enabled'].includes(k)))
  const r = {id: rule.id}
  if ('notificationDefaults' in rule) {
    check(rule.notificationDefaults === 'standard')
    r.notificationDefaults = rule.notificationDefaults
  }
  if ('enabled' in rule) {
    check(typeof rule.enabled === 'boolean')
    if (!rule.enabled) r.enabled = false
  }
  if ('enabledAt' in rule) {
    check(utc(rule.enabledAt))
    r.enabledAt = rule.enabledAt
  }
  if ('contains' in rule) {
    check(typeof rule.contains === 'string' && rule.contains.trim())
    r.contains = rule.contains
  }
  if ('types' in rule) r.types = list(rule.types, /^(comment|merge)$/)
  if ('repos' in rule) r.repos = list(rule.repos, repo)
  if ('authors' in rule) r.authors = list(rule.authors, /^[a-z0-9][a-z0-9_-]*(?:\[bot\])?$/i)
  if ('scope' in rule) {
    r.scope = list(rule.scope, /^(?:(?:org|user):[a-z0-9][a-z0-9_-]*|repo:[a-z0-9][a-z0-9_-]*\/[a-z0-9_.-]+)$/i)
  }
  if ('bot' in rule) {
    check(matches(rule.bot, bot))
    r.bot = rule.bot
  }
  for (const key of ['notificationName','nextAction']) {
    if (!(key in rule)) continue
    const value = key === 'nextAction' && typeof rule[key] === 'string' ? rule[key].replaceAll('\r\n','\n') : rule[key]
    check(typeof value === 'string' && value.trim() && value.length <= (key === 'notificationName' ? 80 : 2000)
      && !/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(key === 'nextAction' ? value.replaceAll('\n','') : value))
    r[key] = value.trim()
  }
  return r
}

export function normalize(config, { inboxBot } = {}) {
  check(plain(config) && matches(config.account, login) && matches(config.human, login))
  const c = {
    host: 'github.com', quietMinutes: 30, intervalSeconds: 20,
    reactOnReceipt: false, notifyAgent: false,
    // Existing installations predate the switches. Respect their configured
    // destinations, but do not opt a new installation in to either feature.
    inboxEnabled: config.inboxes === undefined ? !!inboxBot : !!config.inboxes?.length,
    collectionEnabled: !!config.rules?.length,
    rules: [], exclude: [], ...config,
    account: lower(config.account), human: lower(config.human),
    agents: list(config.agents, login, true),
  }
  check(c.host === 'github.com' && !c.agents.includes(c.human) && typeof c.notifyAgent === 'boolean')
  check(typeof c.reactOnReceipt === 'boolean' && typeof c.inboxEnabled === 'boolean' &&
    typeof c.collectionEnabled === 'boolean')
  if ('staleMinutes' in c) check(Number.isSafeInteger(c.staleMinutes) && c.staleMinutes >= 0 &&
    Number.isSafeInteger(c.staleMinutes * 60_000))
  if ('agentMarkers' in c) {
    const markers = c.agentMarkers
    check(plain(markers) && Object.keys(markers).every(k => ['authors', 'repos'].includes(k)))
    // The old list was part of the cursor key. Only the store needs it for migration.
    if ('repos' in markers) c.legacyMarkerRepos = list(markers.repos, repo)
    c.agentMarkers = {authors: list(markers.authors, login)}
    check(c.agentMarkers.authors.every(name => !c.agents.includes(name)))
  }
  for (const key of ['notifyAgentSince','scopeSince','reactionSince','collectionSince']) if (key in c) check(utc(c[key]))
  if ('scopeOrigin' in c) {
    check(plain(c.scopeOrigin) && Object.keys(c.scopeOrigin).every(k => ['include','exclude'].includes(k)))
    c.scopeOrigin = {
      ...(c.scopeOrigin.include !== undefined && {include:list(c.scopeOrigin.include,repo,true)}),
      exclude:list(c.scopeOrigin.exclude,repo,true)
    }
  }
  if ('repoSince' in c) {
    check(plain(c.repoSince))
    for (const [name,since] of Object.entries(c.repoSince))
      check(matches(name,repo) && lower(name) === name && (since === null || utc(since)))
  }
  if ('selectedRepos' in c) c.selectedRepos = list(c.selectedRepos, repo, true)
  if ('inboxes' in c) {
    check(Array.isArray(c.inboxes))
    c.inboxes = c.inboxes.map(entry => {
      check(plain(entry) && Object.keys(entry).every(k => ['human','bot','repos','mode'].includes(k)))
      check(matches(entry.human,login) && !c.agents.includes(lower(entry.human)) && matches(entry.bot,bot))
      if ('mode' in entry) check(entry.mode === 'direct' &&
        /^bot:[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(entry.bot))
      if ('repos' in entry) list(entry.repos,repo) // Validate legacy input, never use it for routing.
      return {human:lower(entry.human),bot:entry.bot,
        ...(entry.mode && {mode:entry.mode})}
    })
    check(new Set(c.inboxes.map(x=>x.human)).size === c.inboxes.length)
  }
  check(Number.isSafeInteger(c.quietMinutes) && c.quietMinutes > 0 &&
    Number.isSafeInteger(c.intervalSeconds) && c.intervalSeconds > 0 && c.intervalSeconds <= 2147483)
  if (c.include !== undefined) c.include = list(c.include, repo, true)
  c.exclude = list(c.exclude, repo, true)
  check(Array.isArray(c.rules))
  c.rules = c.rules.map(validateRule)
  check(new Set(c.rules.map(r => r.id)).size === c.rules.length)
  return c
}

export function rulesFor(config, name) {
  if (config.collectionEnabled === false || !inScope(config,name)) return []
  const n = lower(name)
  return config.rules.filter(r => r.enabled !== false && (!r.scope || r.scope.some(s =>
    s.startsWith('repo:') ? s.slice(5) === n : n.split('/')[0] === s.split(':')[1])))
}

/** File names supply rule IDs. Errors in the main file always abort. */
export async function loadConfig(path = defaultConfig, { inboxBot } = {}) {
  const configPath = await realpath(path)
  const version = createHash('sha256')
  async function read(file) {
    const info = await stat(file)
    check(info.isFile())
    const text = await readFile(file,'utf8')
    version.update(JSON.stringify([file,info.ino,info.mtimeMs,text]))
    return {data:JSON.parse(text), changedAt:info.mtime.toISOString()}
  }
  let raw
  let changedAt
  try { ({data:raw, changedAt} = await read(configPath)) }
  catch { throw Error('INVALID_CONFIG') }
  // In particular, a misspelled include/exclude must not expand a scan.
  const known = ['host','account','human','agents','include','exclude','quietMinutes','staleMinutes',
    'intervalSeconds','reactOnReceipt','notifyAgent','rules','rulesDir','orca','selectedRepos','scopeOrigin','repoSince','scopeSince','reactionSince','notifyAgentSince','inboxes','agentMarkers',
    'inboxEnabled','collectionEnabled','collectionSince']
  check(plain(raw) && Object.keys(raw).every(k => known.includes(k)))
  if ('rulesDir' in raw) check(typeof raw.rulesDir === 'string' && raw.rulesDir.trim())
  const c = normalize({ ...raw, configPath, sourcePath:resolve(path), changedAt, ruleTimes:{}, warnings: [] }, { inboxBot })
  const dir = resolve(dirname(configPath), c.rulesDir ?? 'rules')
  const entries = await readdir(dir, {withFileTypes:true}).catch(err => {
    if (err.code === 'ENOENT' && c.rulesDir === undefined) return []
    throw err
  })
  for (const file of entries.sort((a,b) => a.name.localeCompare(b.name))) {
    if (!file.name.endsWith('.json')) continue
    const name = file.name.slice(0,-5)
    try {
      check(file.isFile() && matches(name, id) && !c.rules.some(r => r.id === name))
      const {data,changedAt} = await read(resolve(dir, file.name))
      check(plain(data) && !('id' in data))
      c.rules.push(validateRule({...data, id:name}))
      c.ruleTimes[name] = changedAt
    } catch {
      c.warnings.push({code:'INVALID_RULE', file: matches(name,id) ? file.name : '(invalid name)'})
    }
  }
  // Rules can also come from files next to the config, after normalization.
  if (!Object.hasOwn(raw, 'collectionEnabled')) c.collectionEnabled = c.rules.length > 0
  c.sourceVersion = version.digest('hex')
  return c
}
