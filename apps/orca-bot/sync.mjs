#!/usr/bin/env node
import { execFileSync } from 'node:child_process'
import { createHash, randomUUID } from 'node:crypto'
import {
  accessSync, closeSync, constants, fsyncSync, lstatSync, mkdirSync, openSync, readFileSync, realpathSync, renameSync,
  rmdirSync, statSync, writeFileSync,
} from 'node:fs'
import { dirname, isAbsolute, join } from 'node:path'
import { parseArgs } from 'node:util'
import { pathToFileURL } from 'node:url'
import { loadConfig } from '../../packages/bridge/config.mjs'
import { inScope, repository as repositoryName } from '../../packages/bridge/scope.mjs'

class SyncError extends Error {}
function check(condition, message = 'invalid input') {
  if (!condition) throw new SyncError(message)
}

const schema = 'github-agent-bridge/inbox-v1'
const positive = value => Number.isSafeInteger(value) && value > 0
const count = value => value === 0 || positive(value)
const duration = minutes => minutes % 60 === 0 ? `${minutes / 60} hr` : `${minutes} min`
const validRevision = value => positive(value) || (typeof value === 'string' && value.trim().length > 0)
const login = value => typeof value === 'string' && /^[a-z0-9][a-z0-9_.-]{0,99}$/i.test(value)
const assignee = value => typeof value === 'string' && login(value.replace(/\[bot\]$/i, ''))
const validUid = uid => typeof uid === 'string' && uid.trim().length > 0
const hash = value => createHash('sha256').update(value).digest('hex')

function repository(value) {
  check(typeof value === 'string' && repositoryName.test(value), 'invalid repository')
  return value.toLowerCase()
}

function timestamp(value) {
  check(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d(?:\.\d{1,3})?Z$/.test(value))
  const time = Date.parse(value)
  check(Number.isFinite(time) && new Date(time).toISOString().slice(0, 19) === value.slice(0, 19))
  return time
}

// Old inbox-v1 messages had no revision. Accept the first ordered update,
// then never let an unsequenced replay overwrite an ordered checkpoint.
function compare(change, previous, conflict) {
  if (!previous) return 1
  if (previous.revision !== undefined) {
    if (change.revision === undefined) return -1
    if (change.revision === previous.revision) {
      check(change.digest === previous.digest, conflict)
      return 0
    }
    // Only integer revisions provide an ordering independent of GitHub time.
    if (positive(change.revision) && positive(previous.revision)) return Math.sign(change.revision - previous.revision)
    check(change.time !== previous.time, conflict)
  }
  if (change.time !== previous.time) return Math.sign(change.time - previous.time)
  if (change.revision !== undefined) return 1
  check(change.digest === previous.digest, conflict)
  return 0
}

// Validate the entire delta before any CLI call. Scope errors are per PR,
// never permission to manufacture a withdrawal or acknowledge a skipped row.
function changes(config, scope, payload) {
  check(config?.host === 'github.com' && login(config.human) &&
    scope && (Array.isArray(scope.include) || Array.isArray(scope.exclude)), 'invalid scope')
  const human = config.human.toLowerCase()
  check(payload?.schema === schema && login(payload.human) && payload.human.toLowerCase() === human &&
    typeof payload.key === 'string' && payload.key.trim() && Array.isArray(payload.changes))
  const latest = new Map()
  for (const row of payload.changes) {
    const repo = repository(row?.repo)
    const { number, state, assignees, visible, humanCount, agentCount, revision, staleMinutes } = row
    check(revision === undefined || validRevision(revision), 'invalid revision')
    check(positive(number) && number <= 2147483647, 'invalid PR')
    const ref = `${repo}#${number}`
    if (!inScope(scope, repo)) {
      latest.set(ref, { ref, error: 'out of scope' })
      continue
    }
    const url = `https://github.com/${repo}/pull/${number}`
    check(typeof row.url === 'string' &&
      /^[\x21-\x7e]+$/.test(row.url) && row.url.toLowerCase() === url &&
      ['open', 'closed', 'merged'].includes(state) && typeof visible === 'boolean' &&
      count(humanCount) && count(agentCount) && Array.isArray(assignees) && assignees.every(assignee))
    const marker = `[${schema} ${human} ${ref}]`
    const time = timestamp(row.updatedAt)
    const assigned = assignees.some(a => a.toLowerCase() === human)
    const target = state !== 'open' ? 'done' : visible && assigned ? 'needs_you' : 'planned'
    check(staleMinutes === undefined || (positive(staleMinutes) && target === 'needs_you' &&
      humanCount === 1 && agentCount > 0), 'invalid stale check')
    const reason = staleMinutes ? ` (no updates for at least ${duration(staleMinutes)})` : ''
    const context = `${url}\nAwaiting you: ${humanCount} / Awaiting agent: ${agentCount}${reason}`
    const description = `${marker}\n${context}\nPR updated ${new Date(time).toISOString()}`
    // Future copy edits must not change the identity of a delivery.
    const digest = hash(JSON.stringify([target, marker, url, time, humanCount, agentCount, staleMinutes]))
    const change = { ref, url, marker, time, revision, target, context, description, digest, source: row }
    if (compare(change, latest.get(ref), 'conflicting changes') > 0) latest.set(ref, change)
  }
  return latest.values()
}

