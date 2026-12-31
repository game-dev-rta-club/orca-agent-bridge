import { isAbsolute } from 'node:path'
import { isDeepStrictEqual } from 'node:util'
import { inScope } from '../../packages/bridge/scope.mjs'
import { backoffMs } from '../../packages/github/api.mjs'
import { createCli, createDelivery, createRoutes } from '../../packages/orca/index.mjs'
import { manageSkill, skillText } from './skill.mjs'
import { dashboard, dashboardVersion, saveDashboard, searchRepositories } from './dashboard.mjs'

const bridgeModule = () => import('../../packages/bridge/index.mjs')
const normalDelay = 120000
const warningLabels = new Map([
  ['INVALID_RULE', 'Check collection rules'],
  ['UNREGISTERED_ASSIGNEE', 'Some assignees have no PR bot'],
  ['WRITE_BLOCKED', 'Settings changed. Write canceled'],
  ['REMINDER_TOO_LARGE', 'Reminder too long'],
  ['INBOX_UNVERIFIED', 'PR bot destination not verified'],
  ['REACTION_FAILED', 'Could not add the receipt reaction'],
  ['GITHUB_RATE_LIMIT', 'Waiting for the GitHub API rate limit to reset'],
  ['GITHUB_NOT_SENT', 'Post not sent to GitHub'],
  ['GITHUB_REJECTED', 'GitHub rejected the post']
])

function showWarnings(result, warnings) {
  for (const item of result?.warnings ?? []) warnings.add(warningLabels.get(item.code) ?? 'Check settings')
  for (const item of result?.pending ?? []) {
    if (item.kind === 'inbox' && item.status === 'accepted') warnings.add('PR bot accepted the request. Waiting for sync')
    else if (item.status === 'unknown') warnings.add('Delivery uncertain. Check the destination')
    else if (item.reason === 'limit') warnings.add('Delivery limit reached')
    else if (item.status === 'pending') warnings.add('Delivery pending')
  }
}

// Include entries are already selected. Check those against the same exclusion
// policy as discovery, without querying the account for its repository list.
function hasRepositories({ include, exclude }) {
  if (include === undefined) return true
  const scope = { exclude: new Set(exclude) }
  return include.some(name => inScope(scope, name))
}

