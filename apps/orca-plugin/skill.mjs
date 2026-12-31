import { createHash } from 'node:crypto'
import fs from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'

const skill = 'github-agent-bridge-pr-marker'
const source = new URL(`../../skills/${skill}/SKILL.md`, import.meta.url)
const record = '.github-agent-bridge'
const stat = path => fs.lstatSync(path, { throwIfNoEntry: false })
const owned = info => info?.uid === process.getuid() && !(info.mode & 0o022)
const directory = info => owned(info) && info.isDirectory()
const regular = info => owned(info) && info.isFile() && info.nlink === 1 && info.size <= 65536
const read = path => fs.readFileSync(path, { flag: fs.constants.O_NOFOLLOW | fs.constants.O_NONBLOCK | fs.constants.O_RDONLY })

// A copied folder, a replacement file (even with the same text), and an
// independently installed skill must never become ours just by matching a name.
function receipt(folder, file, bytes) {
  const hash = createHash('sha256').update(bytes).digest('hex')
  return JSON.stringify(['github-agent-bridge', skill, 1, folder.dev, folder.ino, file.ino, file.birthtimeMs, hash])
}

function install(folder, file, proof, bytes) {
  // Never merge into an existing folder. Record ownership before each
  // write so even a partial write can be rolled back without deleting extras.
  fs.mkdirSync(folder, { mode: 0o700 })
  const root = stat(folder)
  const created = new Map()
  function write(path, contents) {
    const fd = fs.openSync(path, 'wx', 0o600)
    try {
      created.set(path, fs.fstatSync(fd))
      fs.writeFileSync(fd, contents)
      fs.fsyncSync(fd)
    } finally { fs.closeSync(fd) }
  }
  try {
    write(file, bytes)
    write(proof, receipt(root, created.get(file), bytes))
  } catch (error) {
    if (stat(folder)?.ino === root.ino) {
      for (const [path, info] of created) {
        if (stat(path)?.ino === info.ino) fs.unlinkSync(path)
      }
      if (!fs.readdirSync(folder).length) fs.rmdirSync(folder)
    }
    throw error
  }
}

function managedBytes(folder) {
  const root = stat(folder)
  if (!directory(root) || fs.readdirSync(folder).length !== 2) return
  const file = join(folder, 'SKILL.md')
  const proof = join(folder, record)
  const info = stat(file)
  if (!regular(info) || !regular(stat(proof))) return
  const current = read(file)
  if (read(proof).toString() === receipt(root, info, current)) return current
}

function remove(folder) {
  fs.unlinkSync(join(folder, 'SKILL.md'))
  fs.unlinkSync(join(folder, record))
  fs.rmdirSync(folder)
}

function upgrade(parent, folder, current, bytes) {
  // Stage both files before moving the original. A same-volume rename
  // preserves the inode-bound receipt. Never delete an unverified copy.
  const stage = fs.mkdtempSync(join(parent, '.bridge-update-'))
  const next = join(stage, 'new')
  const old = join(stage, 'old')
  try {
    install(next, join(next, 'SKILL.md'), join(next, record), bytes)
    if (!managedBytes(folder)?.equals(current)) return 'protected'
    fs.renameSync(folder, old)
    try {
      if (!managedBytes(old)?.equals(current)) throw Error('Changed during update')
      fs.renameSync(next, folder)
    } catch (error) {
      if (!stat(folder)) fs.renameSync(old, folder)
      throw error
    }
    if (!managedBytes(folder)?.equals(bytes) || !managedBytes(old)?.equals(current)) return 'error'
    remove(old)
    return 'installed'
  } finally {
    if (managedBytes(next)?.equals(bytes)) remove(next)
    if (!fs.readdirSync(stage).length) fs.rmdirSync(stage)
  }
}

function manage(home, provider, action, bytes) {
  let parent = home
  if (!directory(stat(parent))) return 'protected'
  for (const segment of [provider, 'skills']) {
    parent = join(parent, segment)
    if (!stat(parent)) {
      if (action !== 'install') return 'absent'
      fs.mkdirSync(parent, { mode: 0o700 })
    }
    if (!directory(stat(parent))) return 'protected'
  }

  const folder = join(parent, skill)
  const file = join(folder, 'SKILL.md')
  const proof = join(folder, record)
  if (!stat(folder)) {
    if (action !== 'install') return 'absent'
    install(folder, file, proof, bytes)
  }

  const current = managedBytes(folder)
  if (!current) return 'protected'
  if (action === 'update' && !current.equals(bytes)) return upgrade(parent, folder, current, bytes)
  if (action !== 'remove') return current.equals(bytes) ? 'installed' : 'older'
  // Remove exactly the two checked files. Never recursively delete a user's folder.
  remove(folder)
  return 'absent'
}

// The destinations are fixed by the worker. Never use a path, skill name or
// file contents supplied by a workspace, a notification or a panel request.
export const skillText = () => read(source).toString('utf8')

export function manageSkill(action, home = homedir(), target) {
  if (target !== undefined && !['claude','codex'].includes(target)) throw Error('Unknown provider')
  if (!['status', 'install', 'update', 'remove'].includes(action)) throw Error('Unknown skill action')
  const bytes = action === 'remove' && !target ? null : read(source)
  const results = {}
  for (const [id, provider] of [['claude', '.claude'], ['codex', '.agents']]) {
    try { results[id] = manage(home, provider, target && target !== id ? 'status' : action, bytes) }
    catch { results[id] = 'error' }
  }
  return results
}
