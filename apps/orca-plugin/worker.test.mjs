import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createDelivery } from '../../packages/orca/index.mjs'
import { start } from './index.mjs'
import { manageSkill } from './skill.mjs'

// Orca supplies this module only to its own plugin test runner.
const kit = await import('orca/testing').catch(error => {
  if (error.code !== 'ERR_MODULE_NOT_FOUND') throw error
})
if (kit) test('Orca worker mounts with the manifest permissions without opening a panel', async () => {
  const worker = await kit.mountWorker(await import('./index.mjs'), {
    host: kit.mockHost({
      capabilities: ['settings:own', 'storage:own'],
      settings: { manager: false }
    }),
    commands: ['bridge.status', 'bridge.refresh']
  })
  try {
    await new Promise(resolve => setImmediate(resolve))
    assert.match(await worker.command('bridge.status'), /Local/)
    assert.equal(worker.refusals.length, 0)
    assert.equal(worker.posts.length, 0)
  } finally {
    await worker.deactivate()
  }
})

if (kit) test('skill panel requests reach only the bundled installer, independently of monitoring', async t => {
  const home = await mkdtemp(join(tmpdir(), 'bridge-panel-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  let instance
  const worker = await kit.mountWorker({
    default(orca) { instance = start(orca, { skill: (action, _, target) => manageSkill(action, home, target) }) },
    deactivate() { instance.stop() }
  }, {
    host: kit.mockHost({
      capabilities: ['settings:own', 'storage:own'],
      settings: { manager: false }
    })
  })
  const request = (action, panel = 'pr-skill') => worker.request('skill.manage', action, { panel })
  try {
    const info = await worker.request('bridge.read',null,{panel:'pr-skill'})
    assert.equal(info.skill, await readFile(new URL('../../skills/github-agent-bridge-pr-marker/SKILL.md',import.meta.url),'utf8'))
    await assert.rejects(request('install', 'other'))
    await assert.rejects(request({ action: 'install', home }))
    const view = await kit.mount(await import('./panel.tsx'), {
      panelId: 'pr-skill',
      host: kit.mockHost({ requests: { 'skill.manage': action => request(action),
        'skill.provider': input => worker.request('skill.provider', input, { panel:'pr-skill' }),
        'bridge.read': () => worker.request('bridge.read', null, { panel: 'pr-skill' }) } })
    })
    try {
      assert.deepEqual(await request('status'), { claude: 'absent', codex: 'absent' })
      assert.equal(view.findAll({ text: 'Install' }).length, 2)
      await request('install')
      assert.deepEqual(await request('status'), { claude: 'installed', codex: 'installed' })
      await view.press({ label: 'Refresh' })
      assert.equal(view.find({ type: 'Badge', text: 'Installed' })?.props.tone, 'success')
      await view.press({ text: 'View skill' })
      const documents = view.findAll({ type: 'CodeView' })
      assert.equal(documents.length, 1)
      assert.equal(documents[0].props.code, await readFile(join(home,'.agents/skills/github-agent-bridge-pr-marker/SKILL.md'),'utf8'))
      assert.equal(documents[0].props.wrap, true)
      assert.equal(documents[0].props.lineNumbers, false)
      assert.equal(documents[0].props.maxHeight, 'none')
      await view.press({ text: 'View skill' })
      assert.equal(view.find({ type: 'CodeView' }), null)
      await view.press({ text: 'How it works' })
      const example = info.skill.match(/```markdown\n([\s\S]*?)\n```/)?.[1]
      assert.ok(example)
      assert.equal(view.find({ type: 'CodeView' })?.props.code, example)
      await view.press({ text: 'How it works' })
      assert.equal(view.findAll({ text: 'Installed' }).length, 2)
      for (const name of ['Claude Code','Codex']) {
        const control = view.find({ type: 'IconButton', label: 'Remove skill from ' + name })
        assert.equal(control?.props.icon, 'remove')
        assert.equal(control?.props.variant, 'ghost')
      }
      assert.equal(view.find({ text: 'Remove skill' }), null)
      await view.press({ label: 'Remove skill from Claude Code' })
      assert.ok(view.find({ text: 'Remove the skill from Claude Code?' }))
      await view.press({ text: 'Cancel' })
      assert.equal(view.find({ text: 'Remove skill' }), null)
      assert.deepEqual(await request('status'), { claude: 'installed', codex: 'installed' })
      await view.press({ label: 'Remove skill from Claude Code' })
      await view.press({ text: 'Remove skill' })
      assert.deepEqual(await request('status'), { claude:'absent', codex:'installed' })
      await view.press({ label: 'Remove skill from Codex' })
      await view.press({ text: 'Remove skill' })
      assert.deepEqual(await request('status'), { claude: 'absent', codex: 'absent' })
      // Simulate an earlier bundled file, retaining a genuine installation receipt.
      const previous = Buffer.from('previous marker skill\n')
      const fake = t.mock.method(fs, 'readFileSync', () => previous, {times:1})
      try {
        assert.deepEqual(manageSkill('install', home, 'claude'), {claude:'installed',codex:'absent'})
      } finally { fake.mock.restore() }
      const file = join(home,'.claude/skills/github-agent-bridge-pr-marker/SKILL.md')
      await view.press({label:'Refresh'})
      assert.ok(view.find({text:'Outdated'}))
      assert.deepEqual(await readFile(file),previous)
      await view.press({text:'Update'})
      assert.equal(view.find({text:'Update'}),null)
      assert.equal(view.find({text:'Outdated'}),null)
      assert.deepEqual(await request('status'), {claude:'installed',codex:'absent'})
      assert.equal(await readFile(file,'utf8'),info.skill)
      assert.deepEqual(view.errors, [])
    } finally { await view.unmount() }
    assert.ok(worker.posts.every(post => post.event === 'bridge.health'))
    assert.deepEqual(worker.refusals, [])
  } finally { await worker.deactivate() }
})

// Exercise the packaged helper in both the local-only and full distributions.
if (kit) test('packaged sync records survive restart and confirm only the applied PR', async t => {
  const { verifyRequest, markApplied } = await import('../../packages/inbox-sync/index.mjs')
  const stateDir = await mkdtemp(join(tmpdir(), 'bridge-plugin-'))
  t.after(() => rm(stateDir, { recursive: true, force: true }))
  const dir = join(stateDir, 'inbox-sync')
  const home = '55555555-5555-4555-8555-555555555555'
  const repo = 'example/docs'
  const target = { human: 'alice', bot: 'bot:one', repos: [repo] }
  const config = { human: 'alice', inboxes: [target] }
  const sent = []
  const cli = async args => {
    switch (args[1]) {
      case 'list': return { bots: [{ id: 'one' }] }
      case 'chats': return { chats: [{ home: true, homeOf: 'owner', id: home }] }
      case 'show': return { kind: 'chat', orcaSessionId: home }
      case 'send':
        sent.push(JSON.parse(args[3]))
        assert.equal(await verifyRequest(dir, sent[0]), true)
        return { status: 'accepted', receipt: { requestId: 'test', orcaSessionId: home } }
      default: throw Error('unexpected command')
    }
  }
  const restart = () => createDelivery({ stateDir, config, cli }).syncInbox
  const changes = [1, 2].map(number => ({
    pr: { repo, number, url: 'https://github.com/example/docs/pull/' + number,
      state: 'open', assignees: ['alice'], updatedAt: '2026-01-01T00:00:00.000Z' },
    assessment: { visible: true, human: [], agent: [] }, revision: number === 1 ? 1 : 'two'
  }))
  const batch = { ...target, changes, key: 'local-test', beforeSend: async () => true }
  assert.equal((await restart()(batch)).status, 'accepted')
  const [first, second] = sent[0].changes
  assert.equal(await verifyRequest(dir, { ...sent[0], changes: [first] }), false)
  await markApplied(dir, sent[0], first)
  const { checkApplied } = restart()
  assert.equal(await checkApplied({ ...target, ...first, key: batch.key }), true)
  assert.equal(await checkApplied({ ...target, ...second, key: batch.key }), false)
  await markApplied(dir, sent[0], second)
  assert.equal((await restart()(batch)).status, 'applied')
  assert.equal(sent.length, 1)
})

const collecting = { collectionEnabled: true, rules: [{ id: 'todo', bot: '@tasks' }] }

function setup({ manager = false, run, config = { intervalSeconds: 45, ...collecting },
  saved = {}, inboxBot = '', cli, inboxSync } = {}) {
  const settings = { manager, stateDir: '/state', configPath: '/config', inboxBot }
  const events = {}, commands = {}, statuses = [], polls = []
  let now = 0
  let timer
  const worker = start({
    host: { async call(method, params) {
      if (method === 'settings.get') return { settings }
      if (method === 'settings.set') { settings[params.key] = params.value; return }
      if (method === 'statusBar.update') { statuses.push(params); return }
      throw Error('unexpected method')
    } },
    settings: { onDidChange(handler) { events.setting = handler } },
    storage: { get(key) { return saved[key] }, set(key, value) { saved[key] = value } },
    commands: { register(id, fn) { commands[id] = fn } },
    events: { on(id, fn) { events[id] = fn } }
  }, {
    clock: () => now,
    schedule(fn, ms) { timer = { fn, ms }; return timer },
    cancel() { timer = undefined },
    bridge: async () => ({
      loadConfig: async () => structuredClone(config),
      runOnce: async options => {
        polls.push(options)
        return run ? run(options) : { ok: true }
      }
    }),
    inboxSync, cli: cli ?? (async () => { throw Error('unexpected CLI call') })
  })
  return { worker, commands, events, settings, saved, polls, statuses,
    wake(ms) { now += ms; return timer.fn() }, timer: () => timer }
}

test('skill-only mode never starts polling or registers workspace listeners', async () => {
  const s = setup()
  await s.worker.ready
  await s.wake(120000)
  assert.deepEqual(s.polls, [])
  assert.deepEqual(Object.keys(s.commands).sort(), ['bridge.refresh', 'bridge.status'])
  assert.deepEqual(Object.keys(s.events), ['setting'])
  s.worker.stop()
})

test('an idle manager skips startup, timer, wake and manual scans without changing the last success', async t => {
  const previous = '2026-01-01T00:00:00.000Z'
  const config = { notifyAgent: false, reactOnReceipt: true, inboxEnabled: false,
    inboxes: [{human:'alice',bot:'@review'}], ...collecting, collectionEnabled: false }
  const s = setup({ manager: true, config, saved: {lastSuccess: previous}, inboxBot: '@old' })
  t.after(() => s.worker.stop())
  await s.worker.ready
  for (const elapsed of [10000, 20000, 86400000]) await s.wake(elapsed)
  s.commands['bridge.refresh']()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.polls.length, 0)
  assert.equal(s.saved.lastSuccess, previous)
  assert.match(s.commands['bridge.status'](), /^Idle /)
  assert.equal(s.statuses.length, 1)
  config.inboxEnabled = true
  await s.wake(10000)
  assert.equal(s.polls.length, 1)
  assert.equal(typeof s.polls[0].syncInbox, 'function')
  assert.match(s.commands['bridge.status'](), /^Monitoring /)
  const last = s.saved.lastSuccess
  config.inboxEnabled = false
  await s.wake(10000)
  await s.wake(60000)
  assert.equal(s.polls.length, 1)
  assert.equal(s.saved.lastSuccess, last)
  assert.match(s.commands['bridge.status'](), /^Idle /)
})

test('monitoring needs a repository and at least one working notification route', async () => {
  for (const [config, expected] of [
    [{ inboxEnabled: true, inboxes: [] }, 0],
    [{ collectionEnabled: true, rules: [] }, 0],
    [{ collectionEnabled: true, rules: [{id:'one'}, {id:'two',bot:'@reader',enabled:false}] }, 0],
    [{ notifyAgent: true, include: [] }, 0],
    [{ ...collecting, include: ['demo/book'], exclude: ['demo/book'] }, 0],
    [{ notifyAgent: true }, 1],
    [{ inboxEnabled: true }, 1],
    [{ ...collecting, include: ['demo/book','demo/code'], exclude: ['demo/book'] }, 1]
  ]) {
    const s = setup({ manager: true, config: {inboxEnabled:false, ...config}, inboxBot: '@old' })
    try {
      await s.worker.ready
      assert.equal(s.polls.length, expected, JSON.stringify(config))
    } finally { s.worker.stop() }
  }
})

test('turning off the last destination revokes the current pass and keeps the rate limit on resume', async t => {
  const config = { ...collecting }
  const waiting = Promise.withResolvers()
  const s = setup({manager:true, config, run:() => waiting.promise})
  t.after(() => s.worker.stop())
  await new Promise(resolve => setImmediate(resolve))
  const [pass] = s.polls
  config.collectionEnabled = false
  s.events.setting()
  assert.equal(pass.signal.aborted, true)
  assert.equal(await pass.canWrite(), false)
  waiting.resolve({warnings:[{code:'GITHUB_RATE_LIMIT',retryAfterMs:95000}]})
  await s.worker.ready
  await s.wake(0)
  assert.match(s.commands['bridge.status'](), /^Idle /)
  assert.equal(s.saved.lastSuccess, undefined)
  config.collectionEnabled = true
  s.events.setting()
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.polls.length, 1)
  assert.match(s.commands['bridge.status'](), /Waiting for the GitHub API/)
  await s.wake(95000)
  assert.equal(s.polls.length, 2)
})

