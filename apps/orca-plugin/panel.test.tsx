import { assert, mockHost, mount, test, type TreeSnapshot } from 'orca/testing'
import { manager, multiple } from './panel.check.ts'
import * as panel from './panel'
import type { Snapshot } from './panel'
import { catalogFor, catalogs, translate, warningText } from './locales/index.ts'
import type { Key } from './locales/en.ts'

const config = manager.config!
const save = { text:'Save changes' }
const cancel = { text:'Cancel' }
const refresh = { label:'Refresh' }
const reader = { type:'Input', label:'Check every' }
const hours = { type:'Input',label:'Wait time in hours' }
const minutes = { type:'Input',label:'Wait time in minutes' }
const submit = {replace:true,submit:true}
const parent = { label:'Notify the assigned agent' }
const inboxFeature = { type:'Switch', label:/^Track PRs that need/ }
const collectFeature = { label:'Collect PR comments' }
const eyes = { label:'React with 👀 on delivery' }
const staleSwitch = { type:'Switch', label:/^Flag PRs with no agent reply/ }
const target = { label:'PR management bot' }
const scope = { label:'Repositories' }
const pencil = {label:'Edit [skill-feedback]'}
const todoPencil = {label:'Edit [todo]'}
const todoPrompt = 'A new to-do was added. Please review it.'
const ruleBot = { label:'Collection bot' }
const ruleSwitch = { type:'Switch', label:' ' }
const enabled = { label:'Collect' }
const add = { label:'Add rule' }
const discard = { type:'Button', text:'Discard changes' }
const saveRule = { type:'Button', text:'Save' }
const remove = { type:'Button', text:'Delete' }
const confirmRemove = { type:'Button', text:'Delete rule' }
const bot = config.bots![0].id
const absent = { claude:'absent', codex:'absent' } as const
const installed = { claude:'installed', codex:'installed' } as const
const partial = { claude:'installed', codex:'absent' } as const
const requirement = {text:'Identify PRs and comments from Orca agents.'}
const installGuide = {text:'Install the skill below so Bridge can identify PRs and comments from Orca agents.'}
const scopeNote = {text:'Enabled for new chats in all projects.'}

function frames(tree: TreeSnapshot | string | null, radius: 'md' | 'lg'): TreeSnapshot[] {
  if (!tree || typeof tree === 'string') return []
  if (tree.type === 'Box' && tree.props?.border && tree.props.radius === radius) return [tree]
  return tree.children?.flatMap(child => frames(child,radius)) ?? []
}

// Find the control inside each tinted surface, independently of its text tone.
function highlights(tree: TreeSnapshot | string | null): string[] {
  if (!tree || typeof tree === 'string') return []
  if (tree.type === 'Box' && tree.props?.background === 'warning') return [JSON.stringify(tree)]
  return tree.children?.flatMap(highlights) ?? []
}

// Mirror the worker's read-after-write contract. The integration test uses
// the real file-backed dashboard, including automatic version changes.
async function fixture(info: Snapshot = manager, result: 'saved'|'failed'|'conflict' = 'saved',
  skills: typeof installed | typeof absent | typeof partial = installed, locale?: string) {
  const saves: unknown[] = []
  let current = info
  const host = mockHost({requests:{
    'bridge.read': () => JSON.parse(JSON.stringify(current)),
    'bridge.save': input => {
      saves.push(input)
      if (result !== 'saved') return result
      current = structuredClone(current)
      const c = current.config!
      const change = input
      switch (change.kind) {
        case 'interval': c.intervalSeconds = change.value; break
        case 'agent': c.notifyAgent = change.value; break
        case 'inboxEnabled': case 'collectionEnabled': c[change.kind] = change.value; break
        case 'reaction': c.reactOnReceipt = change.value; break
        case 'stale':
          c.pausedStaleMinutes = change.value ? undefined : c.staleMinutes
          c.staleMinutes = change.value
          break
        case 'scope':
          c.include = change.all ? null : change.selected
          c.selectedRepos = change.selected
          c.exclude = change.excluded
          break
        case 'inbox':
          c.inboxes = c.inboxes.filter(target => target.human !== c.human)
          if (change.bot) c.inboxes.push({bot:change.bot,human:c.human,mode:'direct'})
          break
        case 'deleteRule': c.rules = c.rules.filter(r => r.id !== change.ruleId); break
        case 'rule': {
          const created = change.ruleId === null
          const rule = created ? {id:'new-' + saves.length} as typeof c.rules[number] :
            c.rules.find(r => r.id === change.ruleId)!
          rule.bot = change.bot ?? undefined
          rule.enabled = change.enabled
          if (change.contains !== undefined) {
            rule.contains = change.contains
            rule.defaultAction = c.defaultPrompt
          }
          if (change.nextAction !== undefined) rule.nextAction = change.nextAction || undefined
          if (created) {
            c.rules.push(rule)
            return {created:rule.id}
          }
          break
        }
      }
      return 'saved'
    },
    'bridge.search': ({query}) => ['demo/one','demo/two'].filter(key => key.includes(query)),
    'skill.manage': () => skills
  }})
  const view = await mount(panel,{host,locale,theme:info === multiple ? 'light':'dark'})
  return {view,saves,close:async () => {
    assert.equal(view.find(save),null)
    assert.equal(view.find({text:/Setup required|Select a bot|Click the pencil to select a bot|Use the plus button for (rules|repositories)/}),null)
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
    await view.unmount()
  }}
}

test('four sections share one page, with agent management inside the general settings card', async () => {
  const {view,close} = await fixture(manager,'saved',absent)
  try {
    assert.deepEqual(view.findAll({type:'Heading'}).map(item=>item.text),
      ['GitHub Bridge','General','PR comments','PRs awaiting your reply','Comment collection'])
    for (const name of [parent,inboxFeature,collectFeature]) assert.equal(view.find(name)?.props.checked,true)
    const page = view.tree()
    assert.ok(page && typeof page !== 'string')
    const general = page.children?.find(child => JSON.stringify(child).includes('"General"'))
    assert.ok(general && typeof general !== 'string')
    const card = general.children?.find(child => typeof child !== 'string' && child.props?.border)
    assert.ok(card && typeof card !== 'string')
    const rows = card.children?.map(row => JSON.stringify(row)) ?? []
    assert.equal(rows.length,3)
    assert.match(rows[0],/Check every/)
    assert.match(rows[1],/Repositories/)
    assert.match(rows[2],/Agent setup.*Install the skill below.*identify PRs and comments from Orca agents.*github-agent-bridge-pr-marker/)
    const skill = frames(page,'md').find(frame => JSON.stringify(frame).includes('github-agent-bridge-pr-marker'))
    assert.ok(skill)
    assert.equal(/identify PRs and comments|Install the skill below/.test(JSON.stringify(skill)),false)
    assert.ok(view.find({text:'Adds the agent name and chat ID to the PR. Anyone who can read the PR description can see the ID in its Markdown.'}))
    assert.ok(view.find({text:'~/.claude/skills/github-agent-bridge-pr-marker/'}))
    assert.ok(view.find({text:'~/.agents/skills/github-agent-bridge-pr-marker/'}))
    assert.equal(view.find(scopeNote),null)
    assert.equal(view.findAll({text:'(User)'}).length,2)
    assert.ok(view.find({text:'The connected bot lists these PRs under Needs You.'}))
    assert.equal(rows[2].includes('"background":"muted"'),false)
    assert.ok(view.find({text:'@reader'}))
    assert.ok(view.find({text:'@alice'}))
    assert.equal(view.find({text:/Received comments and replies only|Mark matching posts|2 hooks|Scope|Assignees and sync scope|While OFF|Initially OFF|Bots on the left/}),null)
    assert.equal(view.find({text:/Monitoring|Last success|How to add|Advanced settings|Activity/}),null)
    assert.equal(view.find(save),null)
    assert.equal(view.find(reader)?.props.value,'20')
    assert.equal(view.find(scope)?.props.value,'selected')
  } finally {await close()}
})

test('each heading stays outside its card and the first switch keeps the same inset when off', async () => {
  for (const on of [true,false]) {
    const {view,close} = await fixture({...manager,config:{...config,notifyAgent:on,inboxEnabled:on,collectionEnabled:on}})
    try {
      const cards = frames(view.tree(),'lg')
      assert.equal(cards.length,4)
      assert.equal(view.findAll({type:'Heading'}).length,5)
      for (const [i,control] of [parent,inboxFeature,collectFeature].entries()) {
        const box = cards[i+1]
        assert.equal(box.props?.paddingX,cards[0].props?.paddingX)
        assert.equal(JSON.stringify(box).includes('"type":"Heading"'),false)
        assert.ok(JSON.stringify(box.children?.[0]).includes(JSON.stringify(view.find(control)?.props.label)))
        assert.equal(box.children?.length,[2,5,2][i])
        assert.equal(box.props?.background,on ? 'card' : 'muted')
      }
    } finally {await close()}
  }
})

test('separators sit between visible settings, including dependent controls and the rule editor', async () => {
  const {view,close} = await fixture()
  try {
    function rowDividers() {
      return frames(view.tree(),'lg').map(card => card.children?.map(row =>
        typeof row !== 'string' && row.children?.filter(child => typeof child !== 'string' && child.type === 'Separator').length))
    }
    assert.deepEqual(rowDividers(),[[0,1,1],[0,1],[0,1,1,1,1],[0,1]])
    assert.equal(String(view.find(inboxFeature)?.props.label),'Track PRs that need your reply')
    assert.equal(String(view.find(staleSwitch)?.props.label),'Flag PRs with no agent reply')
    await view.toggle(staleSwitch)
    assert.deepEqual(rowDividers(),[[0,1,1],[0,1],[0,1,1,1,1],[0,1]])
    assert.equal(view.find(hours)?.props.disabled,true)
    assert.equal(view.find(minutes)?.props.disabled,true)
    assert.equal(view.find(save),null)
    await view.toggle(staleSwitch)
    await view.press({label:'Add rule'})
    assert.deepEqual(rowDividers(),[[0,1,1],[0,1],[0,1,1,1,1],[0,1]])
  } finally {await close()}
})

