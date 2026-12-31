import { digest, eventKey, inboxKey, markDelivered, markSynced } from './store.mjs'
import { lower, rulesFor } from './config.mjs'
import { agentMarker, byAgent } from '../collector/agent.mjs'
import { speaker } from '../collector/messages.mjs'
import { inboxAssignees } from '../inbox/index.mjs'

export const prKey = pr => lower(pr.repo) + '#' + pr.number
// Display edits keep the existing cursor and pending authorizations, including v0.3.1.
const route = ({notificationName,notificationDefaults,nextAction,...selectors}) => digest(selectors)
const agentRoute = config => config.notifyAgentSince ? 'agent:' + config.notifyAgentSince : 'agent'
const second = time => Math.floor(Date.parse(time) / 1000) * 1000
const quietPeriod = 30 * 60_000
const maxConsecutive = 19

// A new file can arrive between polls. Its modification time is useful only
// after initial startup. Older history requires an explicit activation date.
export function scanStart(ctx) {
  const {state,config,started,deliver,mode} = ctx
  const start = second(started)
  const previous = Date.parse(state.through)
  let since = state.through ? previous : start
  const routes = {}
  const fresh = new Set()
  const historical = new Set()
  function add(key, explicit, modified) {
    if (mode === 'monitor' && explicit) historical.add(key)
    if (state.routes[key]) {
      routes[key] = state.routes[key]
      return
    }
    const addedSinceLastPoll = previous <= Date.parse(modified) && Date.parse(modified) <= Date.parse(started)
    const activation = mode === 'monitor' && explicit || (addedSinceLastPoll && modified)
    if (!activation) fresh.add(key)
    routes[key] = activation || new Date(start).toISOString()
    since = Math.min(since,second(routes[key]))
  }
  for (const rule of config.collectionEnabled === false ? [] : config.rules) {
    if (rule.enabled === false) continue
    const modified = config.ruleTimes?.[rule.id] ?? config.changedAt
    // Reopening collection must not rewind all rules to their original start.
    // A rule installed later still has its own activation time.
    const resume = config.collectionSince
    const useResume = resume && !(Date.parse(rule.enabledAt ?? modified) >= Date.parse(resume))
    if (!rule.bot || deliver || state.routes[route(rule)])
      add(route(rule),useResume ? resume : rule.enabledAt,modified)
  }
  const agent = agentRoute(config)
  if (config.notifyAgent && (deliver || state.routes[agent]))
    add(agent,config.notifyAgentSince,config.changedAt)
  // A reaction has its own activation boundary, never a historical cursor.
  if (mode === 'monitor' && config.notifyAgent && config.reactOnReceipt) {
    add('eyes',undefined,config.changedAt)
    if (config.reactionSince) {
      routes.eyes = config.reactionSince
      fresh.delete('eyes')
    }
  }
  ctx.routes = routes
  ctx.fresh = fresh
  ctx.historical = historical
  return new Date(since).toISOString()
}

function beforeScope(config,event) {
  const name = lower(event.repo)
  const floor = Object.hasOwn(config.repoSince ?? {},name) ? config.repoSince[name] : config.scopeSince
  return floor && Date.parse(event.createdAt) < second(floor)
}