test('activation, wake and manual refresh cannot overlap', async () => {
  const gate = Promise.withResolvers()
  const s = setup({ manager: true, run: () => gate.promise })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(s.polls.length, 1)
  assert.equal(s.polls[0].writeReminders, false)
  assert.equal(s.polls[0].syncInbox, undefined)
  s.commands['bridge.refresh']()
  assert.equal(s.timer(), undefined)
  gate.resolve({ ok: true })
  await s.worker.ready
  await s.wake(0)
  assert.equal(s.polls.length, 1)
  await s.wake(45000)
  assert.equal(s.polls.length, 2)
  await s.wake(500000)
  assert.equal(s.polls.length, 3)
  assert.match(s.saved.lastSuccess, /Z$/)
  s.worker.stop()
})

test('config reload, safe errors, management opt-out and no catch-up burst', async () => {
  const s = setup({ manager: true, run() { throw Error('private data') } })
  await s.worker.ready
  assert.match(s.commands['bridge.status'](), /Needs attention/)
  assert.doesNotMatch(JSON.stringify(s.statuses), /private data/)
  assert.equal(s.saved.lastSuccess, undefined)
  s.settings.inboxBot = 'bot:pr'
  s.settings.writeReminders = true
  s.events.setting({ key: 'inboxBot' })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal(typeof s.polls[1].syncInbox, 'function')
  assert.equal(s.polls[1].writeReminders, false)
  s.settings.manager = false
  s.events.setting({ key: 'manager' })
  await new Promise(resolve => setImmediate(resolve))
  await s.wake(999999)
  assert.equal(s.polls.length, 2)
  s.worker.stop()
})

