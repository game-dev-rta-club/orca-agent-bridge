import test from 'node:test'
import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, readFile, rename, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { dashboard, editInbox, saveDashboard, searchRepositories } from './dashboard.mjs'
import { start } from './index.mjs'
import { loadConfig } from '../../packages/bridge/config.mjs'

const id = '01234567-1234-4567-8123-123456789abc'
const bot = 'bot:' + id
const peer = { human: 'Bob', bot: 'bot:second', repos: ['Demo/Private'] }
const mine = { human: 'ALICE', bot: 'bot:gone', repos: ['Demo/Private'] }
const since = '2025-03-01T03:00:00Z'
const now = Date.parse('2026-11-01T01:02:03.450Z')
const rule = { bot: 'bot:gone', contains: '[skill-feedback]', enabledAt: since, scope: ['repo:Demo/Private'] }
const base = {
  account: 'Example', human: 'Alice', agents: ['writer'], include: ['Demo/Private', 'Demo/Other'],
  exclude: ['Demo/Other'], notifyAgent: true, notifyAgentSince: since, orca: { custom: 'retain' },
  intervalSeconds: 75, inboxes: [peer, mine], rules: [{ id: 'inline', ...rule }]
}

async function fixture(t, raw = base) {
  const dir = await mkdtemp(join(tmpdir(), 'panel-'))
  t.after(() => rm(dir, { recursive: true, force: true }))
  const configPath = join(dir, 'config.json')
  const path = join(dir, 'rules/feedback.json')
  await mkdir(join(dir, 'rules'))
  await writeFile(configPath, JSON.stringify(raw))
  await writeFile(path, JSON.stringify(rule))
  const settings = { configPath, manager: false, inboxBot: 'bot:legacy' }
  const result = { bots: [{ id, name: 'local' }, { id, name: 'remote', server: 'paired' },
    { id, name: 'client', onClient: true }, { id: 'invalid', name: 'invalid' }] }
  const cli = async args => {
    assert.deepEqual(args, ['bot', 'list', '--environment', 'local'])
    return result
  }
  const host = { call: async name => {
    if (name === 'settings.get') return { settings }
    if (name !== 'statusBar.update') throw Error('unexpected call')
  } }
  const signal = new AbortController().signal
  const ctx = { host, cli, clock: () => now, active: () => true }
  const view = async () => (await dashboard(host, cli, signal)).config
  const save = async (change, version) =>
    saveDashboard(ctx, { ...change, version: version ?? (await view()).version }, signal)
  const read = async (file = configPath) => JSON.parse(await readFile(file, 'utf8'))
  return { view, read, save, settings, result, ctx, path, configPath, signal }
}

test('feature switches preserve saved targets, timers and rule files, and set the resume boundary only once', async t => {
  const f = await fixture(t)
  const v = await f.view()
  assert.ok(v.inboxEnabled && v.collectionEnabled)
  const flag = (kind, value) => f.save({kind,value})
  assert.equal(await flag('inboxEnabled',false),'saved')
  assert.equal(await flag('collectionEnabled',false),'saved')
  assert.deepEqual(await f.read(),{...base,inboxEnabled:false,collectionEnabled:false})
  assert.equal(await flag('collectionEnabled','true'),'conflict')
  assert.equal(await f.save({kind:'collectionEnabled',value:true},v.version),'conflict')
  assert.equal(await flag('collectionEnabled',true),'saved')
  f.ctx.clock = () => now + 5000
  assert.equal(await flag('collectionEnabled',true),'saved')
  assert.equal(await flag('inboxEnabled',true),'saved')
  assert.deepEqual(await f.read(),{...base,inboxEnabled:true,collectionEnabled:true,collectionSince:'2026-11-01T01:02:04.000Z'})
  assert.deepEqual(await f.read(f.path),rule)
})

