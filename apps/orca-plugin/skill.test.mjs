import test from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import { execFileSync } from 'node:child_process'
import { cp, link, mkdir, mkdtemp, readFile, readdir, rename, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { agentMarker, byAgent, representative } from '../../packages/collector/agent.mjs'
import { manageSkill } from './skill.mjs'

const both = state => ({ claude: state, codex: state })
const filename = folder => join(folder, 'SKILL.md')

async function fixture(t) {
  const home = await mkdtemp(join(tmpdir(), 'bridge-skills-'))
  t.after(() => rm(home, { recursive: true, force: true }))
  return {
    home, run: action => manageSkill(action, home),
    claude: join(home, '.claude/skills/github-agent-bridge-pr-marker'),
    codex: join(home, '.agents/skills/github-agent-bridge-pr-marker')
  }
}

test('only an explicit install writes the shared marker skill, repeat operations are safe', async t => {
  const { home, run, claude, codex } = await fixture(t)
  assert.throws(() => run({ action: 'install', path: 'elsewhere' }), /Unknown skill action/)
  assert.deepEqual(run('status'), both('absent'))
  assert.deepEqual(run('remove'), both('absent'))
  assert.deepEqual(await readdir(home), [])
  assert.deepEqual(run('install'), both('installed'))
  const text = await readFile(filename(claude), 'utf8')
  assert.equal(text, await readFile(filename(codex), 'utf8'))
  assert.match(text, /^---\nname: github-agent-bridge-pr-marker\ndescription: .+\n---\n/)
  const before = await stat(filename(claude))
  assert.deepEqual(run('install'), both('installed'))
  assert.equal((await stat(filename(claude))).ino, before.ino)
  assert.deepEqual(run('status'), both('installed'))
  assert.deepEqual(run('remove'), both('absent'))
  assert.deepEqual(run('remove'), both('absent'))
  for (const folder of [claude, codex]) await assert.rejects(stat(folder), { code: 'ENOENT' })
  assert.deepEqual(run('install'), both('installed'))
})

test('the PR template routes to its chat and omitting its last line marks a comment without a route', async t => {
  const { run, codex } = await fixture(t)
  assert.deepEqual(run('install'), both('installed'))
  const text = await readFile(filename(codex), 'utf8')
  const template = text.match(/```markdown\n([\s\S]*?)\n```/)?.[1]
  const route = '<!-- orca-chat: <UUID> -->'
  assert.equal(template, `🤖 **Codex**\n\n---\n\nPost body\n\n${agentMarker}\n${route}`)
  assert.deepEqual(text.split('\n').filter(line => line.includes('<!--')), [agentMarker,route])
  assert.ok(text.includes('ORCA_AGENT_SESSION_ID') && text.includes('gh pr edit --body-file'))
  const policy = { agentMarkers: { repos: ['demo/book'], authors: ['alice'] } }
  const recognized = body => byAgent({ author: 'Alice', repo: 'demo/book', body }, policy)
  for (const header of ['🤖 **Claude Code**', '🤖 **Codex**']) {
    assert.ok(text.includes(header))
    const id = '11111111-1111-4111-8111-111111111111'
    const pr = { body: template.replace('🤖 **Codex**', header).replace('<UUID>', id) }
    const body = pr.body.split('\n').slice(0, -1).join('\n')
    assert.equal(recognized(pr.body), true)
    assert.equal(representative(pr), id)
    assert.equal(representative({body}), null)
    assert.equal(recognized(body), true)
    assert.equal(recognized(body.replace(agentMarker, '')), false)
  }
})

test('the installed session check yields only the current structured Orca UUID and stays silent elsewhere', async t => {
  const { home, run, claude, codex } = await fixture(t)
  run('install')
  const uuid = 'Adf01234-abCD-40af-a011-0123456789ab'
  const outside = [
    {}, {ORCA_AGENT_SESSION_ID:uuid}, {ORCA_STRUCTURED_SESSION:'1'},
    ...['0','01','1 ','1.0'].map(flag => ({ORCA_STRUCTURED_SESSION:flag,ORCA_AGENT_SESSION_ID:uuid})),
    ...['', 'orca_session_id:', '00000000-0000-0000-0000-000000000000', 'orca_session_id:orca_session_id:'+uuid,
      uuid.slice(1),uuid+' ',uuid+'\n',uuid+'\n'+uuid,'g'+uuid.slice(1),'$(touch unexpected)',
      'orca_session_id:00000000-0000-0000-0000-000000000000',uuid.replace('-', '_')]
      .map(id => ({ORCA_STRUCTURED_SESSION:'1',ORCA_AGENT_SESSION_ID:id}))
  ]
  for (const folder of [claude,codex]) {
    const text = await readFile(filename(folder),'utf8')
    const gate = text.match(/```sh\n([\s\S]*?)\n```/)?.[1]
    assert.ok(gate)
    const session = env => execFileSync('/bin/sh',['-eu','-c',gate],
      { cwd:home,env:{PATH:'/usr/bin:/bin',...env},encoding:'utf8' })
    for (const env of outside) assert.equal(session(env),'')
    for (const value of [uuid,'orca_session_id:'+uuid]) {
      const checked = session({ORCA_STRUCTURED_SESSION:'1',ORCA_AGENT_SESSION_ID:value})
      assert.equal(checked,uuid+'\n')
      assert.equal(representative({body:'PR\n'+agentMarker+'\n<!-- orca-chat: '+checked.trim()+' -->'}),uuid.toLowerCase())
    }
  }
  assert.deepEqual((await readdir(home)).sort(),['.agents','.claude'])
})

test('install leaves an older managed skill alone and explicit reinstallation works', async t => {
  const { run, claude, codex } = await fixture(t)
  const previous = Buffer.from(`Outdated\n\n${agentMarker}\n`)
  // Change just the bundled source for the first install so both receipts are genuine.
  t.mock.method(fs, 'readFileSync', () => previous, { times: 1 })
  assert.deepEqual(run('install'), both('installed'))
  assert.deepEqual(run('status'), both('older'))
  assert.deepEqual(run('install'), both('older'))
  for (const folder of [claude, codex]) assert.deepEqual(await readFile(filename(folder)), previous)
  assert.deepEqual(run('remove'), both('absent'))
  assert.deepEqual(run('install'), both('installed'))
  const source = await readFile(new URL('../../skills/github-agent-bridge-pr-marker/SKILL.md', import.meta.url))
  for (const folder of [claude, codex]) assert.deepEqual(await readFile(filename(folder)), source)
})

test('a separate user skill called github-pr-post is never adopted or removed', async t => {
  const { home, run } = await fixture(t)
  const names = ['.claude', '.agents'].map(dir => join(home, dir, 'skills', 'github-pr-post'))
  for (const name of names) {
    await mkdir(name, { recursive: true })
    await writeFile(filename(name), 'user skill')
  }
  assert.deepEqual(run('status'), both('absent'))
  assert.deepEqual(run('install'), both('installed'))
  assert.deepEqual(run('remove'), both('absent'))
  for (const name of names) assert.equal(await readFile(filename(name), 'utf8'), 'user skill')
})

test('never adopt an empty folder or an identical skill installed by someone else', async t => {
  const { run, claude, codex } = await fixture(t)
  await mkdir(claude, { recursive: true })
  assert.deepEqual(run('install'), { claude: 'protected', codex: 'installed' })
  assert.deepEqual(await readdir(claude), [])
  const text = await readFile(filename(codex))
  await writeFile(filename(claude), text)
  assert.deepEqual(run('remove'), { claude: 'protected', codex: 'absent' })
  assert.deepEqual(await readFile(filename(claude)), text)
  assert.deepEqual(run('install'), { claude: 'protected', codex: 'installed' })
})

test('partial writes roll back only this attempt and the other provider remains usable', async t => {
  const { run, claude } = await fixture(t)
  for (const failure of [1, 2]) {
    let calls = 0
    const write = fs.writeFileSync
    const mock = t.mock.method(fs, 'writeFileSync', (fd, data) => {
      if (++calls !== failure) return write(fd, data)
      write(fd, 'partial')
      throw Error('disk full')
    })
    try {
      assert.deepEqual(run('install'), { claude: 'error', codex: 'installed' })
    } finally { mock.mock.restore() }
    await assert.rejects(stat(claude), { code: 'ENOENT' })
    assert.deepEqual(run('install'), both('installed'))
    assert.deepEqual(run('remove'), both('absent'))
  }
})

test('an edit, extra file, or missing receipt protects only that provider', async t => {
  const { run, claude, codex } = await fixture(t)
  run('install')
  await writeFile(filename(claude), 'my edits')
  assert.deepEqual(run('remove'), { claude: 'protected', codex: 'absent' })
  assert.deepEqual(run('install'), { claude: 'protected', codex: 'installed' })
  assert.equal(await readFile(filename(claude), 'utf8'), 'my edits')
  const note = join(codex, 'my-notes')
  await writeFile(note, 'keep')
  assert.deepEqual(run('remove'), both('protected'))
  assert.equal(await readFile(note, 'utf8'), 'keep')
  await rm(note)
  await rm(join(codex, '.github-agent-bridge'))
  assert.deepEqual(run('remove'), both('protected'))
  assert.ok((await stat(filename(codex))).isFile())
})

test('copied receipts and replacement files with identical text are not removable', async t => {
  const { home, run, claude, codex } = await fixture(t)
  run('install')
  await rename(claude, join(home, 'original'))
  await cp(join(home, 'original'), claude, { recursive: true })
  await rename(filename(codex), join(home, 'original.md'))
  await cp(join(home, 'original.md'), filename(codex))
  for (const action of ['status', 'install', 'update', 'remove']) assert.deepEqual(run(action), both('protected'))
  assert.deepEqual(await readFile(filename(codex)), await readFile(filename(claude)))
})

test('links in the destination path or files never redirect removal or installation', async t => {
  const { home, run, claude, codex } = await fixture(t)
  const outside = join(home, 'elsewhere')
  await mkdir(outside)
  await symlink(outside, join(home, '.claude'))
  assert.deepEqual(run('install'), { claude: 'protected', codex: 'installed' })
  assert.deepEqual(await readdir(outside), [])
  await rm(join(home, '.claude'))
  assert.deepEqual(run('install'), both('installed'))
  await link(filename(claude), join(outside, 'hardlink'))
  await rename(filename(codex), join(outside, 'original'))
  await symlink(join(outside, 'original'), filename(codex))
  assert.deepEqual(run('remove'), both('protected'))
  assert.deepEqual(await readFile(filename(codex)), await readFile(filename(claude)))
})

test('update replaces only a managed old version, rechecking edits and leaving absent providers alone', async t => {
  const { run, claude, codex } = await fixture(t)
  t.mock.method(fs, 'readFileSync', () => Buffer.from('old'), { times: 1 })
  run('install')
  await writeFile(filename(codex), 'my edit')
  assert.deepEqual(run('update'), { claude: 'installed', codex: 'protected' })
  assert.deepEqual(run('status'), { claude: 'installed', codex: 'protected' })
  assert.equal(await readFile(filename(codex), 'utf8'), 'my edit')
  assert.deepEqual(run('remove'), { claude: 'absent', codex: 'protected' })
  assert.deepEqual(run('update'), { claude: 'absent', codex: 'protected' })
  await assert.rejects(stat(claude), { code: 'ENOENT' })
})

test('a failed replacement restores the original receipt and the next update succeeds', async t => {
  const { run, claude } = await fixture(t)
  t.mock.method(fs, 'readFileSync', () => Buffer.from('old'), { times: 1 })
  run('install')
  const rename = fs.renameSync
  let moves = 0
  const mock = t.mock.method(fs, 'renameSync', (from, to) => {
    if (++moves === 2) throw Error('move failed')
    return rename(from, to)
  })
  try { assert.deepEqual(run('update'), { claude: 'error', codex: 'installed' }) }
  finally { mock.mock.restore() }
  assert.equal(await readFile(filename(claude), 'utf8'), 'old')
  assert.deepEqual(run('status'), { claude: 'older', codex: 'installed' })
  assert.deepEqual(run('update'), both('installed'))
  assert.deepEqual(run('remove'), both('absent'))
})
