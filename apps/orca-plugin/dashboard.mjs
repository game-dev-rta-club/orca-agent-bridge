import { createHash, randomUUID } from 'node:crypto'
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { lstat, open, readFile, unlink } from 'node:fs/promises'
import { lstatSync, readFileSync, renameSync } from 'node:fs'
import { isDeepStrictEqual } from 'node:util'
import { inScope, loadConfig, validateRule } from '../../packages/bridge/config.mjs'
import { createApi, repoKey } from '../../packages/github/api.mjs'
import { inventory } from '../../packages/github/discovery.mjs'
import { defaultAction, legacyFeedback } from '../../packages/orca/notice.mjs'

const uuid = /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i
const owned = info => info.uid === process.getuid() && !(info.mode & 0o022)
const editable = info => owned(info) && info.isFile() && info.nlink === 1 && (info.mode & 0o200)
const conflict = () => { throw Error('EDIT_CONFLICT') }
const validMinutes = value => Number.isSafeInteger(value) && value >= 0 && Number.isSafeInteger(value * 60000)

async function localBots(cli, signal) {
  const { bots, truncated } = await cli(['bot', 'list', '--environment', 'local'], signal)
  if (truncated || !Array.isArray(bots)) throw Error('BOT_LIST')
  const local = bots.filter(b => !b.server && !b.client && !b.onClient && typeof b.id === 'string' && uuid.test(b.id))
  if (new Set(local.map(b => b.id)).size !== local.length || local.length > 495) throw Error('BOT_LIST')
  return local.map(b => ({ id: 'bot:' + b.id, name: String(b.name || b.id).slice(0, 128), paused: !!b.paused }))
}

export function dashboardVersion(settings, config) {
  if (!config) return null
  return createHash('sha256').update(JSON.stringify([settings, config.sourceVersion, config.warnings])).digest('hex')
}

async function snapshot(settings) {
  if (!settings.configPath || !isAbsolute(settings.configPath)) conflict()
  const config = await loadConfig(settings.configPath, { inboxBot: settings.inboxBot })
  return { config, version: dashboardVersion(settings, config) }
}

export async function searchRepositories(host, { version, query }, signal, run) {
  const read = async () => {
    const result = await snapshot((await host.call('settings.get')).settings)
    if (result.version !== version || signal.aborted) conflict()
    return result.config
  }
  const { account, host:githubHost } = await read()
  if (process.env.GH_HOST && process.env.GH_HOST.toLowerCase() !== githubHost) conflict()
  if (typeof query !== 'string' || query.length > 201) conflict()
  const items = await inventory(createApi(run, account), query, signal)
  await read()
  return items
}

export async function dashboard(host, cli, signal) {
  const { settings } = await host.call('settings.get')
  const { manager, configPath, inboxBot } = settings
  const base = { manager: !!manager }
  if (!configPath || !isAbsolute(configPath)) return { ...base, error: manager || configPath ? 'path' : null }
  try {
    const { config, version } = await snapshot(settings)
    const { account, human, include, exclude, intervalSeconds, reactOnReceipt, notifyAgent, notifyAgentSince,
      quietMinutes, staleMinutes, inboxes, rules, warnings } = config
    const bots = await localBots(cli, signal).catch(() => null)
    return { ...base, config: {
      version, account, human, include: include ?? null, exclude, intervalSeconds,
      selectedRepos: include ?? config.selectedRepos ?? [],
      staleDefault: staleMinutes === undefined,
      reactOnReceipt: reactOnReceipt === true, notifyAgent, notifyAgentSince: notifyAgentSince ?? null,
      inboxEnabled:config.inboxEnabled, collectionEnabled:config.collectionEnabled,
      quietMinutes, staleMinutes: staleMinutes ?? (config.agentMarkers ? 1440 : 0), bots,
      ...(staleMinutes === 0 && validMinutes(config.orca?.pausedStaleMinutes) && {pausedStaleMinutes:config.orca.pausedStaleMinutes}),
      inboxes: inboxes ?? (inboxBot ? [{ human, bot: inboxBot }] : []),
      rules: rules.map(rule => ({ ...rule, defaultAction: defaultAction(rule) })),
      defaultPrompt: defaultAction({}),
      invalid: warnings.map(w => w.file)
    } }
  } catch { return { ...base, error: 'config' } }
}

// Only replace the current user's bot. An explicit [] also disables the legacy destination.
export function editInbox(raw, config, { bot }) {
  const targets = raw.inboxes ??= []
  const index = targets.findIndex(t => t.human.toLowerCase() === config.human)
  if (bot === null) {
    if (index >= 0) targets.splice(index, 1)
  } else {
    const target = { human: raw.human, bot, mode: 'direct' }
    if (index >= 0) targets[index] = target
    else targets.push(target)
  }
}

