import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { start } from './index.mjs'
import { loadConfig, runOnce } from '../../packages/bridge/index.mjs'
import { digest } from '../../packages/bridge/store.mjs'
import { dashboard, saveDashboard } from './dashboard.mjs'
import { agentMarker } from '../../packages/collector/agent.mjs'
import { applyDirect } from '../orca-bot/direct.mjs'

const kit = await import('orca/testing').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
})
const uid = n => 'ab000000-0000-4000-8000-00000000000' + n
const [review, feedback, reviewerHome, feedbackHome, agent] = [1,2,3,4,5].map(uid)
const description = 'private draft\n' + agentMarker + '\n<!-- orca-chat: ' + agent + ' -->'
const repo = 'example/private-sandbox'
const sha = 'a'.repeat(40)
const at = second => new Date(Date.UTC(2026, 0, 1, 0, 0, second)).toISOString()
const noop = () => {}

// Stand in for only the external CLI. The receiver still has to prove the
// live queue entry, bot identity, PR link and expected version before writing.
function itemHost() {
  const items = []
  const run = args => {
    const flag = key => args.includes(key) ? args[args.indexOf(key) + 1] : undefined
    const ok = result => ({ ok: true, result: structuredClone(result) })
    const item = items.find(i => i.number === Number(args[3]))
    switch (args[2]) {
      case 'list': return ok({ botId: review, items, counts: {} })
      case 'add': {
        const added = { number: 20 + items.length, uid: 'local-' + items.length, owner: { botId: review },
          title: flag('--title'), description: flag('--description'), links: [{ kind: 'pr', ref: repo + '#7' }],
          version: 1, question: null, snoozedUntil: null, status: 'planned' }
        items.push(added)
        return ok({ item: added })
      }
      case 'show': return ok({ item })
      case 'set': {
        assert.equal(Number(flag('--expected-version')), item.version)
        item.version += ['--description', '--comment', '--status'].filter(k => args.includes(k)).length
        item.status = flag('--status')?.replace('-', '_') ?? item.status
        item.description = flag('--description') ?? item.description
        const text = flag('--comment')
        item.question = item.status === 'needs_you' ? { text, gist: text, eventId: 'e1' } : null
        return ok({ item })
      }
      default: throw Error('unexpected item command')
    }
  }
  return { items, run }
}

test('panel reads stay local and the last feature switch pauses and resumes real monitor state', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-idle-'))
  const configPath = join(root, 'config.json')
  const stateDir = join(root, 'state')
  const settings = { configPath, stateDir, manager: true }
  await writeFile(configPath, JSON.stringify({
    account:'alice', human:'alice', agents:[], include:[repo], notifyAgent:false,
    inboxEnabled:false, collectionEnabled:false, rules:[{id:'todo', bot:'@tasks'}]
  }))
  const handlers = {}, storage = {}, requests = []
  let now = 0, wake, scheduled
  const github = {
    viewer() { requests.push('viewer'); return 'alice' },
    scan() { requests.push('scan'); return {through:at(now), complete:true, prs:[]} }
  }
  const worker = start({
    host: { call: async method => method === 'settings.get' ? {settings} : undefined },
    panels: { handle(name, fn) { handlers[name] = fn }, post:noop },
    storage: { get(key) { return storage[key] }, set(key, value) { storage[key] = value } },
    commands: { register:noop }, settings: { onDidChange:noop }
  }, {
    cli:async () => ({bots:[]}), clock:() => Date.parse(at(now)), cancel:noop,
    schedule(fn) { wake = fn; scheduled?.resolve() },
    bridge:async () => ({ loadConfig, runOnce: options => runOnce({...options, github, now:at(now)}) })
  })
  t.after(async () => { worker.stop(); await rm(root, {recursive:true, force:true}) })
  const context = {panel:{surface:'panel',contributionId:'pr-skill'}, signal:new AbortController().signal}
  const read = () => handlers['bridge.read'](null, context)
  async function toggle(value) {
    const {config:{version}} = await read()
    scheduled = Promise.withResolvers()
    assert.equal(await handlers['bridge.save']({kind:'collectionEnabled', value, version}, context), 'saved')
    await scheduled.promise
  }

  await worker.ready
  assert.equal((await read()).health.mode, 'Idle')
  now = 120
  await wake()
  assert.deepEqual(requests, [])
  assert.deepEqual(storage, {})
  await assert.rejects(readdir(stateDir), {code:'ENOENT'})

  await toggle(true)
  assert.deepEqual(requests, ['viewer','scan','viewer'])
  assert.equal(storage.lastSuccess, at(now))
  const file = join(stateDir, (await readdir(stateDir)).find(name => name.endsWith('.json')))
  const snapshot = await readFile(file, 'utf8')
  now++
  await toggle(false)
  now += 3600
  await wake()
  assert.equal((await read()).health.mode, 'Idle')
  assert.equal(requests.length, 3)
  assert.equal(await readFile(file, 'utf8'), snapshot)
  assert.equal(storage.lastSuccess, at(120))

  await toggle(true)
  assert.equal(requests.length, 6)
  assert.equal(storage.lastSuccess, at(now))
})