test('write guard re-reads account, scopes, bot settings and manager without waiting for events', async () => {
  const config = { account: 'owner', include: ['example/docs'], ...collecting }
  const gate = Promise.withResolvers()
  const s = setup({ manager: true, config, run: () => gate.promise })
  await new Promise(resolve => setImmediate(resolve))
  const { canWrite, writeReminders, signal } = s.polls[0]
  assert.equal(writeReminders, false)
  assert.equal(await canWrite(), true)
  for (const [source, changes] of [[config, { account: 'other', include: [], rules: [{ id: 'new' }] }],
    [s.settings, { manager: false, inboxBot: 'bot:new', configPath: '/other', stateDir: '/elsewhere',
      writeReminders: true }]]) {
    for (const [key, value] of Object.entries(changes)) {
      const saved = structuredClone(source)
      source[key] = value
      assert.equal(await canWrite(), false, key)
      delete source[key]
      Object.assign(source, saved)
    }
  }
  s.events.setting({ key: 'manager' })
  assert(signal.aborted)
  assert.equal(await canWrite(), false)
  gate.resolve({ ok: true })
  await s.worker.ready
  assert.equal(s.saved.lastSuccess, undefined)
  s.worker.stop()
})

test('explicit inbox targets take precedence and restart restores waiting and unknown from Bridge', async () => {
  const config = { inboxes: [{ human: 'alice', bot: 'bot:one', repos: ['example/docs'] }] }
  const pending = [{ kind: 'inbox', status: 'accepted' }, { status: 'unknown' },
    { status: 'pending', reason: 'limit' }, { status: 'pending' }]
  const warnings = ['INVALID_RULE', 'UNREGISTERED_ASSIGNEE', 'WRITE_BLOCKED',
    'GITHUB_NOT_SENT', 'GITHUB_REJECTED'].map(code => ({ code }))
  const saved = {}
  for (const inboxBot of ['', 'bot:legacy']) {
    const s = setup({ manager: true, saved, config, inboxBot, run: () => ({ pending, warnings }) })
    await s.worker.ready
    assert.equal(s.polls[0].inboxBot, undefined)
    assert.equal(typeof s.polls[0].syncInbox.checkApplied, 'function')
    assert.equal(typeof s.polls[0].deliver.resolveBot, 'function')
    const status = s.commands['bridge.status']()
    for (const label of ['Waiting for sync', 'Delivery uncertain', 'Delivery limit reached', 'Delivery pending', 'collection rules',
      'no PR bot', 'Write canceled', 'Post not sent to GitHub', 'GitHub rejected the post']) assert(status.includes(label), label)
    assert.equal(s.statuses.at(-1).tone, 'warning')
    s.worker.stop()
    assert.equal(await s.polls[0].canWrite(), false)
  }
  const disabled = setup({ manager: true, inboxBot: 'bot:legacy', config: { inboxes: [], ...collecting } })
  await disabled.worker.ready
  assert.equal(disabled.polls[0].syncInbox, undefined)
  disabled.worker.stop()
})