test('general settings keep local skills available when monitoring cannot load', async () => {
  const {view,close} = await fixture({manager:true,health:manager.health,error:'config'},'saved',absent)
  try {
    assert.deepEqual(view.findAll({type:'Heading'}).map(item=>item.text),['GitHub Bridge','General'])
    assert.ok(view.find({text:/Could not read the configuration/}))
    assert.ok(view.find({text:'Agent setup'}))
    assert.deepEqual(view.findAll({text:'Install'}).map(item => item.props.tooltip),['Install skill for Claude Code','Install skill for Codex'])
    assert.equal(view.find(reader),null)
    assert.equal(view.find(pencil),null)
  } finally {await close()}
})

test('two unavailable bots remain registered on interval save and paused bots cannot be picked',async () => {
  const {view,saves,close} = await fixture({...multiple,config:{...config,bots:[multiple.config!.bots![3]]}})
  try {
    assert.equal(view.valueOf(target),'keep')
    const kept = {value:'keep',label:'Disconnected',disabled:true}
    assert.deepEqual((view.find(target)?.props.options as unknown[])[0],kept)
    assert.ok(view.find({type:'Text',text:'None'}))
    assert.equal(view.find(ruleBot),null)
    await view.press(pencil)
    assert.equal(view.valueOf(ruleBot),'keep')
    assert.deepEqual((view.find(ruleBot)?.props.options as unknown[])[0],kept)
    await view.press(discard)
    await view.type(reader,'10',submit)
    assert.equal(view.find(save),null)
    assert.equal(view.valueOf(reader),'10')
    assert.deepEqual(saves,[{kind:'interval',value:10,version:'demo'}])
  } finally {await close()}
})

test('bot menus offer one None option and distinguish duplicate names and ID prefixes',async () => {
  const info = structuredClone(manager)
  const c = info.config!
  const other = 'bot:11111111-2222-4222-8222-222222222222'
  c.bots = [
    {...c.bots![1],name:'Zed'}, {...c.bots![0],name:'Amy',id:other},
    multiple.config!.bots![3], {...c.bots![0],name:'Amy'}
  ]

  const {view,saves,close} = await fixture(info)
  try {
    const options = view.find(target)?.props.options as {value:string;label:string}[]
    assert.deepEqual(options.map(o => o.label),['None','@Amy · ' + bot.slice(4),'@Amy · ' + other.slice(4),'@Zed'])
    assert.equal(view.valueOf(target),bot)
    await view.select(target,other)
    assert.equal(view.valueOf(target),other)
    assert.deepEqual(saves,[{kind:'inbox',bot:other,version:'demo'}])
    await view.press(pencil)
    assert.deepEqual(view.find(ruleBot)?.props.options,options)
    assert.equal(view.valueOf(ruleBot),c.bots[0].id)
    assert.equal(saves.length,1)
  } finally {await close()}
})

test('the rule editor explains an empty bot menu without changing any saved destination',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,bots:[]}})
  try {
    await view.press(pencil)
    assert.deepEqual(view.find(ruleBot)?.props.options,[
      {value:'keep',label:'Disconnected',disabled:true},{value:'none',label:'None'}])
    assert.equal(view.find({text:/Create or resume a bot/}),null)
    assert.match(String(view.find(refresh)?.props.tooltip),/Create or resume a bot/)
    assert.ok(highlights(view.tree()).some(row => row.includes('Collection bot')))
    await view.press(discard)
    await view.press({label:'Add rule'})
    assert.equal(view.find(ruleBot)?.props.disabled,true)
    assert.deepEqual(view.find(ruleBot)?.props.options,[{value:'none',label:'None'}])
    assert.deepEqual(saves,[])
  } finally {await close()}
})

test('unchanged poll events never redraw the settings panel, including while a rule is open',async () => {
  let draws = 0
  let reads = 0
  const host = mockHost({requests:{
    'bridge.read': () => { reads++; return structuredClone(manager) },
    'skill.manage': () => installed
  }})
  const view = await mount({...panel,default:()=>{ draws++; return panel.default() }},{host})
  try {
    const event = {...manager.health,version:config.version}
    const timestamp = (n:number) => ({...event,lastSuccess:new Date(n*10000).toISOString()})
    const idle = draws
    for (let n=1;n<=3;n++) await view.post('bridge.health',timestamp(n))
    assert.equal(draws-idle,0)
    await view.press(add)
    await view.type({label:'Prompt'},'Partial input',{replace:true})
    const editing = draws
    for (let n=4;n<=6;n++) await view.post('bridge.health',timestamp(n))
    assert.equal(draws-editing,0)
    assert.equal(view.valueOf({label:'Prompt'}),'Partial input')
    const warning = {text:'Scan incomplete'}
    await view.post('bridge.health',{...event,warnings:['Scan incomplete']})
    assert.ok(view.find(warning))
    const warned = draws
    await view.post('bridge.health',{...timestamp(7),warnings:['Scan incomplete']})
    assert.equal(draws-warned,0)
    await view.post('bridge.health',event)
    assert.equal(view.find(warning),null)
    assert.equal(view.valueOf({label:'Prompt'}),'Partial input')
    assert.equal(reads,1)
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally {await view.unmount()}
})

test('a status update between the opening bracket and the rest of the word cannot save a partial filter',async () => {
  const {view,saves,close} = await fixture()
  const word = {label:'Keyword'}
  try {
    await view.press(pencil)
    await view.type(word,'[',{replace:true})
    await view.post('bridge.health',{...manager.health,version:config.version,lastSuccess:'2026-12-24T10:00:00Z'})
    assert.equal(view.valueOf(word),'[')
    await view.type(word,'skill-feedback]')
    await view.post('bridge.health',{...manager.health,version:config.version,warnings:['Scan incomplete']})
    assert.equal(view.valueOf(word),'[skill-feedback]')
    assert.equal(saves.length,0)
    await view.press(saveRule)
    assert.deepEqual(saves,[{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,enabled:true,contains:'[skill-feedback]',version:'demo'}])
  } finally {await close()}
})

test('external version updates refresh idle state and protect the active draft',async () => {
  const info = structuredClone(manager)
  const {view,saves,close} = await fixture(info)
  try {
    info.config = {...config,intervalSeconds:60,version:'next'}
    await view.post('bridge.health',{...manager.health,version:'next'})
    assert.equal(view.valueOf(reader),'60')
    await view.press(pencil)
    await view.type({label:'Keyword'},'Draft keyword',{replace:true})
    info.config = {...config,intervalSeconds:120,version:'new'}
    await view.post('bridge.health',{...manager.health,version:'new'})
    assert.equal(view.valueOf({label:'Keyword'}),'Draft keyword')
    assert.ok(view.find({text:/Settings changed/}))
    await view.press(refresh)
    assert.equal(view.valueOf(reader),'120')
    assert.deepEqual(saves,[])
  } finally {await close()}
})

test('failed writes retain the attempted value, with no automatic retry on failure or conflict', async () => {
  for (const issue of ['failed','conflict'] as const) {
    const {view,saves,close} = await fixture(manager,issue)
    try {
      await view.type(reader,'30',submit)
      assert.equal(view.find(reader)?.props.value,'30')
      assert.equal(!!view.find({text:'Retry'}),issue === 'failed')
      if (issue === 'conflict') await view.press({text:'Reload'})
      else await view.press({text:'Discard'})
      assert.equal(view.valueOf(reader),'20')
      assert.equal(saves.length,1)
    } finally {await close()}
  }
})

test('arbitrary seconds save after typing or Enter and invalid input never replaces an existing interval',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,intervalSeconds:75}})
  try {
    assert.equal(view.valueOf(reader),'75')
    assert.ok(view.find({text:'sec'}))
    await view.type(reader,'3',{replace:true})
    await view.type(reader,'\uff13\uff17',{replace:true})
    assert.deepEqual(saves,[])
    await new Promise(resolve => setTimeout(resolve,650))
    await view.settled()
    assert.deepEqual(saves,[{kind:'interval',value:37,version:'demo'}])
    assert.equal(view.valueOf(reader),'37')
    await view.submit(reader)
    for (const value of ['','0','-8','1.2','9e2','2sec','2147484']) {
      await view.type(reader,value,submit)
      assert.equal(view.find(reader)?.props.invalid,true)
      assert.equal(view.find(reader)?.props.disabled,false)
      assert.equal(view.valueOf(reader),value)
      assert.equal(saves.length,1)
    }
    await view.press({text:'Reset'})
    assert.equal(view.valueOf(reader),'37')
    assert.equal(view.find(parent)?.props.disabled,false)
    await view.type(reader,'2147483',submit)
    await view.type(reader,'1',submit)
    assert.deepEqual(saves.slice(1),[2147483,1].map(value=>({kind:'interval',value,version:'demo'})))
  } finally {await close()}
})