export function observe(ctx,through) {
  const {state,config,snapshots,routes,fresh,targets,historical} = ctx
  const agent = agentRoute(config)
  const matches = []
  for (const {pr,events,collected,collector,assessment} of snapshots.values()) {
    const id = prKey(pr)
    const tracked = state.tracked[id] ??= {repo:pr.repo,number:pr.number,seen:[]}
    const names = pr.assignees.map(lower)
    tracked.open = pr.state === 'open'
    tracked.reconcile = tracked.open && (names.includes(config.human) ||
      targets.some(t => names.includes(t.human)) || byAgent(pr,config))
    const seen = new Set(tracked.seen)
    const rules = rulesFor(config,pr.repo)
    function queue(event,destination) {
      const backfill = (destination.routes ?? [agent]).every(key => historical.has(key) && !state.routes[key])
      if (destination.kind === 'agent' && routes.eyes && !fresh.has('eyes') && !seen.has(event.id) &&
          Date.parse(event.createdAt) >= second(routes.eyes) &&
          (!backfill || Date.parse(event.createdAt) >= second(state.through)) &&
          event.type === 'comment' && ['comment','reply'].includes(event.kind) &&
          event.author && lower(event.author) !== 'ghost' && speaker(event,config) === 'human' &&
          !event.body.includes(agentMarker) && !event.body.includes('<!-- github-agent-bridge:reminder:')) {
        destination.eyesSince = routes.eyes
      }
      enqueue(state,pr,event,destination)
    }
    // A user-requested backfill has its own read position. An earlier scan
    // for a different rule (or just an open PR) must not consume this one.
    const processed = new Map()
    function newFor(key,event) {
      if (ctx.mode === 'monitor' && beforeScope(config,event)) return false
      if (!routes[key] || fresh.has(key) || !(Date.parse(event.createdAt) >= second(routes[key]))) return false
      if (!historical.has(key)) return !seen.has(event.id)
      if (!processed.has(key)) {
        const prior = state.routes[key] ? tracked.processed?.[key] : undefined
        processed.set(key,new Set(prior))
      }
      const ids = processed.get(key)
      if (ids.has(event.id)) return false
      ids.add(event.id)
      return true
    }
    for (const {event,ruleIds} of collected) {
      if (ctx.mode === 'monitor' && config.collectionSince &&
          !(Date.parse(event.createdAt) >= Date.parse(config.collectionSince))) continue
      const matched = rules.filter(r => ruleIds.includes(r.id) && newFor(route(r),event))
      if (matched.length) matches.push({event,ruleIds:matched.map(r => r.id),prUrl:pr.url})
      const groups = new Map()
      for (const rule of matched) {
        if (!rule.bot) continue
        if (!groups.has(rule.bot)) groups.set(rule.bot,[])
        groups.get(rule.bot).push(rule)
      }
      for (const [bot,group] of groups) queue(event,{kind:'bot',bot,routes:group.map(route)})
    }
    if (!routes[agent] || fresh.has(agent) || !state.routes[agent]) {
      delete tracked.merge
      delete tracked.recheckUntil
    }
    for (const event of events) {
      if (newFor(agent,event) || tracked.merge === event.id) {
        if (collector.shouldNotify(pr,event,config,assessment)) {
          queue(event,{kind:'agent',sessionId:collector.representative(pr)})
          if (tracked.merge === event.id) {
            delete tracked.merge
            delete tracked.recheckUntil
          }
        } else if (event.type === 'merge' && !tracked.merge) {
          // A review submitted before merge may become visible afterwards.
          tracked.merge = event.id
          tracked.recheckUntil = new Date(Date.parse(through) + 300000).toISOString()
        }
      }
      seen.add(event.id)
    }
    tracked.seen = [...seen]
    for (const key of Object.keys(tracked.processed ?? {})) {
      if (!historical.has(key) || !state.routes[key]) delete tracked.processed[key]
    }
    for (const [key,ids] of processed) (tracked.processed ??= {})[key] = [...ids]
  }
  state.routes = routes
  state.through = through
  return matches
}

const eventHash = event => digest([event.author,event.body,event.createdAt,event.url])
function enqueue(state,pr,event,destination) {
  // One agent slot per event, independent of changing representative IDs.
  const item = {prKey:prKey(pr),repo:pr.repo,number:pr.number,eventId:event.id,
    eventHash:eventHash(event),status:'pending',...destination}
  item.key = eventKey(state,item)
  if (state.accepted[item.key]) return
  const previous = state.queue[item.key]
  if (!previous) state.queue[item.key] = item
  // A changed activation time may authorize the same event again. Preserve
  // the unknown status and original receipt until an operator reconciles it.
  else if (item.routes && previous.eventHash === item.eventHash)
    previous.routes = [...new Set([...(previous.routes ?? []),...item.routes])]
}

async function bounded(ms,fn) {
  const controller = new AbortController()
  let timer
  const timeout = new Promise(resolve => {
    timer = setTimeout(() => {
      resolve(undefined)
      controller.abort()
    },ms)
  })
  try { return await Promise.race([timeout,fn(controller.signal)]) }
  catch { return undefined }
  finally { clearTimeout(timer) }
}