test('deactivation aborts an active lookup and prevents stale writes and success status', async () => {
  const started = Promise.withResolvers()
  const lookup = Promise.withResolvers()
  let sent = 0
  const s = setup({ manager: true, inboxBot: 'bot:id', config: {
    human: 'alice', rules: [{ id: 'feedback', bot: '@ops' }]
  }, cli: async (args, signal) => {
    if (args[1] === 'send') sent++
    started.resolve(signal)
    return lookup.promise
  }, run: async ({ deliver }) => {
    await deliver.resolveBot('@ops')
    return { ok: true }
  } })
  const signal = await started.promise
  s.worker.stop()
  assert(signal.aborted)
  lookup.resolve({ bots: [{ id: 'id', name: 'ops' }] })
  await s.worker.ready
  assert.equal(sent, 0)
  assert.equal(s.timer(), undefined)
  assert.equal(s.saved.lastSuccess, undefined)
})

test('worker stages each allowed human separately, then revokes stale delivery after a file edit', async () => {
  const repo = 'example/docs'
  const chatId = '55555555-5555-4555-8555-555555555555'
  const config = { human: 'alice', include: [repo],
    inboxes: ['alice', 'bob'].map(human => ({ human, bot: 'bot:' + human, repos: [repo] })) }
  const requests = [], sent = [], outcomes = []
  const s = setup({ manager: true, config, cli: async args => {
    switch (args[1]) {
      case 'list': return { bots: [{ id: 'alice' }, { id: 'bob' }] }
      case 'chats': return { chats: [{ home: true, homeOf: 'owner', id: chatId }] }
      case 'show': return { kind: 'chat', orcaSessionId: chatId }
      case 'send':
        sent.push(JSON.parse(args[3]))
        return { status: 'accepted', receipt: { requestId: 'request', orcaSessionId: chatId } }
      default: throw Error('unexpected lookup')
    }
  }, inboxSync: async () => ({
    async stageRequest(dir, payload) {
      requests.push({ dir, payload })
      if (payload.human === 'bob') config.include = []
    },
    async isApplied() { return false }
  }), run: async ({ syncInbox, config: initial }) => {
    const pr = { repo, number: 1, state: 'open', url: 'https://github.com/example/docs/pull/1',
      assignees: ['alice', 'bob'], updatedAt: '2026-01-01T00:00:00.000Z' }
    const changes = [{ pr, assessment: { human: [], agent: [], visible: true }, revision: 1 }]
    for (const { bot, human } of initial.inboxes) {
      const result = await syncInbox({ human, bot, changes, key: human, beforeSend: async () => true })
      outcomes.push(result.status)
    }
    return { pending: outcomes.map(status => ({ kind: 'inbox', status })) }
  } })
  await s.worker.ready
  assert.deepEqual(outcomes, ['accepted', 'pending'])
  assert.deepEqual(requests.map(r => r.payload.human), ['alice', 'bob'])
  assert(requests.every(r => r.dir === '/state/inbox-sync'))
  assert.deepEqual(sent, [requests[0].payload])
  assert.match(s.commands['bridge.status'](), /Write canceled/)
  s.worker.stop()
})