test('only local bots are offered and interval edits preserve raw settings and unavailable destinations', async t => {
  const f = await fixture(t)
  const snapshot = await f.view()
  assert.deepEqual(snapshot.bots, [{ id: bot, name: 'local', paused: false }])
  assert.equal(snapshot.intervalSeconds, 75)
  assert.equal(snapshot.inboxes[1].bot, mine.bot)
  assert.equal(snapshot.rules.length, 2)
  f.result.truncated = true
  assert.equal((await f.view()).bots, null)
  assert.equal(await f.save({ kind: 'interval', value: 10 }), 'saved')
  assert.deepEqual(await f.read(), { ...base, intervalSeconds: 10 })
  assert.deepEqual(await f.read(f.path), rule)
  for (const value of [1,15,77,2147483]) {
    assert.equal(await f.save({kind:'interval',value}),'saved')
    assert.deepEqual(await f.read(),{...base,intervalSeconds:value})
  }
  for (const value of [0,-1,'20',1.5,2147484,null,NaN,Infinity]) {
    assert.equal(await f.save({kind:'interval',value}),'conflict')
  }
  assert.deepEqual(await f.read(),{...base,intervalSeconds:2147483})
  assert.equal(await f.save({ kind: 'reaction', value: 'true' }), 'conflict')
  assert.equal(await f.save({ kind: 'inbox', bot }), 'bot')
})

test('one direct bot per user always uses the shared scope and never falls back on removal', async t => {
  const c = { human: 'alice', include: ['demo/private', 'demo/other'], exclude: ['demo/other'] }
  const raw = structuredClone(base)
  editInbox(raw, c, { bot })
  assert.deepEqual(raw.inboxes, [peer, { human:raw.human, mode:'direct', bot }])
  const f = await fixture(t)
  assert.equal(await f.save({ kind: 'inbox', bot: null }), 'saved')
  assert.deepEqual((await f.read()).inboxes, [peer])
  const empty = { human: 'alice' }
  for (const include of [undefined, [], ['demo/private'], ['demo/other']]) {
    editInbox(empty, {...c,include}, { bot })
    assert.deepEqual(empty.inboxes, [{ human: 'alice', bot, mode: 'direct' }])
  }
  editInbox(empty, c, { bot:'bot:replacement' })
  assert.deepEqual(empty.inboxes, [{ human:'alice', bot:'bot:replacement', mode:'direct' }])
  const legacy = await fixture(t, { ...base, inboxes: undefined })
  assert.equal((await legacy.view()).inboxes[0].bot, 'bot:legacy')
  assert.equal(await legacy.save({ kind: 'inbox', bot: null }), 'saved')
  assert.deepEqual((await legacy.view()).inboxes, [])
  assert.equal((await legacy.view()).inboxEnabled,true)
})

test('collector changes touch only the selected source, reject stale bot IDs and start in the next second', async t => {
  const f = await fixture(t)
  const change = { kind: 'rule', ruleId: 'feedback', bot }
  const version = (await f.view()).version
  f.result.bots[0].paused = true
  assert.equal(await f.save(change, version), 'bot')
  f.result.bots[0].paused = false
  assert.equal(await f.save(change, version), 'saved')
  const updated = { ...rule, bot, enabledAt: '2026-11-01T01:02:04.000Z' }
  assert.deepEqual(await f.read(f.path), updated)
  assert.deepEqual(await f.read(), base)
  assert.equal(await f.save({ ...change, ruleId: 'inline' }, version), 'conflict')
  assert.equal(await f.save({ ...change, ruleId: 'inline' }), 'saved')
  assert.deepEqual(await f.read(), { ...base, rules: [{ id: 'inline', ...updated }] })
  assert.equal(await f.save({ ...change, bot: null }), 'saved')
  delete updated.bot
  assert.deepEqual(await f.read(f.path), updated)
})

test('save rejects concurrent edits, unsafe files, unknown config keys and revoked requests', async t => {
  const f = await fixture(t)
  const change = { kind: 'interval', value: 30 }
  const version = (await f.view()).version
  f.ctx.active = () => false
  assert.equal(await f.save(change, version), 'conflict')
  f.ctx.active = () => true
  f.settings.manager = true
  assert.equal(await f.save(change, version), 'conflict')
  f.settings.manager = false
  const call = f.ctx.host.call
  let reads = 0
  f.ctx.host.call = async name => {
    if (++reads === 2) await writeFile(f.configPath, JSON.stringify({ ...base, future: true }))
    return call(name)
  }
  assert.notEqual(await f.save(change, version), 'saved')
  assert.deepEqual(await f.read(), { ...base, future: true })
  assert.equal(await f.view(), undefined)
  await writeFile(f.configPath, JSON.stringify(base))
  await chmod(f.configPath, 0o666)
  assert.equal(await f.save(change), 'failed')
  await chmod(f.configPath, 0o600)
  await rename(f.configPath, f.configPath + '.real')
  await symlink(f.configPath + '.real', f.configPath)
  assert.equal(await f.save(change), 'failed')
  assert.deepEqual(await f.read(), base)
})