test('the time fields save one duration, keep zero distinct from off, and preserve it through both switches',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,staleMinutes:75}})
  try {
    assert.equal(view.valueOf(hours),'1')
    assert.equal(view.valueOf(minutes),'15')
    await view.type(hours,'\uff12',{replace:true})
    await view.type(minutes,'\uff14\uff15',submit)
    assert.deepEqual(saves,[{kind:'stale',value:165,version:'demo'}])
    for (const value of ['','-1','\uff11.\uff12','60','70','x']) {
      await view.type(minutes,value,submit)
      assert.equal(view.find(minutes)?.props.invalid,true)
    }
    await view.type(minutes,'0',{replace:true})
    await view.type(hours,'0',submit)
    assert.equal(view.find(staleSwitch)?.props.checked,true)
    assert.ok(view.find({text:'Set a wait time of at least 1 minute.'}))
    await view.type(hours,'2501999793',submit)
    assert.equal(view.find(hours)?.props.invalid,true)
    assert.equal(saves.length,1)
    await view.press({text:'Reset'})
    assert.equal(view.valueOf(hours),'2')
    assert.equal(view.valueOf(minutes),'45')
    for (const parent of [inboxFeature,staleSwitch]) {
      await view.toggle(parent)
      assert.equal(view.find(hours)?.props.disabled,true)
      assert.equal(view.find(minutes)?.props.disabled,true)
      assert.equal(view.find(hours)?.props.value,'2')
      assert.equal(view.find(minutes)?.props.value,'45')
      await view.toggle(parent)
      assert.equal(view.find(hours)?.props.disabled,false)
      assert.equal(view.find(minutes)?.props.disabled,false)
    }
    assert.deepEqual(saves.slice(1),[
      {kind:'inboxEnabled',value:false,version:'demo'},{kind:'inboxEnabled',value:true,version:'demo'},
      {kind:'stale',value:0,version:'demo'},{kind:'stale',value:165,version:'demo'}])
    await view.type(hours,'0',{replace:true})
    await view.type(minutes,'1',submit)
    assert.deepEqual(saves[5],{kind:'stale',value:1,version:'demo'})
  } finally {await close()}
})

test('scope is applied on selection and switching back restores both lists', async () => {
  const {view,saves,close} = await fixture(multiple)
  try {
    const names = {selected:config.include,excluded:multiple.config!.exclude}
    await view.select(scope,'all')
    assert.deepEqual(saves,[{kind:'scope',all:true,version:'demo',...names}])
    assert.equal(view.valueOf(scope),'all')
    assert.deepEqual((view.find(scope)?.props.options as unknown[])[0],{value:'all',label:'All repositories for this account'})
    assert.equal(view.find({type:'Checkbox'}),null)
    assert.equal(view.find({text:/Check to expand/}),null)
    assert.equal(view.find(cancel),null)
    assert.ok(view.find({label:'Remove sample/excluded'}))
    assert.equal(view.find({label:'Remove sample/private-sandbox'}),null)
    await view.select(scope,'selected')
    assert.equal(view.valueOf(scope),'selected')
    assert.equal(saves.length,2)
    assert.deepEqual(saves[1],{kind:'scope',all:false,version:'demo',...names})
    assert.ok(view.find({label:'Remove sample/excluded'}))
    assert.ok(view.find({label:'Remove sample/private-sandbox'}))
  } finally {await close()}
})

test('search adds and removes in place with a three-item preview and empty scope',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,include:['x/a','x/b','x/c','x/d']}})
  try {
    assert.equal(view.find({label:'Remove x/d'}),null)
    await view.press({text:'Show 1 more'})
    for (const repo of ['x/d','x/c','x/b','x/a']) await view.press({label:'Remove '+repo})
    assert.ok(highlights(view.tree()).some(row => row.includes('Include repository')))
    await view.press({label:'Include repository'})
    await view.type({label:'Search repositories'},'one')
    assert.equal(view.find({label:'Add demo/two'}),null)
    await view.press({label:'Add demo/one'})
    assert.equal(saves.length,5)
    assert.deepEqual(saves.at(-1),{kind:'scope',all:false,version:'demo',selected:['demo/one'],excluded:[]})
  } finally {await close()}
})

test('target and exclusion searches stay inside the correct list and never share results', async () => {
  const {view,saves,close} = await fixture(multiple)
  const lists = () => frames(view.tree(),'md').map(frame => JSON.stringify(frame))
    .filter(frame => /Included|Excluded/.test(frame))
  const input = {label:'Search repositories'}
  try {
    assert.equal(lists().length,2)
    assert.match(lists()[0],/Included.*Include repository.*Remove sample\/private-sandbox/)
    assert.match(lists()[1],/Excluded.*Exclude repository.*Remove sample\/excluded/)
    await view.press({label:'Include repository'})
    assert.ok(view.find({label:'Add demo/one'}))
    assert.ok(view.find({label:'Add demo/two'}))
    assert.equal(view.find({text:'Search'}),null)
    await view.type(input,'ONE')
    assert.equal(view.find({label:'Add demo/two'}),null)
    assert.match(lists()[0],/Search repositories.*Search results.*Add demo\/one/)
    assert.equal(lists()[1].includes('Search repositories'),false)
    await view.press({label:'Exclude repository'})
    assert.equal(view.findAll(input).length,1)
    assert.equal(view.valueOf(input),'')
    assert.ok(view.find({label:'Add demo/two'}))
    assert.deepEqual(saves,[])
    assert.equal(lists()[0].includes('Search repositories'),false)
    assert.match(lists()[1],/Excluded.*Search repositories/)
    await view.press({text:'Close search'})
    assert.equal(view.find(input),null)
    await view.press({label:'Remove sample/excluded'})
    await view.press({label:'Exclude repository'})
    await view.type(input,'two')
    await view.press({label:'Add demo/two'})
    assert.match(lists()[1],/Excluded.*Remove demo\/two/)
    assert.equal(lists()[0].includes('demo/two'),false)
    assert.equal(saves.length,2)
    assert.deepEqual(saves.at(-1),{kind:'scope',all:false,version:'demo',selected:config.include,excluded:['demo/two']})
  } finally {await close()}
})

test('repository search debounces remote filtering, ignores a late answer and filters small lists locally',async () => {
  const calls: string[] = []
  let release!: (items: string[]) => void
  const slow = new Promise<string[]>(resolve => { release = resolve })
  const host = mockHost({requests:{
    'bridge.read': () => multiple,
    'skill.manage': () => installed,
    'bridge.search': ({query}) => {
      calls.push(query)
      if (query) return slow
      return calls.length === 1 ? Array.from({length:31},(_,i) => 'demo/item'+i) : ['alt/one','alt/two']
    }
  }})
  const view = await mount(panel,{host})
  const input = {label:'Search repositories'}
  try {
    await view.press({label:'Include repository'})
    assert.equal(view.findAll({type:'IconButton',label:/^Add demo\/item\d+$/}).length,30)
    await view.type(input,'s')
    await view.type(input,'slow',{replace:true})
    await new Promise(resolve => setTimeout(resolve,550))
    assert.deepEqual(calls,['','slow'])
    assert.equal(view.find(scope)?.props.disabled,false)
    assert.equal(view.find(input)?.props.disabled,false)
    assert.equal(view.find({label:'Exclude repository'})?.props.disabled,false)
    const switching = view.press({label:'Exclude repository'})
    setTimeout(() => release(['demo/slow']),50)
    await switching
    await view.settled()
    assert.ok(view.find({label:'Add alt/two'}))
    assert.equal(view.find({label:'Add demo/slow'}),null)
    await view.type(input,'TWO alt')
    assert.equal(view.find({label:'Add alt/one'}),null)
    assert.ok(view.find({label:'Add alt/two'}))
    await view.press({text:'Close search'})
    assert.deepEqual(calls,['','slow',''])
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally {release([]);await view.unmount()}
})

test('failed candidate lookup can retry in place without selecting anything or locking the other controls',async () => {
  let attempts = 0
  const host = mockHost({requests:{
    'bridge.read': () => manager,
    'skill.manage': () => installed,
    'bridge.search': () => {
      if (++attempts === 1) throw Error('offline')
      return ['demo/recovered']
    }
  }})
  const view = await mount(panel,{host})
  try {
    await view.press({label:'Include repository'})
    assert.ok(view.find({text:/Search failed/}))
    assert.equal(view.find(scope)?.props.disabled,false)
    await view.press({text:'Retry'})
    assert.equal(view.find({text:/Search failed/}),null)
    assert.ok(view.find({label:'Add demo/recovered'}))
    await view.press({text:'Close search'})
    assert.equal(view.find({label:'Remove demo/recovered'}),null)
    assert.equal(attempts,2)
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally {await view.unmount()}
})

test('the global exclusions remain independent of the single inbox picker',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,include:null,exclude:['demo/one'],inboxes:[]}})
  try {
    await view.select(target,bot)
    assert.equal(view.find({label:'Exclude repository'})?.props.disabled,false)
    assert.equal(view.find({label:'Add for this bot'}),null)
    assert.ok(view.find({label:'Remove demo/one'}))
    assert.deepEqual(saves,[{kind:'inbox',bot,version:'demo'}])
  } finally {await close()}
})

test('only skill setup and refresh are active without a managed skill, even with saved switches on',async () => {
  const {view,saves,close} = await fixture(multiple,'saved',absent)
  try {
    for (const selector of [reader,scope,{label:'About the repository account'},
      {label:'Include repository'},{label:'Exclude repository'},{label:'Remove sample/private-sandbox'},
      {label:'Remove sample/excluded'},parent,eyes,inboxFeature,target,staleSwitch,hours,minutes,
      {label:'About the GitHub user'},collectFeature,pencil,ruleSwitch,add]) {
      assert.equal(view.find(selector)?.props.disabled,true,JSON.stringify(selector))
    }
    for (const feature of [parent,inboxFeature,collectFeature]) assert.equal(view.find(feature)?.props.checked,true)
    assert.equal(view.find(reader)?.props.value,'20')
    assert.equal(view.find(target)?.props.value,bot)
    assert.equal(view.find(scope)?.props.value,'selected')
    for (const card of frames(view.tree(),'lg').slice(1)) assert.equal(card.props?.background,'muted')
    assert.ok(view.find({text:'View skill'}))
    assert.ok(view.find({text:'Agent setup'}))
    assert.ok(view.find(installGuide))
    assert.ok(view.find({text:'GitHub user'}))
    assert.ok(view.find({text:'@alice'}))
    assert.equal(highlights(view.tree()).filter(row => row.includes('Not installed')).length,2)
    assert.equal(view.find({label:'Git hook for agent identification'}),null)
    assert.equal(view.find({label:'gh post check'}),null)
    assert.equal(view.findAll({text:'Install'}).filter(node => !node.props.disabled).length,2)
    await view.press({text:'How it works'})
    assert.ok(view.find({text:/PRs and comments outside Orca/}))
    await view.press(refresh)
    assert.equal(view.find(parent)?.props.disabled,true)
    assert.deepEqual(saves,[])
  } finally {await close()}
})