async function submit(ctx,batch,send) {
  const {state,checkpoint,deliveryTimeoutMs} = ctx
  if (!await ctx.beforeDelivery()) return
  for (const item of batch) item.status = 'unknown'
  // One physical message consumes one turn in the PR/destination limit.
  const limit = state.limits[batch[0].lane]
  if (limit) {
    limit.count++
    limit.at = ctx.now
  }
  await checkpoint()
  const result = await bounded(deliveryTimeoutMs,signal =>
    send(signal,async () => !signal.aborted && await ctx.beforeDelivery() && !signal.aborted))
  if (limit && result?.status === 'pending') limit.count--
  for (const item of batch) {
    if (result?.status === 'pending') item.status = 'pending'
    else if (item.kind === 'inbox' && result?.status === 'accepted') item.status = 'accepted'
    else if (item.kind === 'inbox' ? result?.status === 'applied' : result?.status === 'accepted') {
      if (item.kind === 'inbox') markSynced(state,item)
      else {
        markDelivered(state,item,'accepted')
        if (item.kind === 'agent' && ctx.config.notifyAgent && ctx.config.reactOnReceipt &&
            item.eyesSince && item.eyesSince === state.routes.eyes) {
          // Claim once across retries and restarts, including legacy queues. An interrupted
          // or rejected GitHub write must never replay an accepted delivery.
          const key = digest([state.id,'eyes',item.prKey,item.eventId])
          if (!state.accepted[key]) {
            state.accepted[key] = 'accepted'
            ctx.reactions.push(ctx.snapshots.get(item.prKey).events.find(e => e.id === item.eventId))
          }
        }
      }
      delete state.queue[item.key]
    }
  }
  await checkpoint()
}

function limited(ctx,group,destination) {
  const {state,now} = ctx
  const lane = digest([group[0].item.prKey,destination])
  const last = state.limits[lane]
  if (!last || Date.parse(now) - Date.parse(last.at) >= quietPeriod)
    state.limits[lane] = {at:now,count:0}
  const blocked = state.limits[lane].count >= maxConsecutive
  for (const {item} of group) {
    item.lane = lane
    if (blocked) item.reason = 'limit'
    else delete item.reason
  }
  return blocked
}

const receiptFor = (state,item,destination) => digest([state.id,item.prKey,item.eventId,destination])

// Bind all verified spellings before the first send. Its write-ahead
// checkpoint must protect sibling routes too, even if the process dies.
async function pinBotEvents({state,deliver,deliveryTimeoutMs},ready) {
  const homes = new Map()
  const bots = ready.filter(({item}) => item.kind === 'bot')
  for (const address of new Set(bots.map(({item}) => item.bot))) {
    if (homes.has(address)) continue
    const identity = await bounded(deliveryTimeoutMs,async signal => {
      if (deliver.identifyBot) return deliver.identifyBot(address,signal)
      if (deliver.resolveBot) return {homeId:await deliver.resolveBot(address,signal),addresses:[address]}
    })
    if (!identity?.homeId) continue
    for (const alias of identity.addresses) {
      if (!homes.has(alias)) homes.set(alias,identity.homeId)
    }
  }
  for (const entry of bots) {
    const {item} = entry
    entry.homeId = homes.get(item.bot)
    if (!entry.homeId && (deliver.resolveBot || deliver.identifyBot)) continue
    entry.destination = entry.homeId ?? 'bot:' + item.bot
    const key = receiptFor(state,item,entry.destination)
    item.receiptKey ??= item.retryReceipt ?? key
    if (item.receiptKey !== key) {
      entry.destination = undefined
      item.reason = 'destination'
    } else if (item.reason === 'destination') delete item.reason
  }
}

