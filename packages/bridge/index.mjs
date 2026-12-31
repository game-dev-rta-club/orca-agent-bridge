import { normalize, lower, rulesFor, inScope, loadConfig } from './config.mjs'
import { digest, withStore, pending } from './store.mjs'
import { prKey, observe, deliverEvents, syncChanges, scanStart, pinInboxes } from './outbox.mjs'
import { checkReminders } from './reminders.mjs'
import { speaker, reminderIds } from '../collector/messages.mjs'
import { usesMarkers } from '../collector/agent.mjs'

export { loadConfig } from './config.mjs'
export { listPending, resolvePending } from './store.mjs'

const epoch = '1970-01-01T00:00:00Z'

async function connect(config, options) {
  if (process.env.GH_HOST && lower(process.env.GH_HOST) !== config.host) throw Error('HOST_MISMATCH')
  const {createGithub} = await import('../github/index.mjs')
  return createGithub({account:config.account, include:config.include,
    exclude:config.exclude, ...options})
}

function knownPrs({state,config,targets,started}) {
  const known = new Map()
  const reconcile = Object.values(state.tracked).filter(t =>
    (t.reconcile ?? t.open) || Date.parse(t.recheckUntil) >= Date.parse(started))
  const assigned = Object.values(state.synced ?? {}).filter(x => x.assigned && targets.some(t =>
    t.human === x.human && (x.homeId ? t.homeId === x.homeId : t.bot === x.bot)))
  for (const row of [...reconcile, ...assigned, ...Object.values(state.queue)]) {
    if (!inScope(config,row.repo)) continue
    known.set(prKey(row), {repo:row.repo, number:row.number})
  }
  return [...known.values()]
}

async function scan({config, github, verify, mode, prNumber, targets}, since, known) {
  await verify()
  const options = {include:config.include,exclude:config.exclude,since,known}
  if (prNumber !== undefined) options.prNumber = prNumber
  if (mode !== 'collect' && mode !== 'watch') {
    options.assignees = [...new Set([config.human,...targets.map(x=>x.human)])]
    // An unassigned, open agent PR is still eligible for reminders. Its
    // footer becomes available only in the detail fetch.
    options.watchAuthors = [...new Set([...config.agents, ...(config.agentMarkers?.authors ?? [])])]
  }
  const {prs,through,complete} = await github.scan(options)
  if (complete !== true || !Array.isArray(prs) || !Number.isFinite(Date.parse(through)) ||
      (since && Date.parse(through) < Date.parse(since))) throw Error('INCOMPLETE_SCAN')
  const found = new Map()
  for (const pr of prs) {
    if (!inScope(config,pr.repo) || (prNumber !== undefined && pr.number !== prNumber)) throw Error('OUT_OF_SCOPE')
    if (found.has(prKey(pr))) throw Error('DUPLICATE_PR')
    found.set(prKey(pr), pr)
  }
  // A delta-only source may omit unchanged PRs. Reconcile resolution and
  // assignment even when updatedAt has not moved. Never infer closure.
  for (const ref of known) {
    if (found.has(prKey(ref))) continue
    if (!inScope(config,ref.repo)) throw Error('OUT_OF_SCOPE')
    const current = await github.getPr(ref.repo, ref.number)
    if (prKey(current) !== prKey(ref)) throw Error('WRONG_PR')
    found.set(prKey(ref), current)
  }
  await verify()
  return {prs:[...found.values()], through}
}

function snapshot(pr, {config, inbox, collector, now}) {
  const events = collector.eventsFor(pr)
  const assessment = inbox.assess(pr,config,now)
  const collected = collector.collect(pr,rulesFor(config,pr.repo))
  return {pr, events, collected, assessment, collector}
}