test('install and last removal change editability without changing settings or sending drafts',async () => {
  let state: typeof absent | typeof partial = absent
  const writes: unknown[] = []
  const actions: unknown[] = []
  const view = await mount(panel,{host:mockHost({requests:{
    'bridge.read':()=>structuredClone(manager),
    'bridge.save':change => { writes.push(change); return 'failed' },
    'skill.manage':()=>state,
    'skill.provider':input=>{
      actions.push(input)
      state = input.action === 'install' ? partial : absent
      return state
    }
  }})})
  try {
    await view.press(view.findAll({text:'Install'})[0])
    for (const control of [reader,scope,parent,eyes,inboxFeature,target,collectFeature,pencil,add])
      assert.equal(view.find(control)?.props.disabled,false)
    await view.press(pencil)
    const detach = {label:'Remove skill from Claude Code'}
    await view.type({label:'Keyword'},'',{replace:true})
    assert.equal(view.find(detach)?.props.disabled,true)
    await view.press(discard)
    await view.press(detach)
    await view.press({text:'Remove skill'})
    assert.ok(view.find(installGuide))
    assert.equal(view.find(parent)?.props.checked,true)
    assert.equal(view.find(parent)?.props.disabled,true)
    assert.equal(view.find(reader)?.props.disabled,true)
    assert.equal(view.find(pencil)?.props.disabled,true)
    assert.deepEqual(actions,[{provider:'claude',action:'install'},{provider:'claude',action:'remove'}])
    assert.deepEqual(writes,[])
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally {await view.unmount()}
})

test('the complete bundled text and behavior expand independently before install',async () => {
  const skill = '---\nname: github-agent-bridge-pr-marker\ndescription: Use before posting.\n---\n\n## Instructions\n\nPost it.'
  const {view,close} = await fixture({...manager,skill},'saved',absent)
  try {
    await view.press({text:'View skill'})
    assert.equal(view.find({type:'Tabs'}),null)
    assert.equal(view.find({type:'Markdown'}),null)
    assert.equal(view.findAll({type:'CodeView'}).length,1)
    assert.equal(view.find({type:'CodeView'})?.props.code,skill)
    assert.equal(view.find({text:'Example PR description'}),null)
    await view.press({text:'How it works'})
    assert.ok(view.find({text:'Where comments go'}))
    assert.ok(view.find({type:'Text',text:'Example PR description'}))
    assert.equal(view.find({type:'Button',text:'Example PR description'}),null)
    assert.equal(view.find({text:/Close behavior|Close skill/}),null)
    assert.equal(view.findAll({type:'CodeView'}).length,2)
    assert.ok(view.findAll({type:'CodeView'}).some(item=>item.props.code===skill))
    await view.press({text:'How it works'})
    assert.equal(view.find({text:'Example PR description'}),null)
    assert.equal(view.find({type:'CodeView'})?.props.code,skill)
    await view.press({text:'View skill'})
    assert.equal(view.find({type:'CodeView'}),null)
    await view.press({text:'How it works'})
    const example = view.find({type:'CodeView'})
    assert.match(String(example?.props.code),/github-agent-bridge:agent:v1 -->\n<!-- orca-chat: <UUID> -->$/)
    assert.equal(example?.props.wrap,true)
    assert.equal(example?.props.maxHeight,'none')
    await view.press({text:'How it works'})
    assert.equal(view.find({type:'CodeView'}),null)
  } finally {await close()}
})

test('older, edited and absent providers have independent guarded actions',async () => {
  const calls: unknown[] = []
  const view = await mount(panel,{host:mockHost({requests:{
    'bridge.read':()=>manager,
    'skill.manage':()=>({claude:'older',codex:'protected'}),
    'skill.provider':input=>{calls.push(input);return {claude:'installed',codex:'protected'}}
  }})})
  try {
    assert.equal(view.find({label:'Remove skill from Codex'}),null)
    assert.equal(view.find(parent)?.props.disabled,false)
    assert.ok(view.find({text:/A new version/}))
    assert.equal(view.find({text:'Update'})?.props.tooltip,'Update skill for Claude Code')
    await view.press({text:'Update'})
    assert.deepEqual(calls,[{provider:'claude',action:'update'}])
    assert.ok(view.find({text:'Protected'}))
    assert.equal(view.find({text:/A new version/}),null)
    assert.equal(view.find({text:'Update'}),null)
    assert.equal(view.find(installGuide),null)
  } finally {await view.unmount()}
})

test('selecting the PR bot is one step for every repository in the shared selection',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,inboxes:[],include:['demo/a','demo/b']}})
  try {
    assert.ok(highlights(view.tree()).some(row => row.includes('PR management bot')))
    await view.select(target,bot)
    assert.equal(view.find({text:'Repositories to sync'}),null)
    assert.equal(view.valueOf(target),bot)
    await view.type(hours,'1',submit)
    await view.toggle(staleSwitch)
    assert.deepEqual(saves,[
      {kind:'inbox',bot,version:'demo'},
      {kind:'stale',value:60,version:'demo'},{kind:'stale',value:0,version:'demo'}])
  } finally {await close()}
})

test('failed inventory is distinct from paused bots, multiple rules preserve separate controls',async () => {
  const info = structuredClone(multiple)
  const {view,close} = await fixture(info)
  try {
    await view.press({label:/^Edit Development team/})
    assert.equal(view.valueOf(ruleBot),multiple.config!.bots![2].id)
    assert.equal(view.find({label:'Keyword'}),null)
    assert.ok(view.find({text:'Merges'}))
    info.config!.bots = null
    await view.press(refresh)
    assert.ok(view.find({text:/Could not load bots/}))
    assert.ok(view.find({text:'Unverified'}))
  } finally {await close()}
})

test('saving with only a bot selected creates the example enabled, preserving the existing feedback rule',async () => {
  const {view,saves,close} = await fixture()
  try {
    await view.press(add)
    assert.equal(view.findAll({type:'IconButton',label:/^Edit /}).length,1)
    assert.equal(view.find({label:'Prompt'})?.props.placeholder,'Example: ' + todoPrompt)
    assert.equal(view.find({text:'Use this example'}),null)
    assert.equal(view.find(enabled),null)
    assert.equal(view.valueOf(ruleBot),'none')
    await view.select(ruleBot,bot)
    assert.equal(view.find({label:'Keyword'})?.props.invalid,false)
    await view.press(discard)
    assert.equal(saves.length,0)
    await view.press(add)
    await view.select(ruleBot,bot)
    assert.deepEqual(saves,[])
    await view.press(saveRule)
    assert.equal(saves.length,1)
    assert.equal(view.find(ruleBot),null)
    assert.deepEqual(saves[0],{kind:'rule',ruleId:null,enabled:true,bot,contains:'[todo]',nextAction:todoPrompt,version:'demo'})
    assert.ok(view.find(pencil))
    await view.press(todoPencil)
    assert.equal(view.valueOf({label:'Keyword'}),'[todo]')
    assert.equal(view.valueOf({label:'Prompt'}),todoPrompt)
    assert.ok(view.find(saveRule))
    await view.type({label:'Keyword'},'abc',{replace:true})
    await view.type({label:'Prompt'},'Line one\nLine two',{replace:true})
    await view.press(saveRule)
    assert.deepEqual(saves[1],{kind:'rule',ruleId:'new-1',enabled:true,bot,contains:'abc',nextAction:'Line one\nLine two',version:'demo'})
    assert.ok(view.find(pencil))
    await view.press({label:'Edit abc'})
    await view.press({text:'Delete'})
    assert.equal(saves.length,2)
    await view.press(cancel)
    assert.equal(saves.length,2)
    await view.press({text:'Delete'})
    await view.press({text:'Delete rule'})
    assert.deepEqual(saves[2],{kind:'deleteRule',ruleId:'new-1',version:'demo'})
    assert.equal(view.find({label:'Edit abc'}),null)
    assert.ok(view.find(pencil))
  } finally {await close()}
})

test('a blank keyword can neither overwrite the saved rule nor prevent deleting it',async () => {
  const {view,saves,close} = await fixture()
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  try {
    await view.press(pencil)
    await view.type(word,'',{replace:true})
    await view.type(prompt,'Uncommitted input',{replace:true})
    assert.equal(view.find(word)?.props.invalid,true)
    assert.equal(view.find(saveRule)?.props.disabled,true)
    await view.press(remove)
    assert.ok(view.find({text:'Delete “[skill-feedback]”?'}))
    await view.press(cancel)
    assert.equal(view.valueOf(word),'')
    assert.equal(view.valueOf(prompt),'Uncommitted input')
    assert.deepEqual(saves,[])
    await view.press(remove)
    await view.press(confirmRemove)
    assert.deepEqual(saves,[{kind:'deleteRule',ruleId:'feedback',version:'demo'}])
    assert.equal(view.find(pencil),null)
    assert.ok(view.find(add))
  } finally {await close()}
})