export async function deliverEvents(ctx) {
  const {state,snapshots,config,deliver} = ctx
  const ready = []
  for (const item of Object.values(state.queue)) {
    if (item.status !== 'pending' || !['agent','bot'].includes(item.kind)) continue
    const snapshot = snapshots.get(item.prKey)
    if (!snapshot) continue
    const {pr,events,collector,collected,assessment} = snapshot
    const event = events.find(e => e.id === item.eventId)
    if (!event || beforeScope(config,event) || item.eventHash !== eventHash(event)) continue
    const ids = collected.find(x => x.event.id === item.eventId)?.ruleIds ?? []
    let ruleIds = []
    if (item.kind === 'agent') {
      if (!config.notifyAgent) continue
      if (!collector.shouldNotify(pr,event,config,assessment)) {
        // No unanswered item from this reminder remains. Never retire
        // unknown sends or unrelated human comments on this basis.
        if (collector.classify?.(event,config) === 'reminder') {
          markDelivered(state,item,'dismiss')
          delete state.queue[item.key]
        }
        continue
      }
      if (config.notifyAgentSince && Date.parse(event.createdAt) < second(config.notifyAgentSince)) continue
      item.sessionId = collector.representative(pr)
      if (!item.sessionId) continue
    } else {
      if (config.collectionSince && !(Date.parse(event.createdAt) >= Date.parse(config.collectionSince))) continue
      ruleIds = rulesFor(config,pr.repo).filter(r =>
        ids.includes(r.id) && r.bot === item.bot && item.routes.includes(route(r))).map(r => r.id)
      if (!ruleIds.length) continue
    }
    ready.push({item,event,pr,ruleIds,destination:item.kind === 'agent' ? item.sessionId : undefined})
  }
  await pinBotEvents(ctx,ready)
  const groups = new Map()
  const unknown = new Set(Object.values(state.queue).filter(x => x.status === 'unknown').map(x => x.receiptKey))
  for (const entry of ready) {
    const {item,destination} = entry
    // Agent slots already deduplicate across representatives. Do not consume
    // a collector receipt even if the representative is the same Home Chat.
    if (item.kind === 'agent') item.receiptKey = item.key
    if (!destination || state.accepted[item.receiptKey] || unknown.has(item.receiptKey)) continue
    // Older single-event adapters must explicitly opt in before a single
    // acceptance can acknowledge several events.
    const group = deliver.batch ? JSON.stringify([item.prKey,item.kind,destination]) : item.receiptKey
    if (!groups.has(group)) groups.set(group,[])
    groups.get(group).push(entry)
  }
  for (const group of groups.values()) {
    const [{pr,homeId,destination}] = group
    if (limited(ctx,group,destination)) continue
    // Retried and backfilled items may precede newer comments in the queue.
    group.sort((a,b) => Date.parse(a.event.createdAt) - Date.parse(b.event.createdAt) ||
      (a.event.id < b.event.id ? -1 : a.event.id > b.event.id ? 1 : 0))
    const entries = group.map(({item,event,ruleIds}) => ({event,ruleIds,key:item.key,bot:item.bot ?? null}))
    // One unknown record per event and Home. Other spellings stay pinned
    // behind that receipt until acceptance or operator reconciliation.
    const primary = new Map()
    for (const {item} of group) {
      if (!primary.has(item.receiptKey)) primary.set(item.receiptKey,item)
    }
    const batch = [...primary.values()]
    await submit(ctx,batch,(signal,beforeSend) => {
      const common = {pr,homeId,sessionId:batch[0].sessionId ?? null,signal,beforeSend}
      return deliver.batch ? deliver.batch({...common,entries}) : deliver({...common,...entries[0]})
    })
  }
  // Reconcile even a sibling whose address is now offline or reassigned.
  for (const {item} of ready) {
    if (state.queue[item.key] && state.accepted[item.receiptKey]) {
      markDelivered(state,item,'accepted')
      delete state.queue[item.key]
    }
  }
}

// Resolve once for selecting historical assignments. The adapter rechecks
// the same Home Chat before staging and again before sending.
export async function pinInboxes(ctx) {
  if (!ctx.syncInbox) return
  const resolve = ctx.syncInbox.resolveBot ?? ctx.deliver?.resolveBot
  if (!resolve) return
  const targets = []
  for (const target of ctx.targets) {
    const homeId = await bounded(ctx.deliveryTimeoutMs,signal => resolve(target.bot,signal))
    if (typeof homeId !== 'string' || !homeId) {
      ctx.warnings.push({code:'INBOX_UNVERIFIED'})
      targets.push({...target,unverified:true})
    } else targets.push({...target,homeId})
  }
  ctx.targets = targets
}

