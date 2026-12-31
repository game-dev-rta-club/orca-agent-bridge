import { lstat, mkdir, open, readFile, rename, unlink } from 'node:fs/promises'
import { join } from 'node:path'
import { createHash, randomUUID } from 'node:crypto'
import { defaultStateDir, inScope, normalize } from './config.mjs'

export function digest(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function namespace(config, oldRepos) {
  // Inline scope edits keep the original cursor for continuously covered
  // repositories. Source account, marker policy and path remain isolated.
  const scope = config.scopeOrigin ?? config
  return digest([config.host, config.account, config.configPath ?? null,
    config.human, [...config.agents].sort(), scope.include?.slice().sort(), [...scope.exclude].sort(),
    ...(config.agentMarkers ? [[...config.agentMarkers.authors].sort()] : []),
    ...(oldRepos ? [[...oldRepos].sort()] : [])])
}

async function save(dir, path, state) {
  const tmp = join(dir, randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(state))
      await handle.sync()
    } finally { await handle.close() }
    await rename(tmp, path)
    const parent = await open(dir, 'r')
    try { await parent.sync() } finally { await parent.close() }
  } finally {
    await unlink(tmp).catch(err => { if (err.code !== 'ENOENT') throw err })
  }
}

async function load(path, id) {
  let content
  try { content = await readFile(path, 'utf8') }
  catch (err) {
    if (err.code !== 'ENOENT') throw err
    return {version:2,id,scopes:{},queue:{},posted:{},accepted:{},limits:{},synced:{}}
  }
  const state = JSON.parse(content)
  if (state.version !== 2 || state.id !== id ||
      ['scopes','queue','posted','accepted','limits','synced'].some(k =>
        !state[k] || typeof state[k] !== 'object' || Array.isArray(state[k]))) throw Error('INVALID_STATE')
  return state
}

export const eventKey = (state, item) =>
  digest([state.id,item.prKey,item.eventId,item.kind,item.bot ?? null])

export const inboxKey = (state, human, bot, prKey) =>
  digest([state.id,'inbox',human,bot,prKey])

// Import a matching pre-release scope only, never guess the account of a
// different legacy file. Keep the old file intact for manual reconciliation.
async function openScope(account, dir, scopeId, config) {
  if (account.scopes[scopeId]) return account.scopes[scopeId]
  // Move only this installation's exact old cursor, under the account lock.
  // The new key stays stable when the obsolete field is removed from disk.
  const previous = config.agentMarkers && config.legacyMarkerRepos && namespace(config, config.legacyMarkerRepos)
  if (previous && account.scopes[previous]) {
    const prior = account.scopes[previous]
    delete account.scopes[previous]
    return prior
  }
  const scope = {through:null,routes:{},tracked:{},timers:{}}
  let old
  const legacyId = previous || scopeId
  try { old = JSON.parse(await readFile(join(dir,legacyId + '.json'),'utf8')) }
  catch (err) {
    if (err.code === 'ENOENT') return scope
    throw err
  }
  if (old.version !== 1 || old.id !== legacyId) throw Error('INVALID_STATE')
  for (const name of Object.keys(scope)) scope[name] = old[name]
  account.inboxRevision = Math.max(account.inboxRevision ?? 0,old.inboxRevision ?? 0)
  for (const [id,ids] of Object.entries(old.posted)) markPosted(account,{prKey:id,ids})
  for (const item of Object.values(old.queue)) {
    if (item.kind === 'inbox') {
      item.human = config.human
      item.key = inboxKey(account,item.human,item.bot,item.prKey)
    } else if (item.kind !== 'reminder') item.key = eventKey(account,item)
    if (!account.accepted[item.key] && (!account.queue[item.key] || item.status === 'unknown'))
      account.queue[item.key] = item
  }
  return scope
}