test('canceling deletion preserves the draft, and a confirmed removal discards pending input',async () => {
  const {view,saves,close} = await fixture()
  const word = {label:'Keyword'}
  const wait = async () => { await new Promise(resolve=>setTimeout(resolve,620)); await view.settled() }
  try {
    await view.press(pencil)
    await view.type(word,'Check first',{replace:true})
    await view.press(remove)
    await wait()
    assert.deepEqual(saves,[])
    assert.ok(view.find({text:'Delete “[skill-feedback]”?'}))
    await view.press(cancel)
    assert.equal(view.valueOf(word),'Check first')
    await wait()
    assert.deepEqual(saves,[])
    await view.type(word,'Do not write',{replace:true})
    await view.press(remove)
    assert.ok(view.find({text:'Delete “[skill-feedback]”?'}))
    await view.press(confirmRemove)
    await wait()
    assert.deepEqual(saves,[{kind:'deleteRule',ruleId:'feedback',version:'demo'}])
  } finally {await close()}
})

test('a just-created rule can be removed after saving even when its bot is missing',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[]}})
  const word = {label:'Keyword'}
  try {
    await view.press(add)
    await view.type(word,'New condition',submit)
    assert.deepEqual(saves,[])
    await view.press(saveRule)
    await view.press({label:'Edit New condition'})
    assert.equal(saves.length,1)
    await view.type(word,'   ',{replace:true})
    await view.press(remove)
    await view.press(confirmRemove)
    assert.deepEqual(saves[1],{kind:'deleteRule',ruleId:'new-1',version:'demo'})
    assert.ok(view.find(add))
    assert.equal(view.find(word),null)
  } finally {await close()}
})

test('delete waits for explicit save and uses the returned version when confirmed',async () => {
  const info = structuredClone(manager)
  const saves: unknown[] = []
  let release!: () => void
  const blocked = new Promise<void>(resolve => {release = resolve})
  let start!: () => void
  const saving = new Promise<void>(resolve => {start = resolve})
  const host = mockHost({requests:{
    'bridge.read': () => structuredClone(info),
    'bridge.save': async change => {
      saves.push(change)
      if (change.kind === 'rule') {
        start()
        await blocked
        info.config!.version = 'after-write'
        info.config!.rules[0].nextAction = change.nextAction ?? undefined
      } else if (change.kind === 'deleteRule') info.config!.rules = []
      return 'saved' as const
    },
    'skill.manage': () => installed
  }})
  const view = await mount(panel,{host})
  try {
    await view.press(pencil)
    await view.type({label:'Prompt'},'Save first',{replace:true})
    const write = view.press(saveRule)
    await Promise.race([saving,new Promise(resolve => setTimeout(resolve,1500))])
    await new Promise(resolve => setTimeout(resolve,25))
    assert.equal(saves.length,1)
    assert.equal(view.find(remove)?.props.disabled,true)
    assert.equal(view.find(saveRule)?.props.disabled,true)
    assert.equal(view.find(discard)?.props.disabled,true)
    release()
    await write
    await view.press(pencil)
    await view.press(remove)
    assert.ok(view.find(confirmRemove))
    await view.press(confirmRemove)
    assert.equal(saves.length,2)
    assert.deepEqual(saves[1],{kind:'deleteRule',ruleId:'feedback',version:'after-write'})
    assert.equal(view.find(pencil),null)
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally { release();await view.unmount() }
})

test('each section can pause and resume independently without clearing its child settings',async () => {
  for (const [kind,selector,child] of [
    ['agent',parent,eyes], ['inboxEnabled',inboxFeature,target], ['collectionEnabled',collectFeature,pencil]
  ] as const) {
    for (const initial of [true,false]) {
      const info = structuredClone(manager)
      info.config![kind === 'agent' ? 'notifyAgent' : kind] = initial
      const {view,saves,close} = await fixture(info)
      try {
        assert.equal(view.valueOf(selector),initial)
        assert.equal(view.find(child)?.props.disabled,!initial)
        await view.toggle(selector)
        assert.equal(view.find(child)?.props.disabled,initial)
        for (const other of [parent,inboxFeature,collectFeature].filter(item => item !== selector)) {
          assert.equal(view.valueOf(other),true)
          assert.equal(view.find(other)?.props.disabled,false)
        }
        assert.equal(view.find(save),null)
        await view.toggle(selector)
        assert.equal(view.find(child)?.props.disabled,!initial)
        assert.deepEqual(saves,[{kind,value:!initial,version:'demo'},{kind,value:initial,version:'demo'}])
      } finally {await close()}
    }
  }
})

test('turning collection off keeps an open editor visible and disables every child action until resumed',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[{...config.rules[0],bot:undefined,nextAction:'Please check'}]}})
  try {
    await view.press(pencil)
    const fields = [add,ruleSwitch,{label:'Close editor for [skill-feedback]'},ruleBot,{label:'Keyword'},
      {label:'Prompt'},remove,{text:'Reset'},saveRule,discard]
    for (const paused of [true,false]) {
      await view.toggle(collectFeature)
      for (const field of fields) assert.equal(view.find(field)?.props.disabled,paused)
      assert.equal(view.find({label:'Prompt'})?.props.value,'Please check')
      assert.equal(view.find({label:'Keyword'})?.props.value,'[skill-feedback]')
      assert.equal(highlights(view.tree()).some(row=>row.includes('Collection bot')),!paused)
    }
    assert.deepEqual(saves,[false,true].map(value=>({kind:'collectionEnabled',value,version:'demo'})))
  } finally {await close()}
})

test('None is the only clear action, including for a previously saved but disconnected bot',async () => {
  for (const bots of [config.bots,[],null]) {
    const {view,saves,close} = await fixture({...manager,config:{...config,bots}})
    try {
      const options = view.find(target)?.props.options as {label:string;value:string;disabled?:boolean}[]
      assert.deepEqual(options.filter(o=>o.label === 'None'),[{label:'None',value:'none'}])
      assert.ok(!options.some(o=>o.label === 'Clear selection'))
      await view.select(target,'none')
      assert.equal(view.find(target)?.props.value,'none')
      assert.equal(view.valueOf(inboxFeature),true)
      assert.deepEqual(saves,[{kind:'inbox',bot:null,version:'demo'}])
    } finally {await close()}
  }
})

test('account help works on hover and by click for a shared or a separate gh account', async () => {
  const help = {label:'About the GitHub user'}
  const scopeHelp = {label:'About the repository account'}
  for (const account of ['alice','reader']) {
    const {view,saves,close} = await fixture({...manager,config:{...config,account}})
    try {
      const text = String(view.find(help)?.props.tooltip)
      const hint = String(view.find(scopeHelp)?.props.tooltip)
      const visible = (value: string) => view.findAll({type:'Text'}).some(node=>node.text === value)
      assert.match(hint,/account signed in to GitHub CLI \(gh\)/)
      assert.match(text,/GitHub CLI \(gh\)/)
      if (account !== config.human) assert.match(text,/@reader.*@alice/)
      else assert.equal(text,hint)
      assert.equal(visible(text),false)
      await view.press(help)
      assert.ok(visible(text))
      await view.press(help)
      assert.equal(visible(text),false)
      await view.press(scopeHelp)
      assert.ok(visible(hint))
      await view.press(scopeHelp)
      assert.equal(visible(hint),false)
      assert.deepEqual(saves,[])
    } finally {await close()}
  }
})

test('collection toggles immediately update just one row without opening a form or rewriting its instructions',async () => {
  for (const initial of [true,false]) {
    const info = structuredClone(multiple)
    const rule = info.config!.rules[0]
    rule.enabled = initial
    rule.nextAction = 'Custom instructions'
    const {view,saves,close} = await fixture(info)
    try {
      assert.equal(view.valueOf(view.findAll(ruleSwitch)[0]),initial)
      await view.toggle(view.findAll(ruleSwitch)[0])
      assert.equal(view.valueOf(view.findAll(ruleSwitch)[0]),!initial)
      assert.equal(view.find({type:'Textarea'}),null)
      assert.ok(view.find(pencil))
      assert.equal(view.find(collectFeature)?.props.disabled,false)
      assert.equal(view.find(save),null)
      assert.deepEqual(saves,[{kind:'rule',ruleId:'feedback',bot:rule.bot,enabled:!initial,version:'demo'}])
    } finally {await close()}
  }
})

test('paging addresses the visible rule and prevents a conflicting toggle from changing pages or saving again',async () => {
  const info = structuredClone(manager)
  info.config!.rules = Array.from({length:9},(_,i) => ({...config.rules[0],id:'r'+i,contains:'word'+i}))
  const {view,saves,close} = await fixture(info,'conflict')
  try {
    assert.equal(view.findAll({type:'IconButton',label:/^Edit /}).length,8)
    await view.press({label:'Edit word7'})
    await view.press({text:'Next'})
    assert.equal(view.find(ruleBot),null)
    assert.ok(view.find({label:'Edit word8'}))
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.find({text:'Previous'})?.props.disabled,true)
    assert.deepEqual(saves,[{kind:'rule',ruleId:'r8',bot:config.rules[0].bot,enabled:false,version:'demo'}])
    assert.equal(view.find(save),null)
    assert.ok(view.find({text:/Settings changed/}))
    await view.press({text:'Reload'})
    await view.press({text:'Previous'})
    assert.ok(view.find({label:'Edit word0'}))
    assert.equal(view.find(save),null)
  } finally {await close()}
})

test('an open editor uses the row toggle and keeps a typed prompt even after two flips',async () => {
  const {view,saves,close} = await fixture()
  try {
    await view.press(pencil)
    await view.toggle(view.findAll(ruleSwitch)[0])
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.find(save),null)
    const prompt = {label:'Prompt'}
    await view.type(prompt,'Additional instructions',{replace:true})
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.valueOf(prompt),'Additional instructions')
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.valueOf(prompt),'Additional instructions')
    assert.equal(saves.length,4)
    assert.deepEqual(saves[2],{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,
      enabled:false,version:'demo'})
    assert.deepEqual(saves[3],{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,enabled:true,version:'demo'})
    await view.press(saveRule)
    assert.deepEqual(saves[4],{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,enabled:true,nextAction:'Additional instructions',version:'demo'})
  } finally {await close()}
})