function rows(snapshots, state, config) {
  const result = []
  for (const [id, {pr, assessment, events, collector}] of snapshots) {
    if (pr.state !== 'open' || !assessment.visible) continue
    result.push({
      repo:pr.repo, number:pr.number, title:pr.title, url:pr.url, updatedAt:pr.updatedAt,
      ciState:pr.ciState ?? null, human:assessment.human.length, agent:assessment.agent.length,
      action:assessment.human[0]?.kind ?? null,
      ...(assessment.human[0]?.kind === 'stale' && {staleMinutes:assessment.human[0].staleMinutes}),
      humanTodos:assessment.human.map(({kind,url}) => ({kind,url})),
      agentTodos:assessment.agent.map(({url,nudged,ambiguous}) => ({url,nudged,ambiguous})),
      reminded:!!state.posted[id]?.length || events.some(e => collector.classify?.(e,config) === 'reminder'),
    })
  }
  return result.sort((a,b) => a.updatedAt.localeCompare(b.updatedAt))
}

async function cycle(ctx) {
  const {state, config, mode, since, deliver, syncInbox, writeReminders} = ctx
  const incremental = mode === 'monitor' || mode === 'watch'
  ctx.started = ctx.now ?? new Date().toISOString()
  const from = incremental ? scanStart(ctx) : mode === 'collect' ? since ?? epoch : null
  if (syncInbox) await pinInboxes(ctx)
  const {prs,through} = await scan(ctx,from,incremental ? knownPrs(ctx) : [])
  ctx.now ??= new Date().toISOString()
  const snapshots = new Map(prs.map(pr => [prKey(pr), snapshot(pr,ctx)]))
  ctx.snapshots = snapshots
  const result = { through, complete:true, scanned:prs.length,
    warnings:ctx.warnings, matches:[], reminders:[] }
  if (mode === 'collect') {
    for (const {pr,collected} of snapshots.values()) {
      for (const match of collected) {
        if (Date.parse(match.event.createdAt) >= Date.parse(from)) result.matches.push({...match,prUrl:pr.url})
      }
    }
  }
  if (mode === 'monitor' || mode === 'remind' || mode === 'inbox') {
    if (!incremental) {
      const open = new Set(prs.filter(pr => pr.state === 'open').map(prKey))
      for (const key of Object.keys(state.timers)) if (!open.has(key)) delete state.timers[key]
    }
    // A final pre-post read can reveal a new representative, assignment
    // or resolution. Use that observation for all remaining decisions.
    result.reminders = await checkReminders(ctx, prs, writeReminders,
      fresh => snapshots.set(prKey(fresh),snapshot(fresh,ctx)))
    result.inbox = rows(snapshots,state,config)
  }
  if (incremental) result.matches = observe(ctx,through)
  // Expose the turn classification without changing the legacy event schema,
  // rule matching, receipt keys or the original GitHub comment text.
  for (const match of result.matches) {
    const e = match.event
    if (e.type === 'comment' && usesMarkers(config, e.repo)) {
      match.event = { ...e, speaker:reminderIds(e,config) ? 'reminder' : speaker(e,config) }
    }
  }
  if (deliver) await deliverEvents(ctx)
  if (syncInbox) await syncChanges(ctx)
  // The outbox has already checkpointed every acceptance. Reactions are
  // best-effort and cannot block a notification or undo its receipt.
  if (ctx.reactions.length && await ctx.beforeDelivery()) {
    try { await ctx.github.reactOnReceipt(ctx.reactions,ctx.beforeDelivery) }
    catch (error) {
      ctx.warnings.push({code:'REACTION_FAILED'})
      if (error?.code === 'GITHUB_RATE_LIMIT') ctx.onRateLimit(error)
    }
  }
  result.pending = pending(state,config)
  return result
}

/**
 * One shared GitHub scan. Only monitor accepts delivery adapters. A caller
 * can only post reminders through the explicit manual remind command.
 * @param {{config:object,stateDir?:string,github?:object,now?:string,
 *   deliver?:Function,syncInbox?:Function,inboxBot?:string,writeReminders?:boolean,
 *   mode?:'monitor'|'inbox'|'remind'|'collect'|'watch',since?:string,
 *   watchState?:object,inbox?:object,collector?:object,prNumber?:number,
 *   deliveryTimeoutMs?:number,canWrite?:Function,signal?:AbortSignal}} options
 */