const isHash = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value)

// Reserve every observed revision before the first Orca call. An incomplete
// checkpoint blocks older arrivals but must allow a retry at the same revision.
function observe(directory, change, apply) {
  const { marker, time, digest, revision } = change
  const file = join(directory, hash(marker) + '.json')
  let last
  try {
    const info = lstatSync(file)
    check(info.isFile() && info.uid === process.getuid() && !(info.mode & 0o077), 'unsafe checkpoint')
    last = JSON.parse(readFileSync(file, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }))
    check(last?.marker === marker && (last.format === undefined || last.format === 2) &&
      Number.isSafeInteger(last.time) &&
      (last.revision === undefined || validRevision(last.revision)) &&
      isHash(last.digest) && (last.descriptions === undefined ||
        (Array.isArray(last.descriptions) && last.descriptions.length >= 1 &&
          last.descriptions.length <= 2 && last.descriptions.every(isHash))) &&
      (last.uid === null || validUid(last.uid)) &&
      ['pending', 'applying', 'complete'].includes(last.phase), 'invalid checkpoint')
  } catch (error) {
    if (error.code !== 'ENOENT') throw error
  }
  // An exact replay of an older checkpoint needs the original item to verify
  // its localized digest. Defer that read until all newer revisions are saved.
  if (last && last.format === undefined && last.time === time && last.revision === revision &&
      last.digest !== digest && last.descriptions) return { last, save, legacyReplay: true }
  const order = compare(change, last, 'conflicting timestamp')
  if (order < 0) return { action: 'stale' }
  if (!order && last.phase === 'complete') return { action: 'unchanged' }

  function save(uid, phase, descriptions) {
    if (!apply) return
    const data = JSON.stringify({ format: 2, marker, time, revision, digest, uid, phase, descriptions })
    const temp = join(directory, randomUUID() + '.tmp')
    writeFileSync(temp, data, { flag: 'wx', mode: 0o600, flush: true })
    renameSync(temp, file)
    const parent = openSync(directory, 'r')
    try { fsyncSync(parent) } finally { closeSync(parent) }
  }
  // An earlier add without a reply stays ambiguous across newer observations.
  if (order > 0) save(last?.uid ?? null, last?.phase === 'pending' ? 'pending' : 'applying', last?.descriptions)
  return { last, save }
}

const linked = (item, ref) => Array.isArray(item?.links) && item.links.some(link =>
  link?.kind === 'pr' && typeof link.ref === 'string' && link.ref.toLowerCase() === ref)

function findItem(call, change) {
  const { url, ref, marker } = change
  let found, cursor
  const seen = new Set()
  do {
    const args = ['list', '--all', '--link', url, '--limit', '100']
    if (cursor) args.push('--cursor', cursor)
    const page = call(...args)
    check(Array.isArray(page?.items) && (!page.truncated || page.nextCursor), 'invalid list')
    for (const summary of page.items) {
      check(positive(summary?.number) && linked(summary, ref), 'invalid list item')
      const item = typeof summary.description === 'string' && validUid(summary.uid)
        ? summary : call('show', String(summary.number))?.item
      check(item?.number === summary.number && validUid(item.uid) &&
        (summary.uid === undefined || summary.uid === item.uid) &&
        linked(item, ref) && (item.description === null ||
        typeof item.description === 'string'), 'invalid list item')
      if (!item.description?.includes(marker)) continue
      check(!found || (found.uid === item.uid && found.number === item.number), 'multiple owned items')
      found = item
    }
    cursor = page.nextCursor ?? null
    check(cursor === null || (typeof cursor === 'string' && /^[^-\s\0][^\s\0]*$/.test(cursor) &&
      !seen.has(cursor)), 'invalid cursor')
    seen.add(cursor)
  } while (cursor)
  return found
}