function targetKey(state,{human,bot,homeId},id) {
  const address = inboxKey(state,human,bot,id)
  if (!homeId) return address
  const key = inboxKey(state,human,{homeId},id)
  // Legacy address-only records can follow the exact configured address
  // once. Never infer a match between two spellings from names alone.
  for (const records of [state.queue,state.synced]) {
    const old = records[address]
    if (!old || records[key] || old.homeId) continue
    records[key] = {...old,key,homeId}
    delete records[address]
  }
  return key
}

function nextRevision(state) {
  const revision = Math.max(1, Date.parse(state.through), (state.inboxRevision ?? 0) + 1)
  if (!Number.isSafeInteger(revision)) throw Error('INVALID_STATE')
  state.inboxRevision = revision
  return revision
}

async function applied(ctx,item) {
  if (!ctx.syncInbox.checkApplied || !item.batchKey) return false
  const {human,bot,repo,number,revision,batchKey:key} = item
  const confirmed = await bounded(ctx.deliveryTimeoutMs,signal =>
    ctx.syncInbox.checkApplied({human,bot,repo,number,revision,key,signal}))
  if (confirmed !== true) return false
  markSynced(ctx.state,item)
  delete ctx.state.queue[item.key]
  return true
}

export async function syncChanges(ctx) {
  const {state,snapshots,syncInbox,config,targets,inbox} = ctx
  const assignments = new Map()
  for (const [id,{pr}] of snapshots) {
    const assignees = inboxAssignees(pr,config).slice().sort()
    assignments.set(id,assignees)
    if (pr.state === 'open' && assignees.some(name => !config.agents.includes(lower(name)) &&
        !targets.some(t => t.human === lower(name)))) {
      if (!ctx.warnings.some(w => w.code === 'UNREGISTERED_ASSIGNEE'))
        ctx.warnings.push({code:'UNREGISTERED_ASSIGNEE'})
    }
  }
  for (const target of targets) {
    if (target.unverified) continue
    const {human,bot,homeId} = target
    const batch = []
    const assessments = new Map()
    for (const [id,{pr,assessment}] of snapshots) {
      const key = targetKey(state,target,id)
      let prior = state.queue[key]
      if (prior) prior.bot = bot
      if (prior && ['unknown','accepted'].includes(prior.status)) {
        if (await applied(ctx,prior)) prior = undefined
        else if (prior.status === 'unknown') continue
      }
      const assignees = assignments.get(id)
      const assigned = pr.state === 'open' && assignees.some(x => lower(x) === human)
      const synced = state.synced[key]
      if (!assigned && !synced && !prior) continue
      const personal = human === config.human ? assessment : inbox.assess(pr,{...config,human},ctx.now)
      const byId = (a,b) => a.id < b.id ? -1 : a.id > b.id ? 1 : 0
      const fingerprint = digest([pr.state,pr.updatedAt,assignees,
        {...personal,human:personal.human.slice().sort(byId),agent:personal.agent.slice().sort(byId)},
        pr.threads.slice().sort(byId).map(t => [t.id,t.resolved])])
      if (prior?.status === 'accepted' && prior.fingerprint === fingerprint) continue
      // A new observation supersedes an accepted but unconfirmed revision.
      // Even a return to the last applied value needs a higher revision then.
      if (!prior && synced?.fingerprint === fingerprint) continue
      if (prior?.fingerprint !== fingerprint || !Number.isSafeInteger(prior.revision)) {
        state.queue[key] = {kind:'inbox',key,bot,homeId,human,assigned,prKey:id,repo:pr.repo,number:pr.number,
          fingerprint,status:'pending',revision:nextRevision(state)}
      }
      batch.push(state.queue[key])
      assessments.set(id,personal)
    }
    // The local request is immutable. Retrying the same revisions must yield
    // the same order even when GitHub returns the rows in a different order.
    batch.sort((a,b) => a.revision - b.revision)
    for (let i = 0; i < batch.length; i += 100) {
      const items = batch.slice(i,i + 100)
      const key = digest(items.map(item => [item.key,item.revision]).sort())
      const changes = items.map(item => {
        item.batchKey = key
        const {pr} = snapshots.get(item.prKey)
        return {pr:{...pr,assignees:assignments.get(item.prKey).slice()},
          assessment:assessments.get(item.prKey),revision:item.revision}
      })
      await submit(ctx,items,(signal,beforeSend) => syncInbox({human,bot,homeId,changes,key,signal,beforeSend}))
    }
  }
}
