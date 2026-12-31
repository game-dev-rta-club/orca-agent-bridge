// Shared only by the trusted manager and its local bot. Never derive a path
// component from a message, even if it came from the expected chat.
import { createHash, randomUUID } from 'node:crypto'
import { constants } from 'node:fs'
import { link, lstat, mkdir, open, unlink } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'
import { isDeepStrictEqual } from 'node:util'

const text = value => typeof value === 'string' && value.trim().length > 0
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
function requireValid(condition) {
  if (!condition) throw Error('INVALID_INBOX_RECORD')
}

function identity({ human, key }, { repo, number, revision }) {
  requireValid(text(human) && text(key) && text(repo) && Number.isSafeInteger(number) && number > 0 &&
    (text(revision) || (Number.isSafeInteger(revision) && revision > 0)))
  return { human: human.toLowerCase(), key, repo: repo.toLowerCase(), number, revision }
}

function requestName(payload) {
  requireValid(payload?.schema === 'github-agent-bridge/inbox-v1' &&
    Array.isArray(payload.changes) && payload.changes.length)
  for (const change of payload.changes) identity(payload, change)
  return 'request-' + digest([payload.human.toLowerCase(), payload.key]) + '.json'
}

function orderedAssignees(change) {
  if (!Array.isArray(change.assignees)) return change
  return { ...change, assignees: [...change.assignees].sort() }
}

// Previously staged requests may have been written in GitHub retrieval order.
// Normalize only these two arrays, retaining multiplicity and all other data.
function orderedRequest(payload) {
  const changes = payload.changes.map(orderedAssignees)
  changes.sort((a, b) => a.repo === b.repo ? a.number - b.number : a.repo < b.repo ? -1 : 1)
  return { ...payload, changes }
}

function sameRequest(actual, expected) {
  return isDeepStrictEqual(actual, expected) || isDeepStrictEqual(orderedRequest(actual), orderedRequest(expected))
}

function privateToOwner(info) {
  requireValid(info.uid === process.getuid() && !(info.mode & 0o077))
}

async function location(dir, name, create = false) {
  requireValid(isAbsolute(dir) && resolve(dir) === dir && dir !== sep)
  // Check each existing component before creating anything below it. On
  // macOS the system temporary directory is reached via /var -> private/var.
  let path = sep
  for (const part of dir.slice(1).split(sep)) {
    path = join(path, part)
    let info
    try { info = await lstat(path) }
    catch (error) {
      if (!create || error.code !== 'ENOENT') throw error
      try { await mkdir(path, { mode: 0o700 }) }
      catch (err) { if (err.code !== 'EEXIST') throw err }
      info = await lstat(path)
    }
    if (path !== dir && process.platform === 'darwin' && info.uid === 0 &&
      ['/var', '/tmp'].includes(path) && info.isSymbolicLink()) continue
    requireValid(info.isDirectory())
    if (path === dir) privateToOwner(info)
  }
  return join(dir, name)
}

async function readRecord(file) {
  // Check both the directory entry and the opened inode. Never read a device,
  // pipe or symlink in place of a record.
  requireValid((await lstat(file)).isFile())
  const handle = await open(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    const info = await handle.stat()
    privateToOwner(info)
    requireValid(info.isFile())
    return JSON.parse(await handle.readFile('utf8'))
  } finally { await handle.close() }
}

async function matches(file, expected, equal = isDeepStrictEqual) {
  return equal(await readRecord(file), expected)
}

async function publish(dir, name, value, equal = isDeepStrictEqual) {
  const file = await location(dir, name, true)
  const tmp = join(dir, randomUUID() + '.tmp')
  const handle = await open(tmp, 'wx', 0o600)
  try {
    try {
      await handle.writeFile(JSON.stringify(value))
      await handle.sync()
    } finally { await handle.close() }
    // Atomic create-if-absent. Replays may only reuse an identical record.
    try { await link(tmp, file) }
    catch (error) {
      if (error.code !== 'EEXIST' || !await matches(file, value, equal)) throw Error('INBOX_RECORD_CONFLICT')
    }
  } finally { await unlink(tmp) }
  const parent = await open(dir, 'r')
  try { await parent.sync() } finally { await parent.close() }
}

export async function stageRequest(dir, payload) {
  const snapshot = JSON.parse(JSON.stringify(payload))
  requireValid(isDeepStrictEqual(payload, snapshot))
  await publish(dir, requestName(snapshot), snapshot, sameRequest)
}

export async function verifyRequest(dir, payload) {
  try { return await matches(await location(dir, requestName(payload)), payload, sameRequest) }
  catch { return false }
}

// The Home Chat gets a reference, never the contents of a GitHub field.
// Retain the v1 request and receipts so switching modes keeps their identity.
export async function stageDirect(dir, job) {
  requireValid(isAbsolute(job.configPath) && await verifyRequest(dir, job.payload))
  const name = 'direct-' + digest(job) + '.json'
  await publish(dir, name, job)
  return join(dir, name)
}

export async function readDirect(file) {
  const dir = dirname(file)
  const name = basename(file)
  requireValid(basename(dir) === 'inbox-sync' && /^direct-[a-f0-9]{64}\.json$/.test(name))
  const job = await readRecord(await location(dir, name))
  requireValid(name === 'direct-' + digest(job) + '.json' && isAbsolute(job.configPath) &&
    await verifyRequest(dir, job.payload))
  return job
}

export async function markApplied(dir, payload, change) {
  const receipt = identity(payload, change)
  const expected = orderedAssignees(change)
  requireValid(payload.changes.some(row => isDeepStrictEqual(orderedAssignees(row), expected)) &&
    await verifyRequest(dir, payload))
  await publish(dir, 'applied-' + digest(receipt) + '.json', receipt)
}

export async function isApplied(dir, query) {
  try {
    const receipt = identity(query, query)
    return await matches(await location(dir, 'applied-' + digest(receipt) + '.json'), receipt)
  } catch { return false }
}