test('only pr-skill may save and a successful edit invalidates the active poll and queues a reload', async t => {
  const f = await fixture(t)
  Object.assign(f.settings, { manager: true, stateDir: join(f.configPath, '..', 'state') })
  const handlers = {}
  const noop = () => {}
  const requests = []
  let done
  const reloaded = new Promise(resolve => { done = resolve })
  const worker = start({
    host: f.ctx.host, storage: { get: noop, set: noop }, commands: { register: noop },
    panels: { handle(name, fn) { handlers[name] = fn }, post: noop },
    settings: { onDidChange: noop }, events: { on: noop }
  }, {
    cli: f.ctx.cli, clock: f.ctx.clock, schedule: () => { if (requests.length === 2) done() }, cancel: noop,
    bridge: async () => ({
      loadConfig: () => f.read(),
      runOnce: async input => { requests.push(input) }
    })
  })
  t.after(() => worker.stop())
  await worker.ready
  const context = { panel: { surface: 'panel', contributionId: 'pr-skill' }, signal: f.signal }
  assert.throws(() => handlers['bridge.save']({}, { ...context, panel: {} }))
  const { config } = await handlers['bridge.read'](null, context)
  assert.equal(await handlers['bridge.save']({ version: config.version, kind: 'interval', value: 60 }, context), 'saved')
  assert.equal(requests[0].signal.aborted, true)
  await reloaded
  assert.equal(requests[1].config.intervalSeconds, 60)
  assert.equal((await f.read()).intervalSeconds, 60)
})

test('polls publish only real changes and keep the last warning visible until recovery',async t => {
  const f = await fixture(t,{...base,notifyAgent:false,intervalSeconds:10})
  Object.assign(f.settings,{manager:true,stateDir:join(f.configPath,'..','state')})
  let clock = now
  let wake
  let blocked
  let fail = false
  const handlers = {}, posts = [], storage = {}
  const noop = () => {}
  const worker = start({
    host:f.ctx.host, storage:{get:key=>storage[key],set:(key,value)=>{storage[key]=value}},
    commands:{register:noop},settings:{onDidChange:noop},
    panels:{handle(name,fn){handlers[name]=fn},post(event,data){posts.push({event,...data})}}
  },{
    cli:f.ctx.cli, clock:()=>clock, schedule:fn=>{wake=fn},cancel:noop,
    bridge:async ()=>({loadConfig,runOnce:async ()=>{
      if (blocked) {blocked.started.resolve(); await blocked.finish.promise}
      return {ok:!fail}
    }})
  })
  t.after(()=>{blocked?.finish.resolve();worker.stop()})
  const read = () => handlers['bridge.read'](null,{panel:{surface:'panel',contributionId:'pr-skill'},signal:f.signal})
  const poll = () => { clock+=10000;return wake() }
  await worker.ready
  const info = await read()
  for(let i=0;i<3;i++) await poll()
  assert.equal(posts.length,0)
  assert.equal(storage.lastSuccess,new Date(clock).toISOString())
  fail = true
  await poll()
  assert.equal(posts.length,1)
  assert.equal(posts[0].version,info.config.version)
  assert.deepEqual(posts[0].warnings,['Scan incomplete'])
  blocked = {started:Promise.withResolvers(),finish:Promise.withResolvers()}
  const pending = poll()
  await blocked.started.promise
  assert.deepEqual((await read()).health.warnings,['Scan incomplete'])
  blocked.finish.resolve()
  await pending
  assert.equal(posts.length,1)
  fail = false
  await poll()
  await poll()
  assert.equal(posts.length,2)
  assert.deepEqual(posts[1].warnings,[])
  assert.equal(storage.lastSuccess,new Date(clock).toISOString())
})

