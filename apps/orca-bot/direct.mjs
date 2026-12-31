#!/usr/bin/env node
// Runs only in the selected bot's Home Chat. Keep its own CLI authentication.
// Never accept an executable, settings override, or PR data on the command line.
import { execFileSync } from 'node:child_process'
import { constants, lstatSync, readFileSync, realpathSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { pathToFileURL } from 'node:url'
import { DatabaseSync } from 'node:sqlite'
import { loadConfig, inScope } from '../../packages/bridge/config.mjs'
import { digest, inboxKey } from '../../packages/bridge/store.mjs'
import { readDirect } from '../../packages/inbox-sync/index.mjs'
import { sync } from './sync.mjs'

function cli(args) {
  try {
    return JSON.parse(execFileSync(process.env.ORCA_CLI_COMMAND || 'orca', args, {
      shell: false, timeout: 30000, maxBuffer: 8 * 1024 * 1024,
      encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
    }))
  } catch (error) {
    const response = JSON.parse(error.stdout || 'null')
    if (response?.ok === false) return response
    throw error
  }
}

// This directory is separate from the standalone helper's mkdir lock. OS
// locking releases it even when the chat process dies between add and set.
function lock(directory) {
  const file = join(directory, 'sync.lock')
  const info = lstatSync(file, { throwIfNoEntry: false })
  if (info && (!info.isFile() || info.uid !== process.getuid())) throw Error('invalid lock')
  const db = new DatabaseSync(file)
  try { db.exec('BEGIN EXCLUSIVE') }
  catch (error) { db.close(); throw error }
  return () => db.close()
}

export async function applyDirect(file, run = cli) {
  const { configPath, bot, homeId, payload } = await readDirect(file)
  const { human, key } = payload
  const syncDir = dirname(file)
  const original = readFileSync(configPath, 'utf8')
  const manager = await loadConfig(configPath)
  const target = manager.inboxes?.find(t => t.mode === 'direct' && t.bot === bot && t.human === human)
  if (!manager.inboxEnabled || !target || !homeId || !payload.changes.every(row => inScope(manager, row.repo)))
    throw Error('invalid scope')
  const id = digest([manager.host, manager.account])
  const stateFile = join(dirname(syncDir), id + '.json')
  const directory = join(syncDir, 'items-' + digest([id, human, bot]))

  // A newer scan may have replaced this PR while another row of this very
  // batch is still current. Revalidate each one, including before every write.
  function authorize({ repo, number, revision }) {
    if (readFileSync(configPath, 'utf8') !== original) return false
    const info = lstatSync(stateFile)
    if (!info.isFile() || info.uid !== process.getuid() || (info.mode & 0o077)) return false
    const state = JSON.parse(readFileSync(stateFile, { encoding: 'utf8', flag: constants.O_RDONLY | constants.O_NOFOLLOW }))
    const ref = repo.toLowerCase() + '#' + number
    const item = state.queue?.[inboxKey({ id }, human, { homeId }, ref)]
    return state.id === id && item?.kind === 'inbox' && item.human === human && item.prKey === ref &&
      item.bot === bot && item.homeId === homeId && item.batchKey === key && item.revision === revision &&
      ['unknown', 'accepted'].includes(item.status)
  }

  return sync({ scope: manager, config: { host: manager.host, human, botId: bot.slice(4), syncDir },
    directory, payload, run, authorize, lock, apply: true })
}

if (process.argv[1] && pathToFileURL(realpathSync(process.argv[1])).href === import.meta.url) {
  try {
    if (process.argv.length !== 3) throw Error()
    const result = await applyDirect(process.argv[2])
    console.log(JSON.stringify(result))
    if (result.results.some(row => row.error || ['protected', 'stale'].includes(row.action))) process.exitCode = 1
  } catch {
    console.error('PR sync stopped. Check the manager settings, sync request and execution permissions.')
    process.exitCode = 1
  }
}