const countsLine = /^Awaiting you: \d+ \/ Awaiting agent: \d+( \(no updates for at least [1-9]\d* (?:hr|min)\))?$/
const staleReason = description => countsLine.exec(description.split('\n')[2])?.[1]

// Older items use the same marker and URL but different labels. Match the
// exact generated templates, with only the numeric fields allowed to vary.
const previousTitle = 'db9f79441e5100782604543ca9d6056fcf1e0d0c3986aceb0e061b5fee972b8f'
const previousUpdated = 'd2e4cfc072aa77efbbcff3c954b5cb189c209e2b33fdb7a428251d3e12129ad8'
const previousCounts = new Map([
  ['7cfc3a4791f1a87c5b4d167c716eb3f442245f0437f89ea31b558323c711a2e7', ''],
  ['68c717abddf9f902abcd78a793aed7f4ba39608a99702ca8cfd7206a192cbb6f', 'hr'],
  ['ea5b264d0a66cdbbafaf4d986f09dc8b0587c5f91bace6a33c3e9742863bd8f8', 'min']
])
function previousSummary(line) {
  if (line.length > 128 || line.includes('#')) return null
  const unit = previousCounts.get(hash(line.replace(/\d+/g, '#')))
  if (unit === undefined) return null
  const [human, agent, elapsed] = line.match(/\d+/g)
  if (unit && !/^[1-9]/.test(elapsed)) return null
  return 'Awaiting you: ' + human + ' / Awaiting agent: ' + agent +
    (unit ? ' (no updates for at least ' + elapsed + ' ' + unit + ')' : '')
}
function updatedAt(line) {
  if (line.startsWith('PR updated ')) return line.slice('PR updated '.length)
  const start = line.search(/\d/)
  return start > 0 && hash(line.slice(0, start)) === previousUpdated ? line.slice(start) : ''
}

function verifyPreviousDigest(change, last, description) {
  const parts = description.split('\n')
  check(last.descriptions.includes(hash(description)) &&
    hash(JSON.stringify([change.target, description])) === last.digest &&
    parts.length === 4 && parts[0] === change.marker && parts[1] === change.url &&
    previousSummary(parts[2]) === change.description.split('\n')[2] &&
    updatedAt(parts[3]) === new Date(change.time).toISOString(), 'conflicting timestamp')
}

function validTitle(title, ref) {
  return title === 'PR review ' + ref || (typeof title === 'string' && title.endsWith(ref) &&
    hash(title.slice(0, -ref.length)) === previousTitle)
}

function protectedItem(item, change, now) {
  if (['canceled', 'waiting'].includes(item.status) || item.assignee?.kind === 'owner') return true
  if (item.status !== 'done' && item.snoozedUntil !== null && item.snoozedUntil > now) return true
  // Orca also projects a plain Needs you comment into question.text.
  if (item.question == null) return false
  const lines = item.question.text?.split('\n')
  return !!item.question.decisions?.length || lines?.length !== 2 ||
    lines[0] !== change.url || !(countsLine.test(lines[1]) || previousSummary(lines[1]))
}

function verify(item, change, expected) {
  check(positive(item?.number) && validUid(item.uid) && count(item.version) &&
    (!expected || (item.number === expected.number && item.uid === expected.uid)) &&
    linked(item, change.ref) && item.links.length === 1 &&
    ['planned', 'needs_you', 'in_progress', 'done', 'canceled', 'waiting'].includes(item.status) &&
    (item.snoozedUntil === null || count(item.snoozedUntil)), 'unexpected item')
  const parts = item.description?.split('\n')
  check(parts?.length === 4 && parts[0] === change.marker && parts[1] === change.url &&
    (countsLine.test(parts[2]) || previousSummary(parts[2])) && timestamp(updatedAt(parts[3])) <= change.time,
    'edited or newer item')
  return item
}