test('a file edit changes the health version at the next wake, including before the poll deadline', async t => {
  const f = await fixture(t, { ...base, intervalSeconds: 120, notifyAgent: false })
  Object.assign(f.settings, { manager: true, stateDir: join(f.configPath, '..', 'state') })
  const handlers = {}
  const posts = []
  const polls = []
  let wake
  let clock = now
  const noop = () => {}
  const worker = start({
    host: f.ctx.host, storage: { get: noop, set: noop }, commands: { register: noop },
    panels: { handle(name, fn) { handlers[name] = fn }, post(_, data) { posts.push(data) } },
    settings: { onDidChange: noop }, events: { on: noop }
  }, {
    cli: f.ctx.cli, clock: () => clock, schedule: fn => { wake = fn }, cancel: noop,
    bridge: async () => ({ loadConfig, runOnce: async ({ config }) => { polls.push(config) } })
  })
  t.after(() => worker.stop())
  await worker.ready
  const read = async () => (await handlers['bridge.read'](null, {
    panel: { surface: 'panel', contributionId: 'pr-skill' }, signal: f.signal
  })).config
  const first = await read()
  await writeFile(f.configPath, JSON.stringify({ ...await f.read(), intervalSeconds: 10, reactOnReceipt: true }))
  clock += 10000
  await wake()
  assert.equal(polls[1].intervalSeconds, 10)
  assert.equal(polls[1].reactOnReceipt, true)
  assert.notEqual(posts.at(-1).version, first.version)
  assert.equal(posts.at(-1).version, (await read()).version)
  await writeFile(f.configPath, JSON.stringify({ ...await f.read(), intervalSeconds: 60 }))
  clock += 10000
  await wake()
  assert.equal(polls.length, 2)
  assert.equal(posts.at(-1).version, (await read()).version)
})

test('inventory uses the same gh account, searches only names and fails closed on edits or another viewer', async t => {
  const f = await fixture(t)
  const { version } = await f.view()
  let login = 'example'
  const run = async (args, body) => {
    assert.equal(args[0], 'api')
    assert.match(JSON.parse(body).query, /query Repositories/)
    assert.doesNotMatch(body, /pullRequests|mutation|Demo/)
    return JSON.stringify({ data: { viewer: { login, repositories: {
      totalCount: 2, pageInfo: { hasNextPage: false },
      nodes: ['Demo/Other','Demo/Private'].map((nameWithOwner,i) =>
        ({ nameWithOwner, id:'repo'+i, viewerPermission:'READ' }))
    } } } })
  }
  const find = () => searchRepositories(f.ctx.host, {query:'Demo Priv',version}, f.signal,run)
  assert.deepEqual(await find(), ['demo/private'])
  login = 'different'
  await assert.rejects(find)
  login = 'example'
  await f.save({kind:'interval',value:30})
  await assert.rejects(find,/EDIT_CONFLICT/)
})

test('choosing all saves immediately, preserving individual selections, exclusions and existing bot IDs',async t => {
  const f = await fixture(t)
  const {include:selected,exclude:excluded} = await f.view()
  const scope = {kind:'scope',all:true,selected,excluded}
  assert.equal(await f.save(scope),'saved')
  const all = await f.view()
  assert.equal(all.include,null)
  assert.deepEqual(all.selectedRepos,selected)
  assert.deepEqual(all.exclude,excluded)
  assert.equal(await f.save({...scope,all:false,selected:[]}),'saved')
  const raw = await f.read()
  assert.deepEqual(raw.include,[])
  assert.deepEqual(raw.inboxes,base.inboxes)
  assert.deepEqual(raw.rules,base.rules)
  assert.equal(raw.notifyAgentSince,since)
  assert.equal(raw.scopeSince,'2026-11-01T01:02:04.000Z')
  assert.equal(await f.save({...scope,selected:[]}),'saved')
  assert.deepEqual((await f.view()).selectedRepos,[])
  assert.deepEqual((await f.view()).exclude,excluded)
  assert.equal(await f.save({...scope,all:'all'}),'conflict')
  assert.notEqual(await f.save({...scope,all:false,selected:['*']}),'saved')
})