// GitHub timestamps have second precision. Skip the second of an opt-in.
const after = now => new Date((Math.floor(now / 1000) + 1) * 1000).toISOString()
function activate(rule, now) {
  if (!rule.enabledAt || Date.parse(rule.enabledAt) < Date.parse(after(now))) rule.enabledAt = after(now)
}

function editRule(rule, change, now) {
  const { bot, enabled, contains, nextAction } = change
  if (change.kind === 'deleteRule') return
  if (bot !== rule.bot && !(bot === null && !rule.bot)) {
    if (bot === null) delete rule.bot
    else {
      rule.bot = bot
      activate(rule, now)
    }
  }
  if (enabled !== undefined) {
    if (typeof enabled !== 'boolean') conflict()
    // A rule can collect locally without a bot. Assigning a destination above
    // starts delivery only for new comments, never the collected history.
    if (!enabled) rule.enabled = false
    else if (rule.enabled === false) {
      delete rule.enabled
      activate(rule, now)
    }
  }
  if (contains !== undefined && contains !== rule.contains) {
    if (rule.types && !rule.types.some(t => t.toLowerCase() === 'comment')) conflict()
    rule.contains = contains
    // Opt out of the historic tag defaults only when necessary. Other keywords
    // keep their existing file format, and editing a bot leaves old defaults intact.
    if (legacyFeedback(rule)) rule.notificationDefaults = 'standard'
    activate(rule, now)
  }
  if (nextAction !== undefined) {
    if (typeof nextAction !== 'string') conflict()
    if (nextAction.trim()) rule.nextAction = nextAction
    else delete rule.nextAction
  }
}

// Standalone readers still use staleMinutes: 0 to disable this check.
// Store the paused value with Orca's settings, leaving other keys intact.
function editStale(raw, config, value) {
  if (!value) {
    if (config.staleMinutes > 0 || (config.staleMinutes === undefined && config.agentMarkers)) {
      if (raw.orca === undefined) raw.orca = {}
      if (raw.orca && typeof raw.orca === 'object' && !Array.isArray(raw.orca))
        raw.orca.pausedStaleMinutes = config.staleMinutes ?? 'default'
    }
    raw.staleMinutes = 0
    return
  }
  // Preserve the implicit default when resuming the 24h limit.
  const paused = config.orca?.pausedStaleMinutes
  if (value === 1440 && config.staleMinutes === 0 && paused === 'default') delete raw.staleMinutes
  else raw.staleMinutes = value
  if (paused !== undefined) {
    delete raw.orca.pausedStaleMinutes
    if (!Object.keys(raw.orca).length) delete raw.orca
  }
}

function editScope(raw, config, { all, selected, excluded }, now) {
  if (typeof all !== 'boolean' || !Array.isArray(selected) || !Array.isArray(excluded)) conflict()
  const names = [...new Set(selected.map(repoKey))]
  const deny = [...new Set(excluded.map(repoKey))]
  if (all) {
    raw.selectedRepos = names
    delete raw.include
  } else {
    raw.include = names
    delete raw.selectedRepos
  }
  raw.exclude = deny
  // Keep a compact activation boundary for newly visible repositories only.
  // On a switch to all, the old finite selection is exempt from the new floor.
  raw.scopeOrigin ??= { include:config.include, exclude:config.exclude }
  const start = after(now)
  const fallback = all && config.include !== undefined ? start : config.scopeSince
  const floors = {}
  const keys = all ? new Set([...(config.include ?? []), ...config.exclude,
    ...Object.keys(config.repoSince ?? {})]) : names
  for (const key of keys) {
    if (deny.includes(key)) continue
    const prior = Object.hasOwn(config.repoSince ?? {}, key) ? config.repoSince[key] : config.scopeSince
    const floor = inScope(config,key) ? prior : start
    if ((floor ?? null) !== (fallback ?? null)) floors[key] = floor ?? null
  }
  if (fallback) raw.scopeSince = fallback
  raw.repoSince = floors
}

async function updateFile(path, mutate, verify, current, preserveTime = false, remove = false) {
  const parent = await lstat(dirname(path))
  const info = await lstat(path)
  if (!owned(parent) || !parent.isDirectory() || !editable(info)) throw Error('UNSAFE_FILE')
  const before = await readFile(path)
  const raw = JSON.parse(before)
  mutate(raw)
  // Exclusive sibling doubles as a lock between panels. Validate the candidate
  // with the installed parser before replacing a working configuration.
  const tmp = join(dirname(path), '.' + basename(path) + '.bridge-edit')
  const contents = Buffer.from(JSON.stringify(raw, null, 2) + '\n')
  const file = await open(tmp, 'wx', 0o600)
  let staged
  try {
    try {
      staged = await file.stat()
      await file.writeFile(contents)
      // The main file's mtime is the implicit activation time for unrelated
      // inline rules and agent notifications. sourceVersion includes the inode.
      if (preserveTime) await file.utimes(info.atimeMs / 1000, info.mtimeMs / 1000)
      await file.sync()
    } finally { await file.close() }
    await verify(tmp, raw)
    await current()
    // No await between the final comparison and atomic rename.
    const candidate = lstatSync(tmp)
    if (!editable(candidate) || candidate.ino !== staged.ino || !readFileSync(tmp).equals(contents)) conflict()
    const latest = lstatSync(path)
    if (!editable(latest) || latest.ino !== info.ino || latest.ctimeMs !== info.ctimeMs ||
        !readFileSync(path).equals(before)) conflict()
    if (remove) {
      // Retain the verified file outside the .json inventory for recovery.
      renameSync(path, path + '.' + randomUUID() + '.removed')
      await unlink(tmp)
    } else renameSync(tmp, path)
  } catch (error) {
    if (staged && lstatSync(tmp, { throwIfNoEntry: false })?.ino === staged.ino) await unlink(tmp).catch(() => {})
    throw error
  }
}