function reconcile(call, change, record, apply, clock) {
  const { last, save } = record
  const { ref, target, description, context, url } = change
  let descriptions = last?.descriptions
  let item = findItem(call, change)
  check(!last?.uid || item?.uid === last.uid, 'missing or transferred item')
  check(item || last?.phase !== 'pending', 'unconfirmed add')
  check(item || !record.legacyReplay, 'conflicting timestamp')
  if (!item) {
    if (target !== 'needs_you') {
      save(null, 'complete')
      return 'absent'
    }
    if (!apply) return 'add → needs-you'
    // A timed-out add may already have succeeded. Never issue a second add blindly.
    descriptions = [hash(description)]
    save(null, 'pending', descriptions)
    let added
    try {
      added = call('add', '--link', url, '--title', `PR review ${ref}`,
        '--description', description, '--status', 'planned')
    } catch (error) {
      // A failed local preflight never reached Orca. Only this case and
      // explicit refusals can safely release the ambiguous-add fence.
      if (error instanceof SyncError && ['request no longer active', 'approval required'].includes(error.message))
        save(null, 'applying')
      throw error
    }
    item = verify(added?.item, change)
  }
  const show = () => verify(call('show', String(item.number))?.item, change, item)
  item = show()
  if (record.legacyReplay) {
    verifyPreviousDigest(change, last, item.description)
    if (last.phase === 'complete') {
      save(item.uid, 'complete', last.descriptions)
      return 'unchanged'
    }
  }
  const currentHash = hash(item.description)
  check(!descriptions || descriptions.includes(currentHash), 'edited description')
  if (protectedItem(item, change, clock())) {
    save(item.uid, 'applying', [currentHash])
    return 'protected'
  }

  // A closed item stays inactive until a visible open PR actually needs attention.
  const actions = []
  if (target === 'needs_you' && item.status === 'done') actions.push('planned')
  if (target !== item.status && !(target === 'planned' && item.status === 'done')) {
    actions.push(target)
  } else if (target === 'needs_you' && description !== item.description) {
    // Replacing a stale check with a genuine reply (or vice versa) must
    // also replace the question shown in Needs you, even at the same status.
    actions.push(!countsLine.test(item.description.split('\n')[2]) ||
      staleReason(description) !== staleReason(item.description) ? 'needs_you' : 'refresh')
  }
  const summary = actions.join(' → ').replace('needs_you', 'needs-you') || 'unchanged'
  if (!apply) return summary

  // A lost response can leave either the original or the exact generated
  // description in Orca. Accept both until we confirm the resulting item.
  if (actions.length) save(item.uid, 'applying',
    item.description === description ? [currentHash] : [currentHash, hash(description)])
  for (const action of actions) {
    const args = ['set', String(item.number), '--expected-version', String(item.version)]
    const status = action === 'refresh' ? item.status : action
    if (action !== 'refresh') args.push('--status', status.replace('_', '-'))
    if (description !== item.description) args.push('--description', description)
    if (action === 'needs_you') args.push('--comment', context)
    // The store appends an event per field edit, comment and status move.
    const version = item.version + Number(description !== item.description) +
      Number(action === 'needs_you') + Number(action !== 'refresh')
    const matches = next => next.status === status && next.description === description &&
      !protectedItem(next, change, clock()) && next.version === version
    let next
    try {
      next = verify(call(...args)?.item, change, item)
    } catch (error) {
      if (error instanceof SyncError && error.message === 'approval required') throw error
      // A lost reply or version race is safe only when the desired write is visible.
      next = show()
    }
    check(matches(next), 'unconfirmed update')
    if (action === 'planned' && target === 'needs_you') {
      const reopened = show()
      check(matches(reopened), 'changed during reopen')
      next = reopened
    }
    item = next
  }
  save(item.uid, 'complete', [hash(item.description)])
  return summary
}

function acquireLock(directory) {
  const lock = join(directory, 'lock')
  try { mkdirSync(lock, { mode: 0o700 }) }
  catch (error) {
    if (error.code === 'EEXIST') throw new SyncError('sync locked')
    throw error
  }
  return () => rmdirSync(lock)
}