test('pausing a custom duration keeps its minutes on disk and preserves unrelated Orca metadata',async t => {
  const f = await fixture(t,{...base,staleMinutes:97})
  for (const value of [-1,0.5,'20',null,Number.MAX_SAFE_INTEGER]) {
    assert.equal(await f.save({kind:'stale',value}),'conflict')
  }
  assert.equal(await f.save({kind:'stale',value:0}),'saved')
  assert.equal((await loadConfig(f.configPath)).staleMinutes,0)
  assert.deepEqual(await f.read(),{...base,staleMinutes:0,orca:{...base.orca,pausedStaleMinutes:97}})
  const paused = await f.view()
  assert.equal(paused.pausedStaleMinutes,97)
  assert.equal(await f.save({kind:'stale',value:paused.pausedStaleMinutes}),'saved')
  assert.deepEqual(await f.read(),{...base,staleMinutes:97})
  assert.deepEqual(await f.read(f.path),rule)
})

test('pausing and resuming preserves the implicit 24 hours without restoring a per-repository filter',async t => {
  const raw = {...base,agentMarkers:{authors:['alice'],repos:['demo/private']}}
  delete raw.orca
  const f = await fixture(t,raw)
  assert.equal((await f.view()).staleDefault,true)
  assert.equal(await f.save({kind:'stale',value:0}),'saved')
  assert.equal((await f.view()).staleMinutes,0)
  assert.equal(await f.save({kind:'stale',value:1440}),'saved')
  assert.equal((await f.view()).staleDefault,true)
  assert.deepEqual(await f.read(),raw)
})

test('agent activation, dependent reactions, stale minutes and unsupported settings are isolated',async t => {
  const f = await fixture(t)
  assert.equal(await f.save({kind:'agent',value:false}),'saved')
  assert.equal(await f.save({kind:'reaction',value:true}),'conflict')
  assert.equal(await f.save({kind:'agent',value:true}),'saved')
  assert.equal((await f.read()).notifyAgentSince,'2026-11-01T01:02:04.000Z')
  assert.equal(await f.save({kind:'reaction',value:true}),'saved')
  assert.equal((await f.read()).reactionSince,'2026-11-01T01:02:04.000Z')
  for (const value of [60,0]) {
    assert.equal(await f.save({kind:'stale',value}),'saved')
    assert.equal((await f.view()).staleMinutes,value)
  }
  const before = await f.read()
  for (const kind of ['hooks','ghGuard']) {
    assert.equal(await f.save({kind,value:true}),'conflict')
    assert.equal(f.settings[kind],undefined)
  }
  assert.equal(await f.save({kind:'writeReminders',value:true}),'conflict')
  assert.deepEqual(await f.read(),before)
})

test('the editor previews the same default as delivery, and clearing an override keeps activation intact', async t => {
  const f = await fixture(t)
  const view = await f.view()
  assert.match(view.rules[1].defaultAction,/skill to improve/)
  assert.notEqual(view.defaultPrompt,view.rules[1].defaultAction)
  const change = {kind:'rule',ruleId:'feedback',enabled:true,bot:rule.bot}
  assert.equal(await f.save({...change,nextAction:'Custom instructions'}),'saved')
  assert.equal(await f.save({...change,nextAction:''}),'saved')
  assert.deepEqual(await f.read(f.path),rule)
  assert.equal(await f.save({...change,contains:'Another string'}),'saved')
  assert.equal((await f.view()).rules[1].defaultAction,view.defaultPrompt)
  assert.equal(await f.save({...change,contains:rule.contains}),'saved')
  assert.equal((await f.view()).rules[1].defaultAction,view.defaultPrompt)
})

test('a literal feedback tag has no special prompt on new rules and old rules are untouched', async t => {
  const f = await fixture(t)
  const before = await f.view()
  const make = {kind:'rule',ruleId:null,bot,enabled:false,contains:rule.contains}
  const result = await f.save(make)
  const view = await f.view()
  const created = view.rules.find(r => r.id === result.created)
  assert.ok(created)
  assert.equal(created.notificationDefaults,'standard')
  assert.equal(created.defaultAction,view.defaultPrompt)
  assert.equal(created.nextAction,undefined)
  assert.equal(created.enabled,false)
  const change = {...make,ruleId:result.created}
  assert.equal(await f.save({...change,nextAction:'Custom instructions'}),'saved')
  assert.equal(await f.save({...change,nextAction:''}),'saved')
  const after = await f.view()
  assert.equal(after.rules.find(r=>r.id===result.created).defaultAction,view.defaultPrompt)
  assert.deepEqual(after.rules.filter(r=>r.id!==result.created),before.rules)
  assert.deepEqual(await f.read(f.path),rule)
  assert.deepEqual((await f.read()).rules[0],base.rules[0])
})