test('local interval edits shorten or extend a single deadline without a burst', async t => {
  const config = {intervalSeconds:120, ...collecting}
  const s = setup({manager:true,config})
  t.after(() => s.worker.stop())
  await s.worker.ready
  assert.equal(s.timer().ms,10000)
  await s.wake(10000)
  assert.equal(s.polls.length,1)
  config.intervalSeconds = 10
  config.reactOnReceipt = true
  await s.wake(10000)
  assert.equal(s.polls.length,2)
  assert.equal(s.polls.at(-1).config.reactOnReceipt,true)
  config.intervalSeconds = 60
  await s.wake(10000)
  await s.wake(49000)
  assert.equal(s.polls.length,2)
  assert.equal(s.timer().ms,1000)
  await s.wake(1000)
  assert.equal(s.polls.length,3)
  await s.wake(500000)
  assert.equal(s.polls.length,4)
})

test('rate limits survive manual and settings refreshes, back off and resume after restart', async t => {
  const saved = {}
  let count = 0
  const options = {manager:true,saved,config:{intervalSeconds:10, ...collecting},run(){
    if (++count === 1) throw Object.assign(Error('private'),{code:'GITHUB_RATE_LIMIT',retryAfterMs:95000})
    if (count === 2) return {warnings:[{code:'GITHUB_RATE_LIMIT'},{code:'REACTION_FAILED'}]}
    return {complete:true}
  }}
  const s = setup(options)
  await s.worker.ready
  assert.equal(saved.retryAt,95000)
  s.commands['bridge.refresh']()
  s.events.setting({key:'manager'})
  await new Promise(resolve => setImmediate(resolve))
  await s.wake(94000)
  assert.match(s.commands['bridge.status'](),/Waiting for the GitHub API/)
  assert.equal(count,1)
  await s.wake(1000)
  assert.equal(saved.retryAt,215000)
  assert.match(s.commands['bridge.status'](),/Could not add the receipt reaction/)
  s.worker.stop()
  const next = setup(options)
  t.after(() => next.worker.stop())
  await next.worker.ready
  await next.wake(214999)
  assert.equal(count,2)
  await next.wake(1)
  assert.equal(count,3)
  assert.match(next.commands['bridge.status'](),/Monitoring/)
})