function reconcileBatch({ config, scope, payload, directory, apply = false, run, clock = Date.now,
  authorize, lock = acquireLock }, completed) {
  check(typeof apply === 'boolean')
  const rows = changes(config, scope, payload)
  let release
  if (apply) {
    mkdirSync(directory, { recursive: true, mode: 0o700 })
    const info = lstatSync(directory)
    check(info.isDirectory() && info.uid === process.getuid() && !(info.mode & 0o077), 'unsafe state directory')
    release = lock(directory)
  }
  function current(row) {
    if (authorize) check(authorize(row.source) === true, 'request no longer active')
  }
  function call(row, ...args) {
    current(row)
    const response = run(['bot', 'item', ...args, '--environment', 'local', '--json'])
    if (response?.ok === false && response.error?.code === 'approval_required')
      throw new SyncError('approval required')
    check(response?.ok === true && response.result, 'Orca request failed')
    if (config.botId !== undefined) {
      const botId = args[0] === 'list' ? response.result.botId : response.result.item?.owner?.botId
      check(validUid(config.botId) && botId === config.botId, 'unexpected bot')
      const item = response.result.item
      if (item?.assignee?.kind === 'bot') check(item.assignee.botId === config.botId, 'transferred item')
      if (authorize && item?.description?.includes(row.marker))
        check(validTitle(item.title, row.ref), 'edited title')
    }
    return response.result
  }
  const results = []
  try {
    const prepared = Array.from(rows, row => {
      if (row.error) return { row, error: row.error }
      try {
        current(row)
        return { row, record: observe(directory, row, apply) }
      } catch (error) { return { row, error: error instanceof SyncError ? error.message : 'checkpoint failed' } }
    })
    for (const { row, record, error } of prepared) {
      if (error) {
        results.push({ pr: row.ref, error })
        continue
      }
      try {
        const action = record.action ?? reconcile((...args) => call(row, ...args), row, record, apply, clock)
        if (completed && action !== 'stale' && action !== 'protected') {
          completed.push({ source: row.source, index: results.length })
        }
        results.push({ pr: row.ref, action })
      } catch (error) {
        results.push({ pr: row.ref, error: error instanceof SyncError ? error.message : 'unconfirmed' })
      }
    }
    return { apply, results }
  } finally {
    release?.()
  }
}

async function syncStaged(options) {
  const { verifyRequest, markApplied } = await import('../../packages/inbox-sync/index.mjs')
  const { syncDir } = options.config
  const payload = structuredClone(options.payload)
  check(await verifyRequest(syncDir, payload), 'request not verified')
  const completed = []
  const result = reconcileBatch({ ...options, payload }, completed)
  for (const { source, index } of completed) {
    try {
      await markApplied(syncDir, payload, source)
    } catch {
      result.results[index].error = 'receipt not saved'
    }
  }
  return result
}

// Preserve the standalone synchronous helper. Managed callers await sync().
export function sync(options) {
  if (options.apply && options.config?.syncDir !== undefined) return syncStaged(options)
  return reconcileBatch(options)
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: 'string' }, input: { type: 'string' }, apply: { type: 'boolean' },
  } })
  check(isAbsolute(values.config ?? '') && (!values.input || isAbsolute(values.input)), 'absolute paths required')
  const path = realpathSync(values.config)
  const config = JSON.parse(readFileSync(path, 'utf8'))
  check(isAbsolute(config.orca ?? '') && statSync(config.orca).isFile(), 'invalid Orca executable')
  accessSync(config.orca, constants.X_OK)
  const payload = JSON.parse(readFileSync(values.input ?? 0, 'utf8'))
  // Both legacy JSON delivery and direct sync read the manager's selection.
  // The message cannot supply a path or change the authorized repositories.
  const bridgeConfig = config.bridgeConfig ?? join(dirname(path), 'config.json')
  check(isAbsolute(bridgeConfig), 'absolute paths required')
  const original = readFileSync(bridgeConfig, 'utf8')
  const scope = await loadConfig(bridgeConfig)
  const result = await sync({
    config, scope, payload, apply: values.apply, directory: path + '.state',
    authorize: () => readFileSync(bridgeConfig, 'utf8') === original,
    run: args => JSON.parse(execFileSync(config.orca, args, {
      shell: false, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    })),
  })
  console.log(JSON.stringify(result))
  if (result.results.some(row => row.error)) process.exitCode = 1
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    await main()
  } catch (error) {
    console.error(error instanceof SyncError ? error.message : 'Check arguments, config, input, executable and state lock.')
    process.exitCode = 1
  }
}