test('per-rule editing preserves file ownership, IDs, custom instructions, scope and activation',async t => {
  const f = await fixture(t)
  const nextAction = 'Review\nAct within permissions'
  const edit = {kind:'rule',ruleId:'feedback',enabled:true,bot:rule.bot,nextAction}
  assert.equal(await f.save(edit),'saved')
  assert.deepEqual(await f.read(f.path),{...rule,nextAction})
  assert.equal((await f.view()).rules[1].nextAction,nextAction)
  assert.equal(await f.save({...edit,enabled:false}),'saved')
  assert.equal((await f.read(f.path)).enabled,false)
  assert.equal(await f.save(edit),'bot')
  assert.equal(await f.save({...edit,bot,contains:'revised'}),'saved')
  assert.deepEqual(await f.read(f.path),{...rule,bot,contains:'revised',nextAction,enabledAt:'2026-11-01T01:02:04.000Z'})
  assert.equal(await f.save({kind:'deleteRule',ruleId:'feedback'}),'saved')
  assert.deepEqual(await f.read(),base)
  assert.equal((await f.view()).rules.length,1)
  const create = {...edit,ruleId:null,bot:null,contains:'sample',enabled:false}
  const result = await f.save(create)
  const added = (await f.view()).rules[1]
  assert.deepEqual(result,{created:added.id})
  assert.equal(added.enabled,false)
  assert.equal(added.notificationDefaults,undefined)
  assert.deepEqual(added.types,['comment'])
  assert.equal(await f.save({...create,ruleId:added.id,bot,enabled:true}),'saved')
  assert.equal((await f.view()).rules[1].id,added.id)
  assert.equal(await f.save({kind:'deleteRule',ruleId:added.id}),'saved')
  assert.deepEqual((await f.read()).rules,base.rules)
})

test('removing the last inline rule keeps collection open for the next choice',async t => {
  const f = await fixture(t)
  await rm(f.path)
  assert.equal((await f.view()).collectionEnabled,true)
  assert.equal(await f.save({kind:'deleteRule',ruleId:'inline'}),'saved')
  const view = await f.view()
  assert.deepEqual(view.rules,[])
  assert.equal(view.collectionEnabled,true)
})

test('typing while a poll runs never restarts GitHub or announces the old version as a conflict',async t => {
  const f = await fixture(t,{...base,notifyAgent:false,intervalSeconds:60})
  Object.assign(f.settings,{manager:true,stateDir:join(f.configPath,'..','state')})
  const handlers = {}
  const posts = []
  const started = Promise.withResolvers()
  const unblock = Promise.withResolvers()
  const noop = () => {}
  let polls = 0
  let wake
  const worker = start({
    host:f.ctx.host,storage:{get:noop,set:noop},commands:{register:noop},
    panels:{handle(name,fn){handlers[name]=fn},post(_,data){posts.push(data)}},
    settings:{onDidChange:noop},events:{on:noop}
  },{
    cli:f.ctx.cli,clock:f.ctx.clock,schedule:fn=>{wake=fn},cancel:noop,
    bridge: async () => ({loadConfig,runOnce:async input => {
      polls++
      started.resolve(input)
      await unblock.promise
    }})
  })
  t.after(() => {unblock.resolve();worker.stop()})
  const running = await started.promise
  const context = {panel:{surface:'panel',contributionId:'pr-skill'},signal:f.signal}
  const read = async () => (await handlers['bridge.read'](null,context)).config
  const original = await read()
  assert.equal(await handlers['bridge.save']({version:original.version,kind:'rule',ruleId:'feedback',
    bot:rule.bot,enabled:true,nextAction:'New instructions'},context),'saved')
  const next = await read()
  assert.notEqual(next.version,original.version)
  assert.equal(running.signal.aborted,false)
  assert.equal(await running.canWrite(),false)
  unblock.resolve()
  await worker.ready
  assert.equal(posts.at(-1).version,undefined)
  await wake()
  assert.equal(posts.at(-1).version,next.version)
  assert.equal(polls,1)
})