export async function runOnce(options) {
  const {mode='monitor', writeReminders:requested=false, deliver, prNumber, deliveryTimeoutMs=60000} = options
  // Ignore the legacy monitor flag even if an old host still supplies true.
  const writeReminders = mode === 'remind' && requested === true
  if (!['monitor','inbox','remind','collect','watch'].includes(mode) ||
      (mode !== 'monitor' && (deliver || options.syncInbox)) ||
      typeof requested !== 'boolean' || (requested && !['monitor','remind'].includes(mode)))
    throw Error('INVALID_MODE')
  // Programmatic callers can supply their legacy inbox as a callback.
  const legacy = { inboxBot: options.inboxBot || !!options.syncInbox }
  const config = normalize(options.config,legacy)
  if (!Number.isSafeInteger(deliveryTimeoutMs) || deliveryTimeoutMs <= 0 || deliveryTimeoutMs > 2147483647)
    throw Error('INVALID_TIMEOUT')
  if (prNumber !== undefined && (!['watch','collect'].includes(mode) || config.include?.length !== 1 ||
      !inScope(config,config.include[0]) || !Number.isInteger(prNumber) || prNumber < 1 || prNumber > 2147483647))
    throw Error('INVALID_PR')
  const warnings = [...(config.warnings ?? [])]
  // Pausing Needs You keeps the destinations and last confirmed revisions intact.
  const syncInbox = config.inboxEnabled ? options.syncInbox : undefined
  const targets = config.inboxEnabled ? (config.inboxes ?? [{human:config.human,bot:options.inboxBot}]) : []
  const original = digest(config)
  let stopped = false
  // The same GitHub snapshot feeds every Orca destination. Its viewer was
  // checked on both sides of scan(). Recheck local permissions per send,
  // but reserve a fresh network identity check for GitHub mutations.
  const checkPermission = async githubWrite => {
    if (stopped) return false
    try {
      options.signal?.throwIfAborted()
      if (options.canWrite && await options.canWrite() !== true) throw Error()
      if (githubWrite) await verify()
      if (config.configPath && digest(await loadConfig(config.sourcePath ?? config.configPath,legacy)) !== original)
        throw Error()
      if (digest(normalize(options.config,legacy)) !== original || digest(config) !== original ||
          (writeReminders && options.writeReminders !== true) ||
          options.canWrite && await options.canWrite() !== true) throw Error()
      options.signal?.throwIfAborted()
      return true
    } catch {
      stopped = true
      warnings.push({code:'WRITE_BLOCKED'})
      return false
    }
  }
  const guard = () => checkPermission(true)
  // Capture rate limits even if a write is optional or its outcome is unknown.
  const onRateLimit = error => {
    if (!warnings.some(w => w.code === 'GITHUB_RATE_LIMIT'))
      warnings.push({code:'GITHUB_RATE_LIMIT',retryAfterMs:error.retryAfterMs})
  }
  const github = options.github ?? await connect(config, {
    allowWrite:writeReminders, beforeWrite:guard, onRateLimit, signal:options.signal,
    allowReactions:mode === 'monitor' && !!deliver && config.notifyAgent && config.reactOnReceipt
  })
  const verify = async () => {
    const login = await github.viewer()
    if (typeof login !== 'string' || lower(login) !== config.account) throw Error('ACCOUNT_MISMATCH')
  }
  const ctx = {mode, config, github, verify, writeReminders, deliver, syncInbox, guard, warnings, targets,
    beforeDelivery: () => checkPermission(false), reactions:[], onRateLimit,
    prNumber, deliveryTimeoutMs, inboxBot:options.inboxBot,
    inbox:options.inbox ?? await import('../inbox/index.mjs'),
    collector:options.collector ?? await import('../collector/index.mjs'),
    now:options.now, since:options.since}
  if (mode === 'watch' || mode === 'collect') {
    // CLI extraction never advances the plugin's cursor or touches its outbox.
    const id = digest([config.host,config.account,config.include,config.exclude,prNumber])
    const memory = options.watchState ?? {}
    const state = memory.id === id ? structuredClone(memory) :
      {id, through:null, tracked:{}, queue:{}, routes:{}, posted:{}}
    const result = await cycle({...ctx,state})
    if (mode === 'watch') Object.assign(memory,state)
    return result
  }
  return withStore({config, stateDir:options.stateDir}, (state, checkpoint) =>
    cycle({...ctx,state,checkpoint}))
}