test('a rule can be switched without a bot and changing or clearing its bot keeps the chosen state',async () => {
  const rule = {...config.rules[0],bot:undefined}
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[rule]}})
  try {
    assert.equal(view.valueOf(ruleSwitch),true)
    await view.toggle(ruleSwitch)
    assert.equal(view.find(ruleBot),null)
    assert.equal(view.valueOf(ruleSwitch),false)
    await view.toggle(ruleSwitch)
    assert.equal(view.find(ruleBot),null)
    assert.equal(view.find(pencil)?.props.tone,'warning')
    await view.press(pencil)
    await view.select(ruleBot,bot)
    assert.equal(saves.length,2)
    await view.press(saveRule)
    await view.press(pencil)
    await view.select(ruleBot,'none')
    assert.equal(view.valueOf(ruleSwitch),true)
    assert.ok(highlights(view.tree()).some(row => row.includes('Collection bot')))
    await view.press(saveRule)
    assert.deepEqual(saves,[
      {kind:'rule',ruleId:rule.id,enabled:false,bot:null,version:'demo'},
      {kind:'rule',ruleId:rule.id,enabled:true,bot:null,version:'demo'},
      {kind:'rule',ruleId:rule.id,enabled:true,bot,version:'demo'},
      {kind:'rule',ruleId:rule.id,enabled:true,bot:null,version:'demo'}])
  } finally {await close()}
})

test('reactivating a saved but unavailable destination requires a valid choice',async () => {
  const rule = {...config.rules[0],enabled:false}
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[rule],bots:[config.bots![0]]}})
  try {
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.find(enabled),null)
    assert.equal(view.valueOf(ruleSwitch),true)
    assert.equal(view.valueOf(ruleBot),'keep')
    assert.deepEqual(saves,[])
    assert.ok(highlights(view.tree()).some(row => row.includes('Collection bot')))
    await view.select(ruleBot,bot)
    assert.equal(view.find(save),null)
    assert.deepEqual(saves,[])
    await view.press(saveRule)
    assert.deepEqual(saves,[{kind:'rule',ruleId:'feedback',bot,enabled:true,version:'demo'}])
  } finally {await close()}
})

test('each rule has four aligned fields and a dedicated pencil, only one editor opens',async () => {
  const info = structuredClone(multiple)
  const rule = info.config!.rules[0]
  rule.nextAction = 'Check first\nThen suggest'
  const {view,saves,close} = await fixture(info)
  try {
    const grid = frames(view.tree(),'lg').find(box => JSON.stringify(box).includes('Keyword'))
    assert.equal(view.find({text:/^(Enabled|ON|OFF)$/}),null)
    assert.match(JSON.stringify(grid),/Bot.*Keyword.*Prompt.*Add rule/)
    assert.match(JSON.stringify(grid),/Collect \[skill-feedback\].*Switch.*@SkillFeedback.*\[skill-feedback\].*Check first Then suggest.*Edit /)
    assert.equal(view.findAll(ruleSwitch).length,2)
    assert.equal(view.findAll({type:'IconButton',label:/^Edit /}).length,2)
    assert.equal(view.find({type:'Textarea'}),null)
    await view.press(pencil)
    assert.equal(view.findAll({type:'Textarea'}).length,1)
    assert.equal(view.valueOf({label:'Prompt'}),rule.nextAction)
    assert.equal(view.find(enabled),null)
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.equal(view.find({label:'Add rule'})?.props.disabled,false)
    assert.equal(view.valueOf({label:'Prompt'}),rule.nextAction)
    await view.type({label:'Prompt'},'Discuss',{replace:true})
    await view.press(saveRule)
    assert.deepEqual(saves,[
      {kind:'rule',ruleId:'feedback',bot:rule.bot,enabled:false,version:'demo'},
      {kind:'rule',ruleId:'feedback',bot:rule.bot,enabled:false,nextAction:'Discuss',version:'demo'}])
    assert.equal(view.find(ruleBot),null)
  } finally {await close()}
})

test('the inset editor identifies the saved rule through renames and only contains that rule',async () => {
  const info = structuredClone(manager)
  const second = 'Another keyword'.repeat(10)
  info.config!.rules.push({...config.rules[0],id:'second',contains:second})
  const {view,saves,close} = await fixture(info)
  const editors = () => frames(view.tree(),'md').map(box => JSON.stringify(box)).filter(text => text.includes('Collection bot'))
  try {
    assert.deepEqual(editors(),[])
    await view.press(pencil)
    assert.equal(editors().length,1)
    assert.match(editors()[0],/Editing.*\[skill-feedback\].*Collection bot.*Keyword.*Prompt.*Discard changes/)
    assert.equal(editors()[0].includes(second),false)
    await view.press({label:/^Edit Another key/})
    assert.equal(editors().length,1)
    assert.ok(editors()[0].includes(second))
    await view.type({label:'Keyword'},'Another name',{replace:true})
    assert.ok(editors()[0].includes(second))
    assert.match(editors()[0],/Editing.*Another name.*Save.*Discard changes/)
    await view.press(saveRule)
    assert.deepEqual(editors(),[])
    await view.press({label:'Add rule'})
    assert.match(editors()[0],/New rule.*Collection bot.*Save.*Discard changes/)
    assert.equal(view.find({text:'Editing'}),null)
    await view.press(discard)
    assert.equal(saves.length,1)
  } finally {await close()}
})

test('legacy and standard instructions are not displayed as an editable override',async () => {
  const info = structuredClone(manager)
  const c = info.config!
  c.defaultPrompt = 'Post handling'
  const rule = c.rules[0]
  rule.defaultAction = 'Feedback handling'
  rule.scope = ['repo:sample/feedback-only']
  const {view,saves,close} = await fixture(info)
  const prompt = {label:'Prompt'}
  try {
    await view.press(pencil)
    assert.equal(view.valueOf(prompt),'')
    assert.equal(view.find(prompt)?.props.placeholder,'')
    assert.equal(view.find({text:/Feedback handling|Default|Reset/}),null)
    assert.equal(view.find({text:/^(Expand|Collapse)$/}),null)
    assert.equal(view.find(prompt)?.props.rows,4)
    assert.equal(view.find({text:'Collection scope'}),null)
    assert.equal(view.find({text:'feedback-only'}),null)
    assert.equal(view.find(save),null)
    await view.type({label:'Keyword'},'Another post',{replace:true})
    assert.equal(view.valueOf(prompt),'')
    assert.equal(view.find({text:'Post handling'}),null)
    await view.press(saveRule)
    assert.deepEqual(saves,[{kind:'rule',ruleId:rule.id,bot:rule.bot,enabled:true,version:'demo',contains:'Another post'}])
    await view.press({label:'Edit Another post'})
    assert.equal(view.find(prompt)?.props.rows,4)
    assert.equal(view.find({text:'feedback-only'}),null)
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.deepEqual(saves[1],{kind:'rule',ruleId:rule.id,bot:rule.bot,enabled:false,version:'demo'})
  } finally {await close()}
})

test('resetting an override restores the default only on explicit save',async () => {
  const info = structuredClone(manager)
  const rule = info.config!.rules[0]
  rule.nextAction = 'Existing custom instructions'
  rule.defaultAction = 'Default instructions at delivery'
  const {view,saves,close} = await fixture(info)
  try {
    await view.press(pencil)
    await view.press({text:'Reset'})
    assert.deepEqual(saves,[])
    await view.press(discard)
    await view.press(pencil)
    assert.equal(view.valueOf({label:'Prompt'}),'Existing custom instructions')
    await view.press({text:'Reset'})
    assert.equal(view.valueOf({label:'Prompt'}),'')
    assert.equal(view.find({text:'Reset'}),null)
    await view.press(saveRule)
    assert.equal(view.find({text:/Existing custom instructions|Default instructions at delivery|Restore defaults/}),null)
    await view.press(pencil)
    assert.equal(view.valueOf({label:'Prompt'}),'')
    assert.deepEqual(saves,[{kind:'rule',ruleId:rule.id,bot:rule.bot,enabled:true,nextAction:'',version:'demo'}])
  } finally {await close()}
})

test('truncating a summary does not shorten or replace the saved rule on another edit',async () => {
  const info = structuredClone(manager)
  const rule = info.config!.rules[0]
  rule.contains = 'Test keyword'.repeat(4)
  rule.nextAction = 'Check the steps.\n'.repeat(10)
  const {view,saves,close} = await fixture(info)
  try {
    assert.equal(view.find({type:'Text',text:/^Check the steps/})?.props.truncate,true)
    await view.press({label:'Edit ' + rule.contains.slice(0,39) + '…'})
    assert.equal(view.valueOf({label:'Keyword'}),rule.contains)
    assert.equal(view.valueOf({label:'Prompt'}),rule.nextAction)
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.deepEqual(saves,[{kind:'rule',ruleId:rule.id,bot:rule.bot,enabled:false,version:'demo'}])
  } finally {await close()}
})

test('a failed explicit save can be corrected or discarded without automatic retries',async () => {
  const {view,saves,close} = await fixture(manager,'failed')
  const prompt = {label:'Prompt'}
  try {
    await view.press(pencil)
    await view.type(prompt,'Draft',{replace:true})
    await view.press(saveRule)
    assert.equal(saves.length,1)
    assert.equal(view.valueOf(prompt),'Draft')
    assert.ok(view.find({text:'Retry'}))
    await view.type(prompt,'Corrected',{replace:true})
    assert.equal(view.find({text:'Retry'}),null)
    await new Promise(resolve=>setTimeout(resolve,650))
    await view.settled()
    assert.equal(saves.length,1)
    await view.press(saveRule)
    assert.deepEqual(saves[1],{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,
      enabled:true,nextAction:'Corrected',version:'demo'})
    await view.press(discard)
    await view.press(pencil)
    assert.equal(view.valueOf(prompt),'')
    assert.equal(saves.length,2)
  } finally {await close()}
})