// SQLite supplies an OS-backed exclusive lock. A killed process cannot strand
// a PID file. Keep the journal separate: each checkpoint must survive rollback.
export async function withStore({config, stateDir = defaultStateDir}, fn) {
  const {DatabaseSync} = await import('node:sqlite')
  await mkdir(stateDir, { recursive:true, mode:0o700 })
  const info = await lstat(stateDir)
  if (!info.isDirectory() || (info.mode & 0o077) || info.uid !== process.getuid()) throw Error('UNSAFE_STATE_DIR')
  const id = digest([config.host, config.account])
  const scopeId = namespace(config)
  const path = join(stateDir, id + '.json')
  const lock = join(stateDir, id + '.lock')
  // Closing any independently opened descriptor can release POSIX locks
  // held on this inode by other connections in the same process.
  try { await (await open(lock, 'wx', 0o600)).close() }
  catch (err) { if (err.code !== 'EEXIST') throw err }
  if (!(await lstat(lock)).isFile()) throw Error('UNSAFE_STATE_DIR')
  const db = new DatabaseSync(lock)
  try {
    try { db.exec('BEGIN EXCLUSIVE') }
    catch (err) {
      if (err.errcode === 5) throw Error('BUSY')
      throw err
    }
    const account = await load(path, id)
    const scope = await openScope(account,stateDir,scopeId,config)
    const state = {...account,...scope}
    const checkpoint = () => {
      const {through,routes,tracked,timers,...shared} = state
      shared.scopes[scopeId] = {through,routes,tracked,timers}
      return save(stateDir,path,shared)
    }
    const result = await fn(state, checkpoint)
    await checkpoint()
    return result
  } finally { db.close() }
}

export function pending(state, config) {
  const rows = Object.values(state.queue).filter(x => inScope(config,x.repo))
    .map(({key, kind, repo, number, status, bot, sessionId, eventId, ids, human, revision, reason, batchKey}) =>
      ({key, kind, repo, number, status, bot, sessionId, eventId, ids, human, revision, reason, batchKey}))
  // A size hold is derived from the latest observation, not an uncertain
  // write. No resolution key: re-evaluate it as questions are answered.
  for (const timer of Object.values(state.timers ?? {})) {
    if (timer?.blocked === 'size' && inScope(config,timer.repo))
      rows.push({kind:'reminder',repo:timer.repo,number:timer.number,status:'pending',reason:'size'})
  }
  return rows
}

// A newly selected inbox bot needs its own baseline. Switching targets must
// neither clear ambiguous sends nor inherit another bot's receipt.
export function markSynced(state, item) {
  const {repo,number,human,bot,homeId,fingerprint,assigned} = item
  state.synced[item.key] = {repo,number,human,bot,homeId,fingerprint,assigned}
}

export function markDelivered(state,item,outcome) {
  state.accepted[item.key] = outcome
  if (item.receiptKey) state.accepted[item.receiptKey] = outcome
}

export async function listPending(options) {
  const config = normalize(options.config)
  return withStore({...options,config}, state=>pending(state,config))
}

/** Operator must check the actual destination before clearing an ambiguous result. */
export async function resolvePending({config, stateDir, key, outcome}) {
  config = normalize(config)
  return withStore({config, stateDir}, state => {
    const item = state.queue[key]
    if (!Object.hasOwn(state.queue, key) || !inScope(config,item.repo) ||
        !['accepted','retry','dismiss','applied'].includes(outcome) ||
        (outcome === 'applied' && item.kind !== 'inbox'))
      throw Error('INVALID_RESOLUTION')
    if (outcome === 'retry' && item.kind !== 'reminder') {
      if (item.reason === 'limit') delete state.limits[item.lane]
      delete item.reason
      item.status = 'pending'
    }
    else if (item.kind === 'inbox' && outcome === 'accepted') item.status = 'accepted'
    else {
      if (item.kind === 'reminder' && outcome !== 'retry') markPosted(state, item)
      if (item.kind === 'inbox') markSynced(state, item)
      if (item.kind === 'agent' || item.kind === 'bot') markDelivered(state,item,outcome)
      delete state.queue[key]
    }
    return pending(state,config)
  })
}

export function markPosted(state, item) {
  state.posted[item.prKey] = [...new Set([...(state.posted[item.prKey] ?? []), ...item.ids])]
}