/** One serial queue for activation, resume, settings, manual and periodic work. */
export function start(orca, { bridge = bridgeModule, inboxSync, skill = manageSkill,
  cli = createCli(), clock = Date.now, schedule = setTimeout, cancel = clearTimeout } = {}) {
  const routes = createRoutes(cli)
  const { host, storage } = orca
  let stopped = false
  let busy = false
  let timer
  let dirty = false
  let due = 0
  let lastFinished
  let nextManual = 0
  let retryAt = 0
  let failures = 0
  let revision = 0
  let textRevision = 0
  let controller
  let lastSuccess = ''
  let status = 'Starting'
  let lastPollWarnings = new Set()
  let started = false
  let panelRequested = false
  let panelVersion
  let lastBar
  let activity = { mode: 'Starting', warnings: [] }
  const health = () => ({ ...activity, lastSuccess })

  async function pause(error, warnings) {
    retryAt = clock() + backoffMs(error,failures++)
    warnings.add(warningLabels.get('GITHUB_RATE_LIMIT'))
    await storage.set('retryAt',retryAt)
  }

  async function display(mode, warnings, version) {
    // The settings panel only shows warnings. A heartbeat or a change to the
    // status bar timestamp must not invalidate its entire component tree.
    const labels = [...warnings].sort()
    const changed = !isDeepStrictEqual(labels, activity.warnings) ||
      (version !== undefined && version !== panelVersion)
    activity = { mode, warnings: labels }
    if (panelRequested && changed) {
      orca.panels.post('bridge.health', { ...health(), ...(version !== undefined && { version }) })
      if (version !== undefined) panelVersion = version
    }
    await updateBar(mode,warnings)
  }

  async function updateBar(mode,warnings) {
    const extra = [...warnings].join(' · ')
    const last = lastSuccess ? 'Last success ' + lastSuccess : 'No successful scans yet'
    status = [mode, last, extra].filter(Boolean).join(' / ')
    const short = lastSuccess && mode === 'Monitoring' ? ' ' + lastSuccess.slice(11, 16) + 'Z' : ''
    const problem = extra
    const bar = {
      id: 'bridge', text: ('PR · ' + mode + short + (problem ? ' ⚠' : '')).slice(0, 64),
      tone: problem ? 'warning' : 'neutral', tooltip: status.slice(0, 256)
    }
    if (!isDeepStrictEqual(bar,lastBar)) {
      await host.call('statusBar.update', bar)
      lastBar = bar
    }
  }

  async function invalidSettings(warning) {
    lastFinished = undefined
    due = clock() + normalDelay
    lastPollWarnings = new Set([warning])
    await display('Needs attention', lastPollWarnings, null)
  }

  async function tick() {
    if (stopped) return
    if (busy) { dirty = true; return }
    busy = true
    cancel(timer)
    const current = revision
    controller = new AbortController()
    const { signal } = controller
    const enabled = () => !stopped && current === revision && !signal.aborted
    try {
      const settings = structuredClone((await host.call('settings.get')).settings)
      if (!started) {
        lastSuccess = await storage.get('lastSuccess') || ''
        retryAt = Number(await storage.get('retryAt')) || 0
        started = true
      }
      if (!enabled()) return
      if (settings.manager !== true) {
        lastPollWarnings = new Set()
        await display('Local', lastPollWarnings)
        return
      }
      // An idle manager only rechecks local files. A panel change or manual
      // refresh clears the deadline, but never bypasses the delivery checks.
      if (lastFinished === undefined && clock() < due) return
      const initialText = textRevision
      let config, core
      if (!isAbsolute(settings.configPath || '') || !isAbsolute(settings.stateDir || '')) {
        await invalidSettings('Set absolute paths for the configuration and state directory')
        return
      }
      try {
        core = await bridge()
        config = await core.loadConfig(settings.configPath, { inboxBot: settings.inboxBot })
      } catch {
        if (enabled()) await invalidSettings('Check settings, authentication and scan status')
        return
      }
      if (!enabled()) return
      const { runOnce, loadConfig } = core
      // Do not report a concurrent panel text edit as a competing file edit.
      const healthVersion = () => initialText === textRevision ? dashboardVersion(settings,config) : undefined
      const delay = (config.intervalSeconds ?? 20) * 1000
      const inboxBot = config.inboxes === undefined ? settings.inboxBot : undefined
      const sync = config.inboxEnabled !== false && Boolean(config.inboxes?.length || inboxBot)
      const collect = config.collectionEnabled && config.rules.some(rule => rule.enabled !== false && rule.bot)
      if ((!config.notifyAgent && !sync && !collect) || !hasRepositories(config)) {
        lastFinished = undefined
        due = clock() + Math.min(delay, 10000)
        lastPollWarnings = new Set()
        showWarnings(config, lastPollWarnings)
        await display('Idle', lastPollWarnings, healthVersion())
        return
      }
      if (clock() < retryAt) {
        lastPollWarnings.add(warningLabels.get('GITHUB_RATE_LIMIT'))
        await display('Needs attention', lastPollWarnings, healthVersion())
        return
      }
      // Interval edits move the deadline relative to the last completed poll.
      if (due && lastFinished !== undefined) due = lastFinished + delay
      if (clock() < due) {
        await display(lastPollWarnings.size ? 'Needs attention' : 'Monitoring', lastPollWarnings, healthVersion())
        return
      }
      const warnings = new Set()
      lastPollWarnings = warnings
      // Keep the previous result visible throughout a poll.
      if (!lastBar) await updateBar('Checking', warnings)
      try {
        const initial = structuredClone(config)
        // Settings events invalidate immediately. Read both sources again to
        // cover external edits and changes whose event has not arrived yet.
        async function canWrite() {
          if (!enabled()) return false
          try {
            const latest = await loadConfig(settings.configPath, { inboxBot: settings.inboxBot })
            const fresh = (await host.call('settings.get')).settings
            if (enabled() && fresh.manager === true && isDeepStrictEqual(fresh, settings) &&
                isDeepStrictEqual(latest, initial)) return true
          } catch { /* missing or invalid files revoke this pass */ }
          warnings.add('Settings changed. Write canceled')
          return false
        }
        if (config.notifyAgent) {
          try { await routes.refresh(signal) } catch { warnings.add('Could not verify destinations') }
        }
        const { deliver, syncInbox } = createDelivery({ config, routes, cli, enabled, canWrite,
          stateDir: settings.stateDir, lifetime: signal, inboxBot, inboxSync, warn: reason => warnings.add(reason) })
        if (!enabled()) return
        const result = await runOnce({ config, configPath: settings.configPath, stateDir: settings.stateDir,
          deliver, ...(sync && { syncInbox, inboxBot }), writeReminders: false,
          signal, canWrite })
        const limit = result?.warnings?.find(item => item.code === 'GITHUB_RATE_LIMIT')
        if (limit) await pause(limit,warnings)
        else failures = 0
        if (!enabled()) return
        showWarnings(result, warnings)
        if (result?.ok === false || result?.complete === false || result?.errors?.length) {
          warnings.add('Scan incomplete')
        } else {
          lastSuccess = new Date(clock()).toISOString()
          await storage.set('lastSuccess', lastSuccess)
        }
      } catch (error) {
        if (error?.code === 'GITHUB_RATE_LIMIT') await pause(error,warnings)
        else warnings.add('Check settings, authentication and scan status')
      } finally {
        if (enabled()) {
          lastFinished = clock()
          due = lastFinished + delay
          await display(warnings.size ? 'Needs attention' : 'Monitoring', warnings, healthVersion())
        }
      }
    } catch {
      try { await display('Needs attention', new Set(['Orca API error'])) } catch { status = 'Orca API error' }
    } finally {
      busy = false
      if (!stopped) {
        // A short bounded wake check also catches laptop sleep on monotonic timers.
        const deadline = Math.max(due,retryAt)
        const wait = Math.max(1000, Math.min(due ? 10000 : 30000, deadline > clock() ? deadline - clock() : 30000))
        timer = schedule(() => tick(), dirty ? 0 : wait)
        timer?.unref?.()
        dirty = false
      }
    }
  }

  function refresh(settingsChanged = false) {
    if (!settingsChanged && !busy) {
      if (clock() < nextManual) return
      nextManual = clock() + 10000
    }
    if (settingsChanged) {
      revision++
      controller?.abort()
    }
    if (!busy || settingsChanged) due = 0
    void tick()
  }
  function handle(name, fn) {
    orca.panels?.handle(name, (input, { panel, signal }) => {
      if (stopped || signal.aborted || panel.surface !== 'panel' || panel.contributionId !== 'pr-skill')
        throw Error('Inactive bridge panel')
      return fn(input, signal)
    })
  }
  handle('skill.manage', action => skill(action))
  handle('skill.provider', ({ provider, action }) => {
    if (!['claude','codex'].includes(provider)) throw Error('Unknown provider')
    return skill(action, undefined, provider)
  })
  handle('bridge.search', (input, signal) => searchRepositories(host, input, signal))
  handle('bridge.read', async (_, signal) => {
    const info = await dashboard(host, cli, signal)
    if (!panelRequested) {
      panelRequested = true
      panelVersion = info.config?.version ?? null
    }
    try { info.skill = skillText() } catch { /* Skill errors must not hide settings. */ }
    return { ...info, health: health() }
  })
  handle('bridge.save', async (change, signal) => {
    const result = await saveDashboard({ host, cli, clock, active: () => !stopped }, change, signal)
    if ((result === 'saved' || result?.created) && !stopped) {
      // Typing pauses must not start extra GitHub scans. The next scheduled
      // pass reads the new file and the current pass checks it before sending.
      if (change.kind === 'rule' && (change.contains !== undefined || change.nextAction !== undefined)) textRevision++
      else refresh(true)
    }
    return result
  })
  orca.commands.register('bridge.status', () => status)
  orca.commands.register('bridge.refresh', () => { refresh(); return 'Check requested' })
  orca.settings.onDidChange(() => {
    refresh(true)
    if (panelRequested) orca.panels.post('bridge.changed', null)
  })
  const ready = tick()
  return { ready, stop() { stopped = true; controller?.abort(); cancel(timer) } }
}

let instance
export default function activate(orca) { instance = start(orca) }
export function deactivate() { instance?.stop() }