test('the empty editor saves both placeholders only on explicit save, even without a bot',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[]}})
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  try {
    assert.ok(view.find({text:'Add a rule'}))
    assert.equal(view.find({text:'View example'}),null)
    assert.equal(view.find({text:'[todo]'}),null)
    assert.equal(view.find(ruleSwitch),null)
    assert.equal(view.find(todoPencil),null)
    await view.press(add)
    assert.equal(view.find(enabled),null)
    assert.equal(view.find({text:/^(Expand|Collapse)$/}),null)
    assert.equal(view.valueOf(ruleBot),'none')
    assert.equal(view.valueOf(word),'')
    assert.equal(view.valueOf(prompt),'')
    assert.equal(view.find(word)?.props.placeholder,'Example: [todo]')
    assert.equal(view.find(prompt)?.props.placeholder,'Example: ' + todoPrompt)
    assert.equal(view.find(prompt)?.props.rows,4)
    assert.equal(view.find(remove),null)
    assert.ok(view.find(saveRule))
    await new Promise(resolve => setTimeout(resolve,600))
    await view.press(discard)
    assert.deepEqual(saves,[])
    await view.press(add)
    assert.equal(view.valueOf(word),'')
    assert.equal(view.valueOf(prompt),'')
    await view.press(saveRule)
    assert.deepEqual(saves,[{kind:'rule',ruleId:null,enabled:true,bot:null,contains:'[todo]',nextAction:todoPrompt,version:'demo'}])
    assert.equal(view.find(word),null)
    assert.equal(view.valueOf(ruleSwitch),true)
    await view.press(todoPencil)
    assert.equal(view.valueOf(word),'[todo]')
    assert.equal(view.valueOf(prompt),todoPrompt)
    assert.equal(view.valueOf(ruleBot),'none')
    assert.ok(view.find(remove))
    assert.ok(view.find(saveRule))
  } finally {await close()}
})

test('editing then clearing an unsaved draft never opts into the example',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[]}})
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  try {
    await view.press(add)
    const rows = view.find(prompt)?.props.rows
    await view.type(word,'Another condition',{replace:true})
    assert.equal(view.find(prompt)?.props.rows,rows)
    assert.ok(view.find(saveRule))
    assert.equal(view.find(prompt)?.props.placeholder,'')
    await view.type(word,'',{replace:true})
    assert.equal(view.find(saveRule)?.props.disabled,true)
    await view.type(prompt,'In progress',{replace:true})
    assert.equal(view.find(remove),null)
    assert.equal(view.find(saveRule)?.props.disabled,true)
    await view.press(discard)
    assert.deepEqual(saves,[])
  } finally {await close()}
})

test('typing the example word never copies its instructions and the table can pause a new rule',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[],defaultPrompt:'Regular instructions'}})
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  try {
    await view.press(add)
    assert.equal(view.find(enabled),null)
    assert.equal(view.find(word)?.props.invalid,false)
    assert.equal(view.find({text:'Reset'}),null)
    await view.select(ruleBot,bot)
    assert.deepEqual(saves,[])
    await view.type(word,'[todo]',{replace:true})
    assert.equal(view.valueOf(prompt),'')
    await view.press(saveRule)
    assert.deepEqual(saves,[{kind:'rule',ruleId:null,enabled:true,bot,contains:'[todo]',version:'demo'}])
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.deepEqual(saves[1],{kind:'rule',ruleId:'new-1',enabled:false,bot,version:'demo'})
    await view.press(todoPencil)
    assert.equal(view.find(enabled),null)
    assert.ok(view.find(saveRule))
    assert.equal(view.valueOf(prompt),'')
    assert.equal(view.find({text:'Regular instructions'}),null)
  } finally {await close()}
})

test('after creation the table shows the new rule even when it lands on a later page', async () => {
  const rules = Array.from({length:8},(_,i)=>({...config.rules[0],id:'id'+i,contains:'keyword'+i}))
  const {view,saves,close} = await fixture({...manager,config:{...config,rules}})
  try {
    await view.press(add)
    await view.select(ruleBot,bot)
    await view.type({label:'Keyword'},'New',{replace:true})
    await view.press(saveRule)
    assert.ok(view.find({label:'Edit New'}))
    assert.ok(view.find({text:'2 / 2'}))
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.deepEqual(saves[1],{kind:'rule',ruleId:'new-1',enabled:false,bot,version:'demo'})
  } finally {await close()}
})

test('invalid new drafts cannot be saved before a keyword is provided',async () => {
  const {view,saves,close} = await fixture({...manager,config:{...config,rules:[]}})
  try {
    await view.press(add)
    await view.type({label:'Prompt'},'Draft')
    await view.select(ruleBot,bot)
    assert.equal(view.find({label:'Keyword'})?.props.invalid,true)
    await view.press(discard)
    assert.deepEqual(saves,[])
    assert.ok(view.find(add))
    assert.equal(view.find({text:'Draft'}),null)
  } finally {await close()}
})

test('typing and waiting never write a rule, save commits once and discard keeps the last saved text',async () => {
  const {view,saves,close} = await fixture()
  const word = {label:'Keyword'}
  const prompt = {label:'Prompt'}
  try {
    await view.press(pencil)
    for (const text of ['a','Feedback','']) await view.type(word,text,{replace:true})
    assert.equal(view.find(word)?.props.invalid,true)
    assert.ok(highlights(view.tree()).some(row => row.includes('Keyword')))
    assert.equal(view.find({text:'Enter a keyword.'}),null)
    await new Promise(resolve => setTimeout(resolve,600))
    assert.deepEqual(saves,[])
    await view.type(word,'New keyword',{replace:true})
    await view.type(prompt,'Partial',{replace:true})
    await view.type(prompt,'Latest post\nReview only that post',{replace:true})
    assert.deepEqual(saves,[])
    await new Promise(resolve => setTimeout(resolve,650))
    await view.settled()
    assert.deepEqual(saves,[])
    await view.press(saveRule)
    await view.press({label:'Edit New keyword'})
    assert.deepEqual(saves,[{kind:'rule',ruleId:'feedback',bot:config.rules[0].bot,enabled:true,
      contains:'New keyword',nextAction:'Latest post\nReview only that post',version:'demo'}])
    assert.equal(view.valueOf(word),'New keyword')
    assert.equal(view.valueOf(prompt),'Latest post\nReview only that post')
    await view.type(prompt,'Last edit before closing',{replace:true})
    await view.press(discard)
    assert.equal(saves.length,1)
    assert.equal(view.find(prompt),null)
    await view.press({label:'Edit New keyword'})
    assert.equal(view.valueOf(prompt),'Latest post\nReview only that post')
  } finally {await close()}
})

test('a default install shows no setup warnings until the corresponding feature is turned on',async () => {
  const {view,saves,close} = await fixture({...manager,config:{
    ...config,notifyAgent:false,inboxEnabled:false,collectionEnabled:false,inboxes:[],rules:[]}},'saved',partial)
  try {
    const marked = () => highlights(view.tree())
    for (const button of [parent,inboxFeature,collectFeature]) assert.equal(view.valueOf(button),false)
    for (const field of [eyes,target,staleSwitch,hours,minutes,add,{label:'About the GitHub user'}])
      assert.equal(view.find(field)?.props.disabled,true)
    assert.deepEqual(marked(),[])
    await view.toggle(inboxFeature)
    assert.equal(marked().filter(row=>row.includes('Not installed')).length,1)
    assert.ok(marked().some(row=>row.includes('PR management bot')))
    assert.equal(view.find({text:'Setup required'}),null)
    await view.select(target,bot)
    assert.equal(marked().some(row=>row.includes('PR management bot')),false)
    await view.toggle(inboxFeature)
    assert.deepEqual(marked(),[])
    await view.toggle(collectFeature)
    assert.equal(marked().length,1)
    assert.match(marked()[0],/Add rule/)
    await view.press({label:'Add rule'})
    assert.equal(marked().length,1)
    assert.match(marked()[0],/Collection bot/)
    await view.press(discard)
    await view.toggle(collectFeature)
    assert.deepEqual(marked(),[])
    await view.toggle(parent)
    assert.equal(marked().length,1)
    assert.equal(saves.length,6)
  } finally {await close()}
})

test('an empty repository list stays neutral until a feature uses it, then clears when filled',async () => {
  const {view,close} = await fixture({...manager,config:{
    ...config,include:[],notifyAgent:false,inboxEnabled:false,collectionEnabled:false}})
  try {
    assert.deepEqual(highlights(view.tree()),[])
    await view.toggle(collectFeature)
    const marked = highlights(view.tree())
    assert.equal(marked.length,1)
    assert.match(marked[0],/Include repository/)
    await view.press({label:'Include repository'})
    await view.type({label:'Search repositories'},'one')
    await view.press({label:'Add demo/one'})
    assert.deepEqual(highlights(view.tree()),[])
  } finally {await close()}
})

test('only the absent provider needs setup when the other tool has the skill',async () => {
  const view = await mount(panel,{host:mockHost({requests:{
    'bridge.read':()=>manager,
    'skill.manage':()=>({claude:'installed',codex:'absent'}),
    'skill.provider':()=>({claude:'installed',codex:'installed'})
  }})})
  try {
    const marked = highlights(view.tree())
    assert.equal(view.find(installGuide),null)
    assert.ok(view.find(requirement))
    assert.equal(view.find(parent)?.props.disabled,false)
    assert.equal(marked.length,1)
    assert.match(marked[0],/Codex/)
    assert.equal(marked[0].includes('Claude Code'),false)
    await view.press({text:'Install'})
    assert.deepEqual(highlights(view.tree()),[])
    assert.ok(view.find(requirement))
    assert.equal(view.find(installGuide),null)
    assert.equal(view.find({text:/Select Install/}),null)
    assert.equal(view.find(scopeNote),null)
    assert.equal(view.find({text:'Install'}),null)
  } finally {await view.unmount()}
})