export async function saveDashboard({ host, cli, active, clock }, change, signal) {
  const current = async () => {
    const { config, version } = await snapshot((await host.call('settings.get')).settings)
    if (!active() || signal.aborted || version !== change.version) conflict()
    return config
  }
  try {
    const config = await current()
    const { kind, bot, value, ruleId } = change
    const rule = config.rules.find(r => r.id === ruleId)
    if ((kind === 'inbox' || kind === 'rule') && bot !== null &&
        (kind === 'inbox' || !rule || bot !== rule.bot || (rule.enabled === false && change.enabled))) {
      const bots = await localBots(cli, signal).catch(() => [])
      if (!bots.some(b => b.id === bot && !b.paused)) return 'bot'
    }
    if (kind === 'rule' || kind === 'deleteRule') {
      if (!rule && (ruleId !== null || kind !== 'rule' || !change.contains || typeof change.enabled !== 'boolean')) conflict()
      if (rule && Object.hasOwn(config.ruleTimes, ruleId)) {
        const dir = resolve(dirname(config.configPath), config.rulesDir ?? 'rules')
        await updateFile(join(dir, ruleId + '.json'), raw => {
          if (!isDeepStrictEqual(validateRule({ ...raw, id: ruleId }), rule)) conflict()
          editRule(raw, change, clock())
        }, (_, raw) => validateRule({ ...raw, id: ruleId }), current, true, kind === 'deleteRule')
        return 'saved'
      }
    }
    let created
    await updateFile(config.sourcePath, raw => {
      const now = clock()
      if (kind === 'interval' && Number.isSafeInteger(value) && value > 0 && value <= 2147483) raw.intervalSeconds = value
      else if (kind === 'reaction' && typeof value === 'boolean' && config.notifyAgent) {
        if (value && !raw.reactOnReceipt) raw.reactionSince = after(now)
        raw.reactOnReceipt = value
      } else if (kind === 'agent' && typeof value === 'boolean') {
        if (value && !config.notifyAgent) {
          if (!(Date.parse(raw.notifyAgentSince) >= Date.parse(after(now)))) raw.notifyAgentSince = after(now)
          if (raw.reactOnReceipt) raw.reactionSince = after(now)
        }
        raw.notifyAgent = value
      } else if (kind === 'inboxEnabled' && typeof value === 'boolean') {
        raw.inboxEnabled = value
      } else if (kind === 'collectionEnabled' && typeof value === 'boolean') {
        if (value && !config.collectionEnabled && !(Date.parse(raw.collectionSince) >= Date.parse(after(now))))
          raw.collectionSince = after(now)
        raw.collectionEnabled = value
      } else if (kind === 'stale' && validMinutes(value)) editStale(raw, config, value)
      else if (kind === 'scope') editScope(raw, config, change, now)
      else if (kind === 'inbox') {
        editInbox(raw, config, change)
        // Clearing a legacy destination should leave the parent on and the
        // empty picker visible until the user chooses a bot or switches off.
        if (!bot && config.inboxEnabled) raw.inboxEnabled = true
      } else if (kind === 'deleteRule') {
        // Do not unmask a duplicate external rule on deletion.
        if (config.warnings.some(w => w.file === ruleId + '.json')) conflict()
        raw.rules = raw.rules.filter(r => r.id !== ruleId)
        if (!raw.rules.length && config.collectionEnabled) raw.collectionEnabled = true
      } else if (kind === 'rule') {
        const target = rule ? raw.rules.find(r => r.id === ruleId) : { id: 'comment-' + randomUUID(), types: ['comment'] }
        editRule(target, change, now)
        if (!rule) {
          (raw.rules ??= []).push(target)
          created = target.id
        }
      } else conflict()
    }, tmp => loadConfig(tmp), current, true)
    // Identify the new row even when multiple rules share a search word.
    return created ? { created } : 'saved'
  } catch (error) {
    return error.message === 'EDIT_CONFLICT' || error.code === 'EEXIST' ? 'conflict' : 'failed'
  }
}