test('panel edits reach the poller, bundled Needs you sync, agent and collector without duplicate receipts', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-integration-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const configPath = join(root, 'config.json')
  const settings = { configPath, stateDir: join(root, 'state'), manager: false }
  const raw = { account: 'alice', human: 'alice', agents: [], include: [repo], notifyAgent: true,
    agentMarkers: { authors: ['alice'], repos: [repo] }, inboxes: [], inboxEnabled: true,
    rules: [{ id: 'feedback', contains: '[skill-feedback]', scope: ['repo:' + repo] }] }
  await writeFile(configPath, JSON.stringify(raw))
  const initial = await loadConfig(configPath)
  assert.equal(initial.intervalSeconds, 20)
  assert.equal(initial.reactOnReceipt, false)

  const handlers = {}
  const messages = []
  const received = id => messages.filter(m => m.id === id).map(m => m.body)
  const cli = async args => {
    if (args[0] === 'environment') return { environments: [] }
    assert.deepEqual(args.slice(-2), ['--environment', 'local'])
    const id = args[2].replace('orca_session_id:', '')
    switch (args.slice(0,2).join(' ')) {
      case 'bot list': return { bots: [{ id: review, name: 'Review' }, { id: feedback, name: 'SkillFeedback' }] }
      case 'bot chats': return { chats: [{ id: args[3] === review ? reviewerHome : feedbackHome, home: true, homeOf: 'owner' }] }
      case 'agent show': return { kind: 'chat', orcaSessionId: id,
        places: [{ kind: 'chat', orcaSessionId: id, hostId: 'local', worktreeId: 'demo' }] }
      case 'worktree show': return { worktree: { id: 'demo', repoId: 'local', hostId: 'local',
        linkedPR: 7, linkedItems: [], git: { head: sha } } }
      case 'repo show': return { repo: { id: 'local', kind: 'git', executionHostId: 'local',
        gitRemoteIdentity: { remoteUrl: 'https://github.com/' + repo } } }
      case 'agent send':
        messages.push({ id, body: args[3] })
        return { status: 'accepted', receipt: { requestId: 'r' + messages.length, orcaSessionId: id } }
      default: throw Error('unexpected CLI')
    }
  }
  let now = 0
  const pr = { repo, number: 7, url: 'https://github.com/' + repo + '/pull/7', state: 'open', title: 'Demo',
    author: 'Alice', body: description, assignees: [], updatedAt: at(0),
    comments: [], threads: [], headSha: sha, headRepository: repo }
  const reactions = []
  const github = { viewer: async () => 'alice',
    scan: async () => ({ through: at(now), complete: true, prs: structuredClone([pr,
      { ...pr, number: 8, url: pr.url.slice(0,-1) + '8', body: 'unmarked', comments: [] },
      { ...pr, number: 9, url: pr.url.slice(0,-1) + '9', assignees: ['bob'], comments: [] }]) }),
    reactOnReceipt: async events => reactions.push(...events.map(e => e.id)) }
  let wake
  const results = []
  const worker = start({
    host: { call: async method => method === 'settings.get' ? { settings } : undefined },
    panels: { handle(name, fn) { handlers[name] = fn }, post: noop },
    storage: { get: noop, set: noop }, commands: { register: noop },
    settings: { onDidChange: noop }, events: { on: noop }
  }, {
    cli, clock: () => Date.parse(at(now)), schedule: fn => { wake = fn }, cancel: noop,
    bridge: async () => ({ loadConfig, runOnce: async options => {
      const result = await runOnce({ ...options, github, now: at(now) })
      results.push(result)
      return result
    } })
  })
  t.after(() => worker.stop())
  await worker.ready
  const context = { panel: { surface: 'panel', contributionId: 'pr-skill' }, signal: new AbortController().signal }
  const read = () => handlers['bridge.read'](null, context)
  const save = input => handlers['bridge.save'](input, context)
  if (kit) {
    const host = kit.mockHost({ requests: { 'bridge.read': read, 'bridge.save': save,
      'skill.manage': () => ({ claude: 'installed', codex: 'absent' }) } })
    const view = await kit.mount(await import('./panel.tsx'), { panelId: 'pr-skill', host })
    try {
      for (const [label, value] of [['Check every', '10'], ['React with 👀 on delivery'],
        ['PR management bot', 'bot:' + review], ['Collection bot', 'bot:' + feedback]]) {
        if (label === 'Collection bot') {
          await view.press({label:'Edit [skill-feedback]'})
          assert.equal(view.valueOf({type:'Switch',label:' '}),true)
        }
        if (label === 'Check every') await view.type({ label }, value, { replace:true, submit:true })
        else if (value) await view.select({ label }, value)
        else await view.toggle({ label })
        if (label === 'Collection bot') {
          await view.type({ label:'Prompt' }, 'Check the target\nSuggest steps', { replace:true })
          await view.press({ text: 'Save' })
        }
        assert.equal(view.find({ text: 'Save changes' }), null)
      }
      assert.deepEqual([...view.errors, ...view.warnings, ...view.refusals], [])
    } finally { await view.unmount() }
  } else {
    for (const change of [{ kind: 'interval', value: 10 }, { kind: 'reaction', value: true },
      { kind: 'inbox', bot: 'bot:' + review },
      { kind: 'rule', ruleId: 'feedback', bot: 'bot:' + feedback, nextAction:'Check the target\nSuggest steps' }]) {
      assert.equal(await save({ ...change, version: (await read()).config.version }), 'saved')
    }
  }
  const saved = await loadConfig(configPath)
  assert.equal(saved.intervalSeconds, 10)
  assert.equal(saved.reactOnReceipt, true)
  assert.deepEqual(saved.inboxes, [{ human: 'alice', mode: 'direct', bot: 'bot:' + review }])
  assert.deepEqual(saved.rules, [{ ...raw.rules[0], bot: 'bot:' + feedback, enabledAt: at(1), nextAction:'Check the target\nSuggest steps' }])
  assert.deepEqual(messages, [])
  settings.manager = true
  const tick = async second => { now = second; await wake() }
  await tick(2)
  assert.deepEqual(results[0].inbox.map(r => r.number), [7])
  const { items, run } = itemHost()
  async function apply() {
    const message = received(reviewerHome).at(-1)
    assert.ok(message.includes("'" + resolve(import.meta.dirname, '../orca-bot/direct.mjs') + "'"))
    assert.doesNotMatch(message, /private draft|pull\/[89]|secret/)
    const file = message.match(/direct\.mjs' '([^']+)'/)[1]
    const result = await applyDirect(file, run)
    assert.equal(result.results[0].error, undefined)
  }
  assert.match(received(reviewerHome)[0], /pull\/7 — Show in Needs You/)
  await apply()
  assert.equal(items[0].status, 'needs_you')
  const original = items[0].uid
  for (const [i, body] of ['first', 'second', '[skill-feedback] secret'].entries()) {
    pr.comments.push({ body, id: 'c' + i, author: 'alice', kind: 'comment',
      createdAt: at(4 + i), url: pr.url + '#issuecomment-' + (10 + i) })
  }
  pr.updatedAt = at(6)
  await tick(11)
  assert.equal(results.length, 1)
  await tick(12)
  assert.equal(received(agent).length, 1)
  assert.match(received(agent)[0], /3 updates[\s\S]*first[\s\S]*second[\s\S]*secret/)
  assert.equal(received(feedbackHome).length, 1)
  assert.match(received(feedbackHome)[0], /Skill feedback[\s\S]*1 update[\s\S]*secret/)
  assert.match(received(feedbackHome)[0], /Next steps[\s\S]*Check the target\nSuggest steps$/)
  assert.doesNotMatch(received(agent)[0], /Suggest steps/)
  assert.match(received(reviewerHome)[1], /Remove from Needs You/)
  await apply()
  assert.deepEqual(items.map(i => [i.uid, i.status]), [[original, 'planned']])
  await tick(22)
  assert.deepEqual(results.at(-1).pending, [])
  assert.deepEqual(reactions.sort(), ['c0', 'c1', 'c2'])
  assert.equal(messages.length, 4)
  assert.equal(JSON.parse(await readFile(configPath, 'utf8')).notifyAgent, true)
})

test('a 120-second installation keeps its cursor, accepted events, missing bot IDs and custom settings', async t => {
  const root = await mkdtemp(join(tmpdir(), 'bridge-upgrade-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const configPath = join(root, 'config.json')
  const stateDir = join(root, 'state')
  const host = { call: async () => ({ settings: { configPath, stateDir } }) }
  const cli = async () => ({ bots: [] })
  const signal = new AbortController().signal
  const raw = {
    account: 'alice', human: 'alice', agents: ['writer'], intervalSeconds: 120, include: [repo],
    inboxes: [{ human: 'alice', repos: [repo], bot: 'bot:' + review }], orca: { extra: 'custom' },
    notifyAgent: true, notifyAgentSince: at(0), quietMinutes: 70, staleMinutes: 2880,
    rules: [{ id: 'feedback', contains: '[skill-feedback]', bot: 'bot:' + feedback, enabledAt: at(0) }]
  }
  await writeFile(configPath, JSON.stringify(raw))
  const url = 'https://github.com/' + repo + '/pull/1'
  const pr = { repo, number: 1, url, title: 'test', author: 'writer', assignees: [], state: 'open',
    headSha: sha, body: description,
    threads: [], updatedAt: at(5), comments: [{ author: 'alice', createdAt: at(5), kind: 'comment',
      id: 'existing', url: url + '#issuecomment-1', body: 'previously delivered' }] }
  let deliveries = 0
  const poll = async second => runOnce({ config: await loadConfig(configPath), stateDir, now: at(second),
    github: { viewer: async () => 'alice', scan: async () => ({ prs: [pr], complete: true, through: at(second) }) },
    deliver: async () => { deliveries++; return { status: 'accepted' } } })
  await poll(10)
  assert.equal(deliveries, 1)
  const history = join(stateDir, digest(['github.com', 'alice']) + '.json')
  const before = await readFile(history)
  const { config } = await dashboard(host, cli, signal)
  assert.deepEqual(config.bots, [])
  assert.equal(config.intervalSeconds, 120)
  assert.equal(await saveDashboard({ host, cli, active: () => true, clock: () => Date.parse(at(11)) },
    { version: config.version, kind: 'reaction', value: true }, signal), 'saved')
  assert.deepEqual(JSON.parse(await readFile(configPath, 'utf8')), { ...raw, reactOnReceipt: true, reactionSince: at(12) })
  assert.deepEqual(await readFile(history), before)
  await poll(130)
  assert.equal(deliveries, 1)
  const after = JSON.parse(await readFile(history, 'utf8'))
  assert.deepEqual(after.accepted, JSON.parse(before).accepted)
  assert.deepEqual(Object.values(after.scopes).map(s => s.through), [at(130)])
})

test('scope switches keep the previous cursor and opt in only new repositories, including re-adds', async t => {
  const root = await mkdtemp(join(tmpdir(),'bridge-scope-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const configPath = join(root,'config.json')
  const stateDir = join(root,'state')
  const other = 'example/another'
  const initial = { account:'alice',human:'alice',agents:['writer'],include:[repo],
    notifyAgent:true,notifyAgentSince:at(0),rules:[{id:'legacy',bot:'@reader',enabledAt:at(0)}] }
  await writeFile(configPath,JSON.stringify(initial))
  const host = {call:async()=>({settings:{configPath,stateDir}})}
  const signal = new AbortController().signal
  const cli = async()=>({bots:[]})
  const saves = async (seconds,all,selected) => {
    const {config} = await dashboard(host,cli,signal)
    const result = await saveDashboard({host,cli,active:()=>true,clock:()=>Date.parse(at(seconds))},
      {kind:'scope',version:config.version,all,selected,excluded:[]},signal)
    assert.equal(result,'saved')
  }
  const submitted = []
  const log = []
  const tick = async second => {
    const config = await loadConfig(configPath)
    const github = {viewer:async()=> 'alice',scan:async({include,since})=>{
      log.push(since)
      const prs = (include ?? [repo,other]).map(name=>{
        const url = 'https://github.com/' + name + '/pull/1'
        return {repo:name,number:1,url,title:'demo',author:'writer',assignees:[],state:'open',
          updatedAt:at(second),headSha:sha,body:description,
          threads:[],comments:[2,6,9,14,18].filter(n=>n<=second).map(n=>({
            id:name+n,kind:'comment',body:'human',author:'alice',createdAt:at(n),url:url+'#issuecomment-'+n
          }))}
      })
      return {through:at(second),complete:true,prs}
    }}
    await runOnce({config,stateDir,github,now:at(second),deliver:async({event,bot})=>{
      submitted.push([event.id,bot ?? 'agent'])
      return {status:'accepted'}
    }})
  }
  await tick(4)
  await saves(7,true,[repo])
  await tick(10)
  await saves(11,false,[])
  await tick(15)
  await saves(16,false,[repo])
  await tick(20)
  assert.deepEqual(log,[at(0),at(4),at(10),at(15)])
  for (const channel of ['agent','@reader']) {
    assert.deepEqual(submitted.filter(([,c])=>c===channel).map(([id])=>id),
      [repo+2,repo+6,repo+9,other+9,repo+18])
  }
  assert.deepEqual((await loadConfig(configPath)).rules,initial.rules)
})

test('an enabled rule waits for a bot and never delivers comments from before selection or during a pause',async t => {
  const root = await mkdtemp(join(tmpdir(),'bridge-collection-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const configPath = join(root,'config.json')
  const stateDir = join(root,'state')
  await writeFile(configPath,JSON.stringify({account:'alice',human:'alice',agents:[],include:[repo],collectionEnabled:true}))
  const host = {call:async()=>({settings:{configPath,stateDir}})}
  const cli = async()=>({bots:[{id:feedback,name:'Feedback'}]})
  const signal = new AbortController().signal
  const bot = 'bot:'+feedback
  const sent = []
  const edit = async (second,change) => {
    const {config} = await dashboard(host,cli,signal)
    return saveDashboard({host,cli,active:()=>true,clock:()=>Date.parse(at(second))},
      {kind:'rule',version:config.version,...change},signal)
  }
  const tick = async second => {
    const url = 'https://github.com/'+repo+'/pull/1'
    const pr = {repo,number:1,url,title:'demo',author:'alice',assignees:[],state:'open',body:'',
      updatedAt:at(second),headSha:sha,threads:[],comments:[2,4,5,8,10,11].filter(n=>n<=second).map(n=>({
        id:'c'+n,author:'alice',kind:'comment',body:'[skill-feedback]',createdAt:at(n),url:url+'#issuecomment-'+n
      }))}
    await runOnce({config:await loadConfig(configPath),stateDir,now:at(second),
      github:{viewer:async()=> 'alice',scan:async()=>({through:at(second),complete:true,prs:[pr]})},
      deliver:async({event,bot})=>{sent.push([event.id,bot]);return {status:'accepted'}}})
  }
  const {created:ruleId} = await edit(1,{ruleId:null,bot:null,contains:'[skill-feedback]',enabled:true})
  assert.ok(ruleId)
  await tick(3)
  assert.deepEqual(sent,[])
  assert.equal(await edit(4,{ruleId,bot,enabled:true}),'saved')
  await tick(6)
  assert.deepEqual(sent,[['c5',bot]])
  assert.equal(await edit(7,{ruleId,bot,enabled:false}),'saved')
  await tick(9)
  assert.equal(await edit(10,{ruleId,bot,enabled:true}),'saved')
  await tick(12)
  await tick(13)
  assert.deepEqual(sent,[['c5',bot],['c11',bot]])
})

test('stale changes return only the marked unassigned PR to its owner, with no extra notification or GitHub post',async t => {
  const root = await mkdtemp(join(tmpdir(),'bridge-stale-'))
  t.after(()=>rm(root,{recursive:true,force:true}))
  const configPath = join(root,'config.json')
  const stateDir = join(root,'state')
  const settings = {configPath,stateDir,writeReminders:true}
  const host = {call:async()=>({settings})}
  const signal = new AbortController().signal
  const cli = async()=>({bots:[]})
  await writeFile(configPath,JSON.stringify({account:'alice',human:'alice',agents:[],include:[repo],
    notifyAgent:true,notifyAgentSince:at(0),agentMarkers:{authors:['alice'],repos:[repo]},
    inboxes:[{human:'alice',bot:'bot:'+review,mode:'direct',repos:[repo]}]}))
  const url = 'https://github.com/'+repo+'/pull/1'
  const pr = {repo,number:1,url,title:'demo',author:'alice',assignees:[],state:'open',body:description,
    updatedAt:at(5),headSha:sha,threads:[],
    comments:[{id:'q',author:'alice',body:'fix please',kind:'comment',createdAt:at(5),url:url+'#issuecomment-1'}]}
  let posts = 0, messages = 0
  const states = []
  const poll = async second => runOnce({config:await loadConfig(configPath),stateDir,now:at(second),
    writeReminders:true,github:{viewer:async()=> 'alice',postComment:async()=>{posts++},
      scan:async()=>({prs:[pr],complete:true,through:at(second)})},
    deliver:async()=>{ messages++;return {status:'accepted'} },
    syncInbox:async ({human,changes})=>{states.push([human,changes[0].assessment.human[0]?.kind]);return {status:'applied'}}})
  const save = async value => {
    const {config} = await dashboard(host,cli,signal)
    assert.equal(await saveDashboard({host,cli,active:()=>true,clock:()=>Date.parse(at(100))},
      {kind:'stale',value,version:config.version},signal),'saved')
  }
  await poll(10)
  await save(60)
  await poll(3604)
  await poll(3605)
  await save(0)
  await poll(3606)
  assert.deepEqual(states,[['alice',undefined],['alice','stale'],['alice',undefined]])
  assert.equal(messages,1)
  assert.equal(posts,0)
})

async function ruleEditorFixture(t,initial) {
  const root = await mkdtemp(join(tmpdir(),'bridge-auto-'))
  t.after(() => rm(root,{recursive:true,force:true}))
  const configPath = join(root,'config.json')
  await writeFile(configPath,JSON.stringify(initial))
  const signal = new AbortController().signal
  const host = {call:async method => {
    assert.equal(method,'settings.get')
    return {settings:{configPath,manager:true}}
  }}
  const cli = async args => {
    assert.deepEqual(args,['bot','list','--environment','local'])
    return {bots:[{id:feedback,name:'Feedback'},{id:review,name:'Review'}]}
  }
  const read = async () => ({...await dashboard(host,cli,signal),health:{mode:'ready',lastSuccess:'',warnings:[]}})
  const saves = []
  const save = async input => {
    const result = await saveDashboard({host,cli,active:()=>true,clock:()=>Date.parse(at(2))},input,signal)
    saves.push({input,result})
    return result
  }
  const view = await kit.mount(await import('./panel.tsx'),{panelId:'pr-skill',host:kit.mockHost({requests:{
    'bridge.read':read,'bridge.save':save,'skill.manage':()=>({claude:'installed',codex:'installed'})
  }})})
  t.after(()=>view.unmount())
  const file = async () => JSON.parse(await readFile(configPath,'utf8'))
  return {configPath,read,saves,view,file}
}

if (kit) test('time inputs, paused controls and the None option round-trip through the real config file',async t => {
  const initial = {
    account:'alice',human:'alice',agents:[],intervalSeconds:75,staleMinutes:84,
    inboxes:[{human:'alice',mode:'direct',bot:'bot:'+review,repos:[repo]}],
    orca:{extra:'preserve'}
  }
  const {view,file,saves} = await ruleEditorFixture(t,initial)
  const seconds = {label:'Check every'}
  const hours = {label:'Wait time in hours'}
  const minutes = {label:'Wait time in minutes'}
  const pause = {type:'Switch',label:/^Flag PRs with no agent reply/}
  const submit = {replace:true,submit:true}
  await view.type(seconds,'0',submit)
  await view.press({text:'Reset'})
  assert.deepEqual(await file(),initial)
  await view.type(seconds,'\uff13\uff17',submit)
  await view.type(hours,'2',{replace:true})
  await view.type(minutes,'45',submit)
  const next = {...initial,intervalSeconds:37,staleMinutes:165}
  assert.deepEqual(await file(),next)
  await view.toggle(pause)
  await view.press({label:'Refresh'})
  assert.equal(view.find(hours).props.disabled,true)
  assert.equal(view.find(hours).props.value,'2')
  assert.equal(view.find(minutes).props.value,'45')
  await view.toggle(pause)
  assert.deepEqual(await file(),next)
  await view.select({label:'PR management bot'},'none')
  assert.deepEqual(await file(),{...next,inboxEnabled:true,inboxes:[]})
  assert.deepEqual(saves.map(s=>s.input.kind),['interval','stale','stale','stale','inbox'])
  assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
})

if (kit) test('word, prompt and bot stay local until Save, independently of immediate controls',async t => {
  const rule = {id:'one',types:['comment'],contains:'tag',bot:'bot:'+review,nextAction:'Original instructions'}
  const initial = {account:'alice',human:'alice',agents:[],rules:[rule],collectionEnabled:true}
  const {view,configPath,file,saves} = await ruleEditorFixture(t,initial)
  const pencil = {label:'Edit tag'}
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  const bot = {label:'Collection bot'}
  const change = async () => {
    await view.type(word,'New keyword',{replace:true,submit:true})
    await view.type(prompt,'Updated instructions',{replace:true})
    await view.select(bot,'bot:'+feedback)
  }
  await view.press(pencil)
  await change()
  await new Promise(resolve=>setTimeout(resolve,650))
  await view.settled()
  assert.equal(await readFile(configPath,'utf8'),JSON.stringify(initial))
  assert.deepEqual(saves,[])
  await view.toggle({type:'Switch',label:' '})
  assert.deepEqual((await file()).rules,[{...rule,enabled:false}])
  await view.type({label:'Check every'},'30',{replace:true,submit:true})
  assert.equal((await file()).intervalSeconds,30)
  assert.equal(view.valueOf(prompt),'Updated instructions')
  assert.equal(view.valueOf(bot),'bot:'+feedback)
  await view.press({text:'Discard changes'})
  assert.equal(saves.length,2)
  await view.press(pencil)
  assert.equal(view.valueOf(word),rule.contains)
  assert.equal(view.valueOf(prompt),rule.nextAction)
  assert.equal(view.valueOf(bot),rule.bot)
  await change()
  await view.press({text:'Save'})
  assert.equal(saves.length,3)
  assert.deepEqual((await file()).rules,[{...rule,enabled:false,contains:'New keyword',
    nextAction:'Updated instructions',bot:'bot:'+feedback,enabledAt:at(3)}])
  assert.ok(view.find({label:'Edit New keyword'}))
  assert.equal(view.find(prompt),null)
  assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
})

if (kit) test('save accepts the untouched example as one enabled rule without a bot, editable and removable by ID', async t => {
  const initial = {account:'alice',human:'alice',agents:[],include:[repo],collectionEnabled:true}
  const {configPath,read,saves,view} = await ruleEditorFixture(t,initial)
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  const pencil = {label:'Edit [todo]'}
  assert.equal(view.find(pencil),null)
  await view.press({label:'Add rule'})
  assert.equal(view.valueOf({label:'Keyword'}),'')
  assert.equal(view.valueOf(prompt),'')
  const shown = 'A new to-do was added. Please review it.'
  assert.equal(view.find(word).props.placeholder,'Example: [todo]')
  assert.equal(view.find(prompt).props.placeholder,'Example: ' + shown)
  assert.equal(view.find({text:'Use this example'}),null)
  await view.press({text:'Discard changes'})
  assert.equal(await readFile(configPath,'utf8'),JSON.stringify(initial))
  assert.equal(saves.length,0)
  await view.press({label:'Add rule'})
  await view.press({text:'Save'})
  assert.equal(saves.length,1)
  const [saved] = (await loadConfig(configPath)).rules
  assert.equal(saved.id,saves[0].result.created)
  assert.equal(saved.bot,undefined)
  assert.equal(saved.contains,'[todo]')
  assert.equal(saved.nextAction,shown)
  assert.notEqual(saved.enabled,false)
  assert.equal(saved.notificationDefaults,undefined)
  assert.equal(view.find(word),null)
  await view.press(pencil)
  assert.equal(view.valueOf(prompt),shown)
  await view.press({text:'Reset'})
  assert.equal(saves.length,1)
  assert.equal(view.valueOf(prompt),'')
  assert.equal(view.find(prompt).props.placeholder,'')
  assert.equal(view.find({text:'Reset'}),null)
  await view.press({text:'Save'})
  const {config} = await read()
  await view.press(pencil)
  assert.equal(view.find({text:config.defaultPrompt}),null)
  assert.equal(config.rules[0].nextAction,undefined)
  assert.equal(config.rules[0].defaultAction,config.defaultPrompt)
  assert.equal(config.rules[0].id,saved.id)
  await view.type(word,'',{replace:true})
  await view.press({text:'Delete'})
  await view.press({text:'Delete rule'})
  assert.equal(saves.length,3)
  assert.equal(saves[2].input.ruleId,saved.id)
  assert.deepEqual((await loadConfig(configPath)).rules,[])
  assert.equal(view.find(pencil),null)
  assert.ok(view.find({label:'Add rule'}))
  assert.equal(view.find({text:'View example'}),null)
  assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
})

if (kit) test('deletion uses the saved ID after clearing the input, preserving same-word siblings and rejecting stale versions',async t => {
  const first = {id:'first',types:['comment'],contains:'[todo]',bot:'bot:'+review,nextAction:'Keep this rule'}
  const initial = {account:'alice',human:'alice',agents:[],include:[repo],rules:[first],collectionEnabled:true}
  const {view,file,saves,configPath} = await ruleEditorFixture(t,initial)
  const word = {label:'Keyword'}
  const pencil = {label:'Edit [todo]'}
  await view.press({label:'Add rule'})
  await view.select({label:'Collection bot'},'bot:'+feedback)
  assert.deepEqual(await file(),initial)
  await view.press({text:'Save'})
  const before = await file()
  assert.equal(before.rules.length,2)
  assert.equal(before.rules[1].bot,'bot:'+feedback)
  assert.notEqual(before.rules[1].enabled,false)
  assert.equal(before.rules[1].contains,first.contains)
  assert.equal(before.rules[1].nextAction,'A new to-do was added. Please review it.')
  await view.press(view.findAll(pencil)[1])
  await view.type(word,'',{replace:true})
  await view.press({text:'Delete'})
  await view.press({text:'Cancel'})
  assert.equal(view.valueOf(word),'')
  assert.deepEqual(await file(),before)
  await view.press({text:'Delete'})
  await view.press({text:'Delete rule'})
  assert.equal(saves.length,2)
  assert.equal(saves[1].input.ruleId,before.rules[1].id)
  assert.deepEqual(await file(),initial)

  await view.press(pencil)
  await view.type(word,'',{replace:true})
  await view.press({text:'Delete'})
  const external = {...initial,rules:[{...first,contains:'Another condition'}]}
  await writeFile(configPath,JSON.stringify(external))
  await view.press({text:'Delete rule'})
  assert.equal(saves.at(-1).result,'conflict')
  assert.ok(view.find({text:/Settings changed/}))
  assert.deepEqual(await file(),external)
  assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
})

if (kit) test('explicit save updates the new rule, leaves an identical word untouched, and stops on a competing file edit', async t => {
  const first = {id:'existing',types:['comment'],contains:'[skill-feedback]',bot:'bot:'+review,nextAction:'Existing instructions'}
  const initial = {account:'alice',human:'alice',agents:[],include:[repo],rules:[first],collectionEnabled:false}
  const {configPath,saves,view,file} = await ruleEditorFixture(t,initial)
  const prompt = {label:'Prompt'}
  const feature = {label:'Collect PR comments'}
  assert.equal(view.valueOf(feature),false)
  await view.toggle(feature)
  assert.equal((await file()).collectionEnabled,true)
  await view.press({label:'Add rule'})
  assert.equal(view.valueOf({label:'Keyword'}),'')
  assert.equal(view.valueOf(prompt),'')
  assert.ok(view.find({text:'Save'}))
  assert.equal(view.find({label:'Collect'}),null)
  assert.equal(view.valueOf({label:'Collection bot'}),'none')
  await view.press({text:'Discard changes'})
  assert.equal(saves.length,1)
  await view.press({label:'Add rule'})
  assert.equal(view.valueOf(prompt),'')
  assert.equal(view.valueOf({label:'Keyword'}),'')
  assert.equal((await file()).rules.length,1)
  await view.type({label:'Keyword'},first.contains,{replace:true})
  await view.select({label:'Collection bot'},'bot:'+feedback)
  assert.equal((await file()).rules.length,1)
  await view.press({text:'Save'})
  await view.press(view.findAll({label:'Edit [skill-feedback]'})[1])
  const inserted = (await file()).rules[1]
  assert.equal(inserted.nextAction,undefined)
  assert.equal(inserted.notificationDefaults,'standard')
  assert.equal(view.valueOf(prompt),'')
  assert.notEqual(inserted.enabled,false)
  assert.equal(inserted.contains,first.contains)
  assert.equal(saves[1].result.created,inserted.id)
  await view.type(prompt,'First sentence',{replace:true})
  await view.type(prompt,'Two lines\nNext action',{replace:true})
  await new Promise(resolve=>setTimeout(resolve,700))
  await view.settled()
  assert.deepEqual((await file()).rules,[first,inserted])
  await view.press({text:'Save'})
  assert.equal((await file()).rules[1].nextAction,'Two lines\nNext action')
  assert.equal(view.find({label:'Collect'}),null)
  await view.toggle(view.findAll({type:'Switch',label:' '})[1])
  const pencils = view.findAll({label:'Edit [skill-feedback]'})
  assert.equal(pencils.length,2)
  await view.press(pencils[1])
  const latest = await file()
  const updated = {...inserted,enabled:false,nextAction:'Two lines\nNext action'}
  assert.deepEqual(latest.rules,[first,updated])
  assert.equal(new Set(saves.map(s=>s.input.version)).size,4)
  assert.equal(saves.length,4)
  assert.ok(view.find(prompt))
  await view.type(prompt,'Do not overwrite',{replace:true})
  const external = {...latest,intervalSeconds:60}
  await writeFile(configPath,JSON.stringify(external))
  await view.press({text:'Save'})
  assert.equal(saves.at(-1).result,'conflict')
  assert.equal(view.valueOf(prompt),'Do not overwrite')
  assert.deepEqual(await file(),external)
  assert.ok(view.find({text:/Settings changed/}))
  assert.equal(view.find({text:'Save changes'}),null)
  assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
})