test('a missing destination highlights only its row, then only its picker while editing',async () => {
  const rule = {...config.rules[0],bot:'@missing'}
  const info = {...manager,config:{...config,notifyAgent:false,inboxEnabled:false,
    rules:[rule,{...rule,id:'idle',contains:'inactive',enabled:false},{...config.rules[0],id:'ready',contains:'valid'}]}}
  const {view,saves,close} = await fixture(info)
  const marked = () => highlights(view.tree())
  try {
    assert.equal(marked().length,1)
    assert.match(marked()[0],/None.*Edit \[skill-feedback\]/)
    assert.equal(/inactive|Edit valid/.test(marked()[0]),false)
    assert.equal(view.find(pencil)?.props.tone,'warning')
    await view.press(pencil)
    assert.equal(marked().length,1)
    assert.match(marked()[0],/Collection bot/)
    assert.equal(/Keyword|Prompt|Close editor for/.test(marked()[0]),false)
    await view.select(ruleBot,bot)
    assert.deepEqual(marked(),[])
    await view.press(saveRule)
    assert.deepEqual(marked(),[])
    assert.equal(saves.length,1)
  } finally {await close()}
})

test('an idle collection only highlights the switch until it is turned on',async () => {
  const rule = {...config.rules[0],enabled:false}
  const {view,close} = await fixture({...manager,config:{...config,notifyAgent:false,inboxEnabled:false,rules:[rule]}})
  try {
    const marks = highlights(view.tree())
    assert.equal(marks.length,1)
    assert.match(marks[0],/Switch/)
    assert.equal(/Edit /.test(marks[0]),false)
    await view.toggle(view.findAll(ruleSwitch)[0])
    assert.deepEqual(highlights(view.tree()),[])
  } finally {await close()}
})

test('saving a new rule locks its editor and the next edit follows the assigned id and latest file version, even for the same keyword',async () => {
  const info = structuredClone(manager)
  const saves: {ruleId:string|null;version:string;nextAction?:string|null}[] = []
  let release!: () => void
  const firstSave = new Promise<void>(resolve => { release = resolve })
  let start!: () => void
  const saving = new Promise<void>(resolve => { start = resolve })
  const host = mockHost({requests:{
    'bridge.read': () => structuredClone(info),
    'bridge.save': async change => {
      if (change.kind !== 'rule') return 'failed'
      saves.push(change)
      if (saves.length === 1) {
        start()
        await firstSave
        info.config!.version = 'after-create'
        info.config!.rules.push({id:'new-id',contains:'[skill-feedback]',enabled:change.enabled,nextAction:'First sentence'})
        return {created:'new-id'}
      }
      info.config!.rules.at(-1)!.nextAction = change.nextAction!
      return 'saved'
    },
    'skill.manage': () => installed
  }})
  const view = await mount(panel,{host})
  const prompt = {label:'Prompt'}
  try {
    await view.press(add)
    await view.type({label:'Keyword'},'[skill-feedback]',{replace:true})
    await view.type(prompt,'First sentence',{replace:true})
    const write = view.press(saveRule)
    await Promise.race([saving,new Promise(resolve => setTimeout(resolve,1500))])
    await new Promise(resolve => setTimeout(resolve,25))
    assert.equal(saves.length,1)
    assert.equal(view.find(prompt)?.props.disabled,true)
    assert.equal(view.find(saveRule)?.props.disabled,true)
    release()
    await write
    assert.equal(view.find(prompt),null)
    await view.press(view.findAll(pencil)[1])
    await view.type(prompt,'Kept typing',{replace:true})
    await view.press(saveRule)
    assert.deepEqual(saves.map(({ruleId,version,nextAction}) => [ruleId,version,nextAction]),[
      [null,'demo','First sentence'],['new-id','after-create','Kept typing']])
    await view.press(view.findAll(pencil)[1])
    assert.equal(view.valueOf(prompt),'Kept typing')
    await view.press(discard)
    assert.equal(view.find(prompt),null)
    assert.deepEqual([...view.errors,...view.warnings,...view.refusals],[])
  } finally {release();await view.unmount()}
})

const languages = ['en','ja','zh','zh-Hant','ko','es','fr','pt','ru','tr','de']
test('every Orca language has complete labels, placeholders and worker warnings', () => {
  assert.deepEqual(Object.keys(catalogs).sort(),[...languages].sort())
  const en = catalogs.en
  const tokens = (s: string) => (s.match(/\{\w+\}/g) ?? []).sort()
  for (const [tag,copy] of Object.entries(catalogs)) {
    assert.deepEqual(Object.keys(copy).sort(),Object.keys(en).sort(),tag)
    for (const key of Object.keys(en) as Key[]) {
      assert.ok(copy[key].trim(),tag + '.' + key)
      assert.deepEqual(tokens(copy[key]),tokens(en[key]),tag + '.' + key)
      if (key.startsWith('warn')) assert.equal(warningText(tag,en[key]),copy[key])
    }
    assert.equal(warningText(tag,'New diagnostic'),'New diagnostic')
    assert.match(translate(tag,'edit',{name:'$& {name}'}),/\$& \{name\}/)
  }
})

test('regional and script variants follow the host language, unknown locales use English', () => {
  for (const [tag,language] of Object.entries({
    'en-GB':'en', 'ja-JP':'ja', 'ko-KR':'ko', 'pt-BR':'pt', 'es-MX':'es', 'fr-CA':'fr',
    'de-AT':'de', 'tr-TR':'tr', 'ru-RU':'ru', 'zh-CN':'zh', 'zh-SG':'zh', 'zh-Hans-TW':'zh',
    'zh-TW':'zh-Hant', 'zh-HK':'zh-Hant', 'zh-MO':'zh-Hant', 'ZH-hant-cn':'zh-Hant',
    'it-IT':'en', '':'en', 'unknown_language':'en', 'system':'en', 'constructor':'en',
  })) assert.equal(catalogFor(tag),catalogs[language],tag)
})

for (const locale of languages) {
  test('localized panel preserves identifiers, prompts and save behavior: ' + locale, async () => {
    const copy = catalogs[locale]
    const source = 'Use the marker exactly as written.'
    const info = {...manager,skill:source,health:{...manager.health,warnings:['Scan incomplete','New diagnostic']}}
    const {view,saves,close} = await fixture(info,'saved',installed,locale)
    const word = {type:'Input',label:copy.keyword}
    const prompt = {type:'Textarea',label:copy.prompt}
    const button = (text: string) => ({type:'Button',text})
    const action = (label: string) => ({type:'IconButton',label})
    try {
      assert.deepEqual(view.findAll({type:'Heading'}).map(h => h.text),
        ['GitHub Bridge',copy.general,copy.prComments,copy.inboxTitle,copy.collectionTitle])
      assert.ok(view.find({text:copy.inboxHelp}))
      assert.ok(view.find({text:copy.warnIncomplete}))
      assert.ok(view.find({text:'New diagnostic'}))
      assert.equal(view.valueOf({type:'Select',label:copy.prBot}),bot)
      assert.equal(view.valueOf({type:'Select',label:copy.repositories}),'selected')
      await view.press(action(copy.aboutUser))
      assert.ok(view.find({text:translate(locale,'userHelp',{account:'@reader',human:'@alice'})}))
      await view.press(button(copy.how))
      assert.ok(view.find({text:copy.exampleHelp}))
      assert.match(String(view.find({type:'CodeView'})?.props.code),
        /<!-- github-agent-bridge:agent:v1 -->\n<!-- orca-chat: <UUID> -->$/)
      await view.press(button(copy.viewSkill))
      assert.equal(view.find({type:'CodeView',label:'SKILL.md'})?.props.code,source)
      await view.press(action(translate(locale,'edit',{name:'[skill-feedback]'})))
      assert.equal(view.valueOf(word),'[skill-feedback]')
      assert.equal(view.valueOf(prompt),'')
      await view.type(word,'[review]',{replace:true})
      await view.type(prompt,'Keep $& {value}',{replace:true})
      await view.press(button(copy.discardChanges))
      assert.ok(view.find(action(translate(locale,'edit',{name:'[skill-feedback]'}))))
      await view.press(action(copy.addRule))
      assert.equal(view.valueOf(prompt),'')
      assert.equal(view.find(prompt)?.props.placeholder,translate(locale,'example',{value:todoPrompt}))
      await view.select({type:'Select',label:copy.collectionBot},bot)
      assert.deepEqual(saves,[])
      await view.press(button(copy.save))
      assert.deepEqual(saves,[{kind:'rule',ruleId:null,enabled:true,bot,contains:'[todo]',nextAction:todoPrompt,version:'demo'}])
      await view.press(action(translate(locale,'edit',{name:'[todo]'})))
      assert.equal(view.valueOf(prompt),todoPrompt)
      await view.type(prompt,'Keep $& {value}',{replace:true})
      await view.press(button(copy.save))
      assert.equal(saves.length,2)
      assert.equal((saves[1] as {nextAction:string}).nextAction,'Keep $& {value}')
      const input = {type:'Input',label:copy.interval}
      await view.type(input,'0',submit)
      assert.ok(view.find({text:copy.invalidInterval}))
      await view.type(input,'37',submit)
      assert.deepEqual(saves[2],{kind:'interval',value:37,version:'demo'})
      await view.toggle({type:'Switch',label:copy.notifyAgent})
      assert.equal(view.find({type:'Switch',label:copy.reaction})?.props.disabled,true)
      assert.deepEqual(saves[3],{kind:'agent',value:false,version:'demo'})
    } finally { await close() }
  })
}
