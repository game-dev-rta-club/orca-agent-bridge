import {
  env, CodeView, Input, Textarea, atom, Badge, Box, Button, Heading, IconButton, plugin, read, Row,
  Select, Separator, set, Stack, Switch, Text, Toolbar, type OrcaNode, type PanelContext
} from 'orca'
import { translate, warningText, type Values } from './locales/index.ts'
import en, { type Key } from './locales/en.ts'

// Read the host language when rendering, including after the panel reopens.
function t<K extends Key>(key: K, ...args: Values<K>): string {
  return translate(env.locale, key, ...args)
}

type State = 'absent' | 'installed' | 'older' | 'protected' | 'error'
type Status = { claude: State; codex: State }
type Action = 'status' | 'install' | 'update' | 'remove'
type Health = { mode: string; lastSuccess: string; warnings: string[] }
type Bot = { id: string; name: string; paused: boolean }
type Rule = {
  enabled?: boolean; nextAction?: string; defaultAction?: string
  id: string; notificationName?: string; contains?: string; bot?: string; types?: string[]
  authors?: string[]; repos?: string[]; scope?: string[]; enabledAt?: string
}
type Config = {
  inboxEnabled?: boolean; collectionEnabled?: boolean
  defaultPrompt?: string
  selectedRepos?: string[]; staleDefault?: boolean
  version: string; account: string; human: string; include: string[] | null; exclude: string[]
  intervalSeconds: number; reactOnReceipt: boolean; notifyAgent: boolean; notifyAgentSince: string | null
  quietMinutes: number; staleMinutes: number; pausedStaleMinutes?: number; bots: Bot[] | null; rules: Rule[]; invalid: string[]
  inboxes: { human: string; bot: string; mode?: string }[]
}
export type Snapshot = {
  manager: boolean; skill?: string
  error?: string | null; config?: Config; health: Health
}
type Provider = 'claude' | 'codex'
type Scope = { kind: 'scope'; all: boolean; selected: string[]; excluded: string[] }
type Edit = { kind: 'rule'; ruleId: string | null; bot: string | null; enabled: boolean; contains?: string; nextAction?: string | null }
type Feature = 'agent' | 'inboxEnabled' | 'collectionEnabled'
type Change = Scope | Edit | { kind: 'deleteRule'; ruleId: string }
  | { kind: Feature; value: boolean } | { kind: 'stale'; value: number }
  | { kind: 'interval'; value: number } | { kind: 'reaction'; value: boolean }
  | { kind: 'inbox'; bot: string | null }
// Keep the text (including an empty field) until the whole value is valid.
// Only the numeric settings above ever cross the worker boundary.
type TimeInput = { kind: 'seconds'; text: string } | { kind: 'duration'; hours: string; minutes: string }
type Draft = Change | TimeInput | {kind:'ruleToggle'; ruleId:string; bot:string | null; enabled:boolean}
type Result = 'saved' | 'failed' | 'conflict' | 'bot'
declare module 'orca' {
  interface PluginRequests {
    'bridge.search': { input: { version: string; query: string }; output: string[] }
    'skill.provider': { input: { provider: Provider; action: Action }; output: Status }
    'skill.manage': { input: Action; output: Status }
    'bridge.read': { input: null; output: Snapshot }
    'bridge.save': { input: Change & { version: string }; output: Result | {created:string} }
  }
  interface PluginPanelEvents { 'bridge.health': Health & { version?: string | null }; 'bridge.changed': null }
}

const labels = {
  absent: 'absent', installed: 'installed', older: 'older', protected: 'protected', error: 'access'
} as const
const status = atom<Status | null>(null)
const pending = atom<Action | null>(null)
const removing = atom<Provider | null>(null)
// This gates the settings UI only. A manager can still process PRs from
// another machine, and removing a local skill never changes saved switches.
function hasSkill(current: Status | null) {
  return !!current && Object.values(current).some(state => state === 'installed' || state === 'older')
}
function settingsPaused() {
  return !hasSkill(read(status)) || !!read(pending)
}
const busy = { status: 'checking', install: 'installing', update: 'updating', remove: 'removing' } as const
const data = atom<Snapshot | null>(null)
const loading = atom(false)
const expanded = atom<string[]>([])
const selectedRule = atom<string | null>(null)
// Asking about a saved rule must not replace (or flush) the editor's buffer.
const confirmingDelete = atom<string | null>(null)
const rulePage = atom(0)
const repoLists = {
  selected: { title: 'included', add: 'includeRepo' },
  excluded: { title: 'excluded', add: 'excludeRepo' }
} as const
type RepoList = keyof typeof repoLists
const repoLimit = 30
type RepoSearch = { kind: RepoList; query: string; matches?: string[]; error?: boolean }
const search = atom<RepoSearch | null>(null)
let searchTimer: ReturnType<typeof setTimeout> | undefined
let searchId = 0
let firstPage: string[] | undefined
const draft = atom<Draft | null>(null)
const message = atom<Exclude<Result, 'saved'> | 'read' | 'unknown' | null>(null)
const messages = {
  failed: 'saveError', conflict: 'conflict', bot: 'botError', read: 'readError', unknown: 'saveUnknown'
} as const

async function run(action: Action, provider?: Provider) {
  if (read(pending)) return
  if (action !== 'status' && (locked() || read(ruleDraft))) return
  set(removing, null)
  set(pending, action)
  try {
    set(status, provider ? await plugin.request('skill.provider', { provider, action }) : await plugin.request('skill.manage', action))
  } catch {
    set(status, { claude: 'error', codex: 'error' })
  } finally {
    if (action !== 'status' && !hasSkill(read(status))) resetEditor()
    set(pending, null)
  }
}

const writing = atom(false)
// Local rule inputs never enter the settings write queue until Save.
const ruleDraft = atom<Edit | null>(null)
const submitted = atom(false)
let textTimer: ReturnType<typeof setTimeout> | undefined
let sending: Promise<void> | undefined

function stopTimer() {
  clearTimeout(textTimer)
  textTimer = undefined
}

function resetEditor(discard = true) {
  stopTimer()
  set(draft,null)
  set(submitted,false)
  set(message,null)
  closeSearch()
  if (discard) closeRule()
}

async function reload() {
  if (read(loading) || read(writing)) return
  resetEditor()
  set(loading,true)
  try {
    set(data,await plugin.request('bridge.read',null))
  } catch {
    set(data,null)
    set(message,'read')
  } finally { set(loading,false) }
}

type Timing = 'now' | 'typing'

function integer(text: string) {
  const digits = text.trim().replace(/[\uff10-\uff19]/g, digit => String(digit.charCodeAt(0) - 0xff10))
  return /^\d+$/.test(digits) ? Number(digits) : NaN
}

function toChange(edit: Draft): Change | null {
  if (edit.kind === 'ruleToggle') return {...edit,kind:'rule'}
  if (edit.kind === 'seconds') {
    const value = integer(edit.text)
    return value > 0 && value <= 2147483 ? {kind:'interval',value} : null
  }
  if (edit.kind === 'duration') {
    const minutes = integer(edit.minutes)
    const value = integer(edit.hours) * 60 + minutes
    return minutes < 60 && value > 0 && Number.isSafeInteger(value * 60000) ? {kind:'stale',value} : null
  }
  return edit
}

// The enabled state is distinct from a missing destination. Let people set
// up a rule without a bot, but reject an invalid destination.
function issue(change: Change, c: Config) {
  if (change.kind !== 'rule') return null
  const rule = c.rules.find(r => r.id === change.ruleId)
  if ((!rule || rule.contains) && !(change.contains ?? rule?.contains)?.trim()) return 'word'
  if (change.enabled && change.bot && (!rule || rule.bot !== change.bot || rule.enabled === false)
    && lookup(c,change.bot).warning) return 'bot'
  return null
}

function choose(edit: Draft | null, timing: Timing = 'now') {
  if (!edit) {
    if (!read(writing)) resetEditor(read(draft)?.kind === 'deleteRule')
    return
  }
  const c = read(data)?.config
  if (!c || read(loading) || settingsPaused()) return
  // A parent switch only pauses its children. Keep open editors in place.
  if (edit.kind !== 'collectionEnabled' && edit.kind !== 'inboxEnabled' && edit.kind !== 'agent') {
    closeSearch()
  }
  stopTimer()
  set(draft,edit)
  if (read(message) === 'conflict' || read(message) === 'unknown') return
  set(message,null)
  const change = toChange(edit)
  const ready = !!change && !issue(change,c)
  set(submitted,ready)
  if (!ready) return
  if (timing === 'typing') {
    textTimer = setTimeout(() => { textTimer = undefined; void flush() },500)
  } else return flush()
}

// Only one file write is ever in flight. If input changes while the worker is
// reading back the new version, the newest buffer wins on the next pass.
function flush() {
  stopTimer()
  if (!sending) sending = writeChanges().finally(() => { sending = undefined })
  return sending
}

async function writeChanges() {
  set(writing,true)
  try {
    while (read(submitted) && !textTimer && !read(message) && !read(confirmingDelete)) {
      const edit = read(draft)
      const change = edit && toChange(edit)
      const c = read(data)?.config
      if (!edit || !change || !c || settingsPaused() || issue(change,c)) return
      if ((change.kind === 'interval' && change.value === c.intervalSeconds) ||
          (change.kind === 'stale' && change.value === c.staleMinutes)) {
        set(draft,null)
        set(submitted,false)
        return
      }
      const request = change.kind === 'rule' && change.nextAction === null ? {...change,nextAction:''} : change
      const result = await plugin.request('bridge.save',{...request,version:c.version})
      if (typeof result === 'string' && result !== 'saved') {
        set(message,result)
        return
      }
      const fresh = await plugin.request('bridge.read',null)
      const id = typeof result !== 'string' ? result.created : null
      if (!fresh.config || (id && !fresh.config.rules.some(rule => rule.id === id))) {
        set(message,'unknown')
        return
      }
      set(data,fresh)
      if (read(draft) === edit) {
        set(draft,null)
        set(submitted,false)
        if (edit.kind === 'ruleToggle') {
          const form = read(ruleDraft)
          if (form?.ruleId === edit.ruleId) set(ruleDraft,{...form,enabled:edit.enabled})
        } else if (edit.kind === 'rule' || edit.kind === 'deleteRule') {
          closeRule()
          if (id) set(rulePage,Math.floor(fresh.config.rules.findIndex(r => r.id === id) / pageSize))
        }
      }
    }
  } catch { set(message,'unknown') }
  finally { set(writing,false) }
}

export function setup(ctx: PanelContext) {
  ctx.subscriptions.push({dispose:stopTimer},{dispose:cancelSearch})
  function changed() {
    if (read(loading) || read(writing)) return
    if (read(draft) || read(ruleDraft) || read(confirmingDelete)) {
      if (!read(draft)) set(draft,read(ruleDraft))
      stopTimer()
      set(message,'conflict')
    } else void reload()
  }
  ctx.subscriptions.push(plugin.on('bridge.changed', changed))
  ctx.subscriptions.push(plugin.on('bridge.health', health => {
    const current = read(data)
    if (health.version !== undefined && health.version !== (current?.config?.version ?? null)) {
      changed()
      return
    }
    if (!current) return
    const warnings = current.health.warnings
    if (warnings.length === health.warnings.length && warnings.every((w,i) => w === health.warnings[i])) return
    set(data, { ...current, health })
  }))
  void run('status')
  void reload()
}

const list = (items: string[]) => items.join(', ') || t('none')

function lookup(c: Config, address: string) {
  const matches = c.bots?.filter(b => address.startsWith('bot:') ? b.id === address : b.name === address.replace(/^@/, ''))
  const bot = matches?.length === 1 ? matches[0] : null
  const warning = !matches ? 'unverified' : !matches.length ? 'none' :
    !bot ? 'duplicate' : bot.paused ? 'paused' : ''
  return { bot, warning } as const
}

// A row grows with wrapped text or an open editor. Hidden rows leave no hairlines.
function divided(rows: OrcaNode[], size: 'setting' | 'item' = 'setting') {
  return rows.filter(Boolean).map((row, i) => <Box gap="none">
    {i > 0 && <Separator />}
    <Box minHeight={size === 'setting' ? 42 : 32} paddingY="xs" justify="center" gap="sm">{row}</Box>
  </Box>)
}

function card(rows: OrcaNode[], paused: boolean) {
  return <Box border background={paused ? 'muted' : 'card'} radius="lg" paddingX="md" gap="none">
    {divided(rows)}
  </Box>
}

// Page headings are never controls. Each feature starts with a normal settings
// row, so parent and dependent switches use the same inset on the right.
function section(title: string, description: string, rows: OrcaNode[], paused = false) {
  return <Stack gap="sm">
    <Stack gap="xs">
      <Heading level={2}>{title}</Heading>
      <Text muted size="sm">{description}</Text>
    </Stack>
    {card(rows,paused)}
  </Stack>
}

function feature(kind: Feature, title: string, description: string, label: string, enabled: boolean, rows: (paused: boolean) => OrcaNode[]) {
  const change = read(draft)
  const active = change?.kind === kind
  const checked = active ? change.value : enabled
  const blocked = settingsPaused()
  const paused = blocked || !checked
  return section(title,description,[
    <Stack gap="xs">
      <Switch label={label} checked={checked} disabled={blocked || locked()}
        onChange={value => choose({kind,value})} />
      {active && feedback()}
    </Stack>,
    ...rows(paused).filter(Boolean).map(row => nested(row))
  ],paused)
}

function framedList(title: string, count: number, rows: OrcaNode[], required: boolean, action?: OrcaNode) {
  return <Box border radius="md" gap="none">
    <Box background={required && !count ? 'warning' : 'muted'} paddingX="sm" paddingY="xs" minHeight={32} justify="center">
      <Row align="center" gap="sm" wrap>
        <Text weight="medium" size="sm">{title}</Text>
        <Box grow><Text muted size="sm">{String(count)}</Text></Box>
        {action}
      </Row>
    </Box>
    {rows.some(Boolean) && <Separator />}
    <Box paddingX="sm" gap="none">{divided(rows,'item')}</Box>
  </Box>
}

// Tint the existing control in place. Keep the same component tree while
// typing, so validation never remounts an input or moves the caret.
function highlight(needed: boolean) {
  return { background: needed ? 'warning' : 'none', radius: 'sm' } as const
}

function picker(content: OrcaNode, missing = false) {
  return <Box width={160} maxWidth="49%" shrink={false} radius="md" background={missing ? 'warning' : 'none'}>{content}</Box>
}

// Indent dependent controls on the left only, keeping their right edge aligned.
function nested(content: OrcaNode) {
  return <Row gap="none">
    <Box width={12} shrink={false} />
    <Box grow shrink minWidth={0}>{content}</Box>
  </Row>
}

function line(label: string, value: OrcaNode, { muted, indent }: { muted?: boolean; indent?: boolean } = {}) {
  const title = <Text weight="medium" muted={muted}>{label}</Text>
  return (
    <Row justify="end" align="center" gap="xs">
      <Box grow shrink minWidth={0} gap="xs">
        {indent ? nested(title) : title}
      </Box>
      {value}
    </Row>
  )
}

function setting(label: string, value: string) {
  return line(label, <Text muted>{value}</Text>)
}

function repositoryRow(name: string, action?: OrcaNode) {
  const split = name.indexOf('/') + 1
  return <Row align="center" gap="sm">
    <Box grow shrink minWidth={0}>
      <Row gap="none" align="center" wrap>
        <Text muted size="sm">{name.slice(0, split)}</Text>
        <Text size="sm" weight="medium">{name.slice(split)}</Text>
      </Row>
    </Box>
    {action}
  </Row>
}

function closeRule() {
  set(confirmingDelete,null)
  set(ruleDraft,null)
  set(selectedRule, null)
}

function feedback() {
  const note = read(message)
  const change = read(draft)
  if (!change || !note) return null
  const refresh = note === 'conflict' || note === 'unknown' || note === 'bot'
  return <Stack gap="xs">
    <Text size="sm" tone="warning">{t(messages[note])}</Text>
    <Row justify="end" gap="xs" wrap>
      {refresh ? <Button size="sm" variant="outline" onPress={reload}>{t('reload')}</Button> :
        <Button size="sm" variant="outline" onPress={() => choose(change)}>{t('retry')}</Button>}
      {!refresh && <Button size="sm" variant="ghost" onPress={() => choose(null)}>{t('discard')}</Button>}
    </Row>
  </Stack>
}

function events(r: Rule) {
  if (!r.types) return t(r.contains ? 'comments' : 'bothEvents')
  if (r.types.length === 0) return ''
  if (!r.types.includes('comment')) return t('merges')
  return t(r.types.some(type => type !== 'comment') ? 'bothEvents' : 'comments')
}

const open = (id: string) => read(expanded).includes(id)
function toggle(id: string) {
  set(expanded, open(id) ? read(expanded).filter(key => key !== id) : [...read(expanded), id])
}
function disclosure(id: string, title: string, disabled = false) {
  return <Button size="sm" variant="ghost" icon={open(id) ? 'collapse' : 'expand'} disabled={disabled} onPress={() => toggle(id)}>{title}</Button>
}
function locked(active = false) {
  return read(loading) || !!read(confirmingDelete) || ((read(writing) || !!read(draft)) && !active)
}
function cancelSearch() {
  clearTimeout(searchTimer)
  searchTimer = undefined
  searchId++
}
function closeSearch() {
  cancelSearch()
  firstPage = undefined
  set(search, null)
}

// Keep one list's candidates only while its picker is open. The worker returns
// a 31st name when the list is incomplete, so only filter complete lists here.
function findRepos(version: string, kind: RepoList, query: string, immediate = false) {
  if (settingsPaused()) return
  // Return can arrive after the debounce has already sent this query.
  const current = read(search)
  if (current?.kind === kind && current.query === query && !current.error && !searchTimer) return
  cancelSearch()
  const id = searchId
  const request = { kind, query }
  if (firstPage && (!query.trim() || firstPage.length <= repoLimit)) {
    const terms = query.toLowerCase().trim().split(/\s+/)
    set(search,{...request,matches:firstPage.filter(name => terms.every(term => name.includes(term)))})
    return
  }
  set(search,request)
  async function find() {
    searchTimer = undefined
    try {
      const matches = await plugin.request('bridge.search',{version,query})
      if (id !== searchId) return
      if (!query.trim()) firstPage = matches
      set(search,{...request,matches})
    } catch {
      if (id === searchId) set(search,{...request,error:true})
    }
  }
  if (immediate) return find()
  searchTimer = setTimeout(find,450)
}
function repositories(c: Config, kind: RepoList, items: string[], update: (items: string[]) => void, paused = false) {
  const { title, add } = repoLists[kind]
  const active = read(draft)?.kind === 'scope'
  const more = 'list-' + kind
  const current = read(search)
  const adding = current?.kind === kind
  const disabled = paused || locked(active) || read(writing)
  const matches = adding ? current.matches : undefined
  const choices = matches?.filter(r => !items.includes(r))
  const action = adding
    ? <Button size="xs" variant="outline" disabled={disabled} onPress={closeSearch}>{t('closeSearch')}</Button>
    : <IconButton size="xs" variant="outline" icon="add" label={t(add)} disabled={disabled}
        onPress={() => { closeSearch(); return findRepos(c.version,kind,'',true) }} />
  function addRepo(repo: string) {
    update([...items,repo])
    if (items.length >= 3 && !open(more)) toggle(more)
  }
  const editor = adding && <Stack gap="xs">
    <Input type="search" label={t('searchRepos')} labelHidden placeholder={t('searchHint')} maxLength={201}
      value={current.query} disabled={disabled} onChange={v => findRepos(c.version,kind,v)}
      onSubmit={v => findRepos(c.version,kind,v,true)} />
    {!matches && !current.error && <Text muted>{t('searching')}</Text>}
    {current.error && <Row align="center" gap="sm">
      <Box grow minWidth={0}><Text tone="warning">{t('searchFailed')}</Text></Box>
      <Button size="xs" variant="outline" disabled={disabled} onPress={() => findRepos(c.version,kind,current.query,true)}>{t('retry')}</Button>
    </Row>}
    {choices && !choices.length && <Text muted>{t('noRepos')}</Text>}
    {!!choices?.length && <Stack gap="xs">
      <Text size="sm" muted>{t('results')}</Text>
      <Box background="muted" paddingX="sm" maxHeight={200} scroll="y" gap="none" radius="md">
        {divided(choices.slice(0,repoLimit).map(repo => repositoryRow(repo,
          <IconButton icon="add" size="xs" variant="outline" label={t('addRepo',{repo})} disabled={disabled}
            onPress={() => addRepo(repo)} />)), 'item')}
      </Box>
    </Stack>}
    {matches && matches.length > repoLimit && <Text muted>{t('filterRepos')}</Text>}
  </Stack>
  const rows = [
    editor,
    ...items.slice(0, open(more) ? items.length : 3).map(repo =>
      repositoryRow(repo, <IconButton size="xs" icon="close" label={t('removeRepo',{repo})} disabled={disabled}
        onPress={() => update(items.filter(r => r !== repo))} />)),
    items.length > 3 && disclosure(more, open(more) ? t('showLess') : t('showMore',{count:items.length - 3}),paused)
  ]
  const required = kind === 'selected' && !!(c.notifyAgent || c.inboxEnabled || c.collectionEnabled)
  return framedList(t(title),items.length,rows,required && !paused,action)
}

function accountLine(c: Config, scope: 'repos' | 'inbox', paused = false) {
  const repos = scope === 'repos'
  const id = 'account-' + scope
  const help = repos || c.human === c.account
    ? t('accountHelp')
    : t('userHelp',{account:'@' + c.account,human:'@' + c.human})
  return <Stack gap="xs">
    {line(repos ? t('repositories') : t('githubUser'), <Box direction="row" maxWidth="49%" align="center" gap="xs">
      <Box shrink minWidth={0}><Text muted truncate>{'@' + (repos ? c.account : c.human)}</Text></Box>
      <IconButton icon="info" size="xs" variant="ghost" disabled={paused} tooltip={help}
        label={repos ? t('aboutAccount') : t('aboutUser')}
        onPress={() => toggle(id)} />
    </Box>,{muted:paused})}
    {open(id) && <Text muted size="sm">{help}</Text>}
  </Stack>
}

// Reserve the units first. Only the inputs shrink in a narrow sidebar.
function timeRow(...fields: OrcaNode[]) {
  return <Box direction="row" align="center" width={160} maxWidth="59%" shrink={false} gap="xs">{fields}</Box>
}

function unit(label: string) {
  return <Box shrink={false}><Text muted>{label}</Text></Box>
}

function timeField(label: string, text: string, disabled: boolean, invalid: boolean,
  edit: (value: string) => TimeInput, width?: number) {
  return <Box grow={!width} shrink={!width} minWidth={0} width={width}>
    <Input label={label} labelHidden value={text} disabled={disabled} invalid={invalid}
      onChange={value => choose(edit(value),'typing')} onSubmit={value => choose(edit(value))} />
  </Box>
}

function timeFeedback(error: string | null) {
  if (!error || read(message)) return feedback()
  return <Row gap="xs" align="center">
    <Box grow shrink minWidth={0}><Text size="sm" tone="warning">{error}</Text></Box>
    <Button size="sm" variant="ghost" disabled={read(writing)} onPress={() => choose(null)}>{t('reset')}</Button>
  </Row>
}

function monitoring(info: Snapshot, c: Config): OrcaNode[] {
  const paused = settingsPaused()
  const change = read(draft)
  const scope: Scope = change?.kind === 'scope' ? change : { kind:'scope', all:c.include === null,
    selected:c.include ?? c.selectedRepos ?? [], excluded:c.exclude }
  const interval = change?.kind === 'seconds'
  const invalid = interval && !toChange(change)
  const excluded = scope.selected.filter(r => scope.excluded.includes(r))
  return [
    <Stack gap="sm">
      {line(t('interval'),timeRow(
        timeField(t('interval'),interval ? change.text : String(c.intervalSeconds),paused || locked(interval),invalid,
          text => ({kind:'seconds',text})),unit(t('sec'))
      ),{muted:paused})}
      {interval && timeFeedback(invalid ? t('invalidInterval') : null)}
    </Stack>,
    <Box gap="sm" paddingY="xs">
      {accountLine(c,'repos',paused)}
      <Select label={t('repositories')} labelHidden value={scope.all ? 'all' : 'selected'} disabled={paused || locked(change?.kind === 'scope') || read(writing)}
        options={[{value:'all',label:t('allRepos')},{value:'selected',label:t('selectedRepos')}]}
        onChange={v => choose({...scope,all:v === 'all'})} />
      {!scope.all && repositories(c,'selected',scope.selected,selected => choose({...scope,selected}),paused)}
      {(scope.all || scope.excluded.length > 0 || open('exclusions')) &&
        repositories(c,'excluded',scope.excluded,excluded => {
          if (!excluded.length && !open('exclusions')) toggle('exclusions')
          return choose({...scope,excluded})
        },paused)}
      {!scope.all && excluded.length > 0 && <Text tone="warning" size="sm">{t('exclusions',{repos:list(excluded)})}</Text>}
      {change?.kind === 'scope' && feedback()}
    </Box>,
    !info.manager && <Text muted size="sm">{t('monitoringOff')}</Text>,
    !c.bots && (c.inboxEnabled || c.collectionEnabled) &&
      <Text tone="warning" size="sm">{t('botsError')}</Text>,
    ...info.health.warnings.filter(w => w !== en.warnInbox).map(w => <Text tone="warning">{warningText(env.locale,w)}</Text>)
  ]
}

function provider(id: Provider, name: string, state: State, needed: boolean) {
  const busy = !!read(pending) || locked() || !!read(ruleDraft)
  const confirmRemoval = read(removing) === id
  const attention = (needed && state === 'absent') || state === 'older'
  return <Stack gap="xs">
    <Box direction="row" gap="xs" justify="end" align="center" wrap
      {...highlight(attention)} padding={attention ? 'xs' : 'none'}>
      <Box grow shrink minWidth={90} width={90}>
        <Row gap="xs" align="center" wrap>
          <Text weight="medium" size="sm">{name}</Text>
          <Text muted size="xs">{t('userScope')}</Text>
        </Row>
      </Box>
      <Box direction="row" align="center" gap="xs" shrink={false}>
        <Badge tone={state === 'installed' ? 'success' : state === 'absent' && !needed ? 'neutral' : 'warning'}>{t(labels[state])}</Badge>
        {state === 'absent' && <Button size="xs" variant="outline" disabled={busy}
          tooltip={t('installFor',{name})} onPress={() => run('install',id)}>{t('install')}</Button>}
        {state === 'older' && <Button size="xs" variant="outline" disabled={busy}
          tooltip={t('updateFor',{name})} onPress={() => run('update',id)}>{t('update')}</Button>}
        {(state === 'installed' || state === 'older') && <IconButton size="xs" icon="remove" variant="ghost"
          label={t('removeFrom',{name})} disabled={busy}
          onPress={() => set(removing,confirmRemoval ? null : id)} />}
      </Box>
    </Box>
    {(state === 'absent' || state === 'older' || confirmRemoval) && <Text size="xs" muted>
      {id === 'claude' ? '~/.claude/skills/github-agent-bridge-pr-marker/' : '~/.agents/skills/github-agent-bridge-pr-marker/'}
    </Text>}
    {confirmRemoval && <Stack gap="xs">
      <Text size="sm">{t('removeQuestion',{name})}</Text>
      <Row gap="xs" justify="end" wrap>
        <Button size="xs" variant="ghost" onPress={() => set(removing,null)}>{t('cancel')}</Button>
        <Button size="xs" variant="outline" disabled={busy} onPress={() => run('remove',id)}>{t('removeSkill')}</Button>
      </Row>
    </Stack>}
  </Stack>
}

function skillTools(current: Status | null, needed: boolean) {
  const action = read(pending)
  if (!current) return <Text muted>{t('checkingSkill')}</Text>
  const states = Object.values(current)
  return <Stack gap="xs">
    <Box gap="none">{divided([
      provider('claude','Claude Code',current.claude,needed),
      provider('codex','Codex',current.codex,needed)
    ],'item')}</Box>
    {states.includes('protected') && <Text tone="warning">{t('protectedHelp')}</Text>}
    {states.includes('error') && <Text tone="warning">{t('accessHelp')}</Text>}
    {action && <Text muted>{t(busy[action])}</Text>}
  </Stack>
}

function skillBehavior() {
  return <Stack gap="sm">
    <Stack gap="xs">
      <Text weight="semibold">{t('identifyTitle')}</Text>
      <Text size="sm">{t('identifyBody')}</Text>
      <Text size="sm" muted>{t('outside')}</Text>
    </Stack>
    <Stack gap="xs">
      <Text weight="semibold">{t('routeTitle')}</Text>
      <Text size="sm">{t('routeBody')}</Text>
    </Stack>
    <Stack gap="xs">
      <Text weight="semibold">{t('exampleTitle')}</Text>
      <Text muted size="sm">{t('exampleHelp')}</Text>
      <CodeView code={'🤖 **Codex**\n\n---\n\n' + t('postBody') + '\n\n<!-- github-agent-bridge:agent:v1 -->\n<!-- orca-chat: <UUID> -->'} wrap lineNumbers={false} maxHeight="none" />
    </Stack>
  </Stack>
}

function skillDocument(source?: string) {
  if (!source) return <Text tone="warning">{t('skillError')}</Text>
  return <CodeView code={source} wrap lineNumbers={false} maxHeight="none" label="SKILL.md" />
}

function agentManagement(info: Snapshot) {
  const change = read(draft)
  const current = read(status)
  const states = current ? Object.values(current) : []
  const setup = !hasSkill(current) && states.includes('absent')
  const notify = change?.kind === 'agent' ? change.value : !!info.config?.notifyAgent
  const inboxOn = change?.kind === 'inboxEnabled' ? change.value : !!info.config?.inboxEnabled
  const needed = setup || notify || inboxOn
  return <Box gap="sm" paddingY="xs">
    <Stack gap="xs">
      <Text weight="medium">{t('agentSetup')}</Text>
      <Text muted size="sm">{setup
        ? t('installGuide')
        : t('setupGuide')}</Text>
      {states.includes('older') && <Text size="sm">{t('updateGuide')}</Text>}
    </Stack>
    <Box gap="sm" radius="md" border padding="sm">
      <Stack gap="xs">
        <Text weight="semibold">github-agent-bridge-pr-marker</Text>
        <Text size="sm" muted>{t('skillSummary')}</Text>
      </Stack>
      {skillTools(current,needed)}
      <Separator />
      <Row gap="sm" wrap>
        <Box grow width={144} align="stretch">
          <Button size="xs" variant={open('behavior') ? 'solid' : 'outline'} icon={open('behavior') ? 'collapse' : 'book'}
            onPress={() => toggle('behavior')}>{t('how')}</Button>
        </Box>
        <Box grow width={144} align="stretch">
          <Button size="xs" variant={open('text') ? 'solid' : 'outline'} icon={open('text') ? 'collapse' : 'file-text'}
            onPress={() => toggle('text')}>{t('viewSkill')}</Button>
        </Box>
      </Row>
      {open('behavior') && skillBehavior()}
      {open('text') && open('behavior') && <Separator />}
      {open('text') && skillDocument(info.skill)}
    </Box>
  </Box>
}

function general(info: Snapshot) {
  // Skill management is local and remains available without a monitoring config.
  const rows = info.config ? monitoring(info, info.config) : [
    <Text tone="warning">{info.error === 'config' ? t('configError') :
      t('pathHelp')}</Text>
  ]
  return section(t('general'),info.config ? t('generalHelp') : t('localHelp'),
    [...rows,agentManagement(info)])
}

function comments(c: Config) {
  const change = read(draft)
  const active = change?.kind === 'reaction'
  return feature('agent',t('prComments'),t('commentsHelp'),t('notifyAgent'),c.notifyAgent,paused => [
    <Stack gap="xs">
      <Switch label={t('reaction')} checked={active ? change.value : c.reactOnReceipt}
        disabled={paused || locked()} onChange={value => choose({kind:'reaction',value})} />
      {active && feedback()}
    </Stack>
  ])
}

function botField(c: Config, kind: 'inbox' | 'rule', current: string | null | undefined, active: boolean,
  pick: (bot: string | null) => void, required: boolean, paused: boolean) {
  const label = kind === 'inbox' ? t('prBot') : t('collectionBot')
  const bots = (c.bots ?? []).filter(b => !b.paused)
    .sort((a,b) => a.name.localeCompare(b.name,'en') || a.id.localeCompare(b.id))
  const known = current ? lookup(c,current) : null
  const selected = known && !known.warning ? known.bot?.id : undefined
  // Equal names are adjacent, ordered by ID. Show an ID only when the name is ambiguous.
  const options = bots.map((bot,i) => {
    const same = [bots[i-1],bots[i+1]].filter(other => other?.name === bot.name)
    const prefix = bot.id.slice(4,12)
    const id = same.some(other => other.id.slice(4,12) === prefix) ? bot.id.slice(4) : prefix
    return {value:bot.id, label:'@' + bot.name + (same.length ? ' · ' + id : '')}
  })
  // Keep an unavailable address until the user explicitly chooses None.
  const kept = known?.warning === 'none' ? 'disconnected' : known?.warning
  const control = <Select label={label} labelHidden value={selected || (current ? 'keep' : 'none')}
    disabled={paused || read(writing) || locked(active) || (!current && !bots.length)}
    options={[
      ...(current && !selected ? [{value:'keep',label:t(kept || 'unverified'),disabled:true}] : []),
      {value:'none',label:t('none')},
      ...options
    ]} onChange={value => { if (value !== 'keep') pick(value === 'none' ? null : value) }} />
  return <Box paddingY="xs">
    {line(kind === 'inbox' ? label : t('bot'),picker(control,!paused && required && !selected),{muted:paused})}
  </Box>
}

function waitTime(c: Config, minutes: number, paused: boolean) {
  const change = read(draft)
  const editing = change?.kind === 'duration'
  const total = minutes || c.pausedStaleMinutes || c.staleMinutes || 1440
  const hours = editing ? change.hours : String(Math.floor(total / 60))
  const mins = editing ? change.minutes : String(total % 60)
  const disabled = paused || locked(editing)
  const invalid = editing && !toChange(change)
  const badMinutes = !(integer(mins) < 60)
  const zero = integer(hours) === 0 && integer(mins) === 0
  // The hour and minute fields share one draft, including during a save.
  function update(part: 'hours' | 'minutes', text: string): TimeInput {
    const latest = read(draft)
    const base = latest?.kind === 'duration' ? latest : {kind:'duration' as const,hours,minutes:mins}
    return {...base,[part]:text}
  }
  return <Stack gap="sm">
    {line(t('since'),timeRow(
      timeField(t('hours'),hours,disabled,invalid && !badMinutes,value => update('hours',value)),unit(t('hr')),
      timeField(t('minutes'),mins,disabled,invalid && (badMinutes || zero),value => update('minutes',value),46),unit(t('min'))
    ),{indent:true,muted:paused})}
    {editing && timeFeedback(!invalid ? null : badMinutes ? t('invalidMinutes') :
      zero ? t('tooShort') : t('invalidHours'))}
    {change?.kind === 'stale' && feedback()}
  </Stack>
}

function inbox(info: Snapshot, c: Config) {
  const mine = c.inboxes.find(t => t.human === c.human)
  const change = read(draft)
  const active = change?.kind === 'inbox'
  const minutes = change?.kind === 'stale' ? change.value : c.staleMinutes
  const stale = (value: number) => choose({kind:'stale',value})
  const useDirect = mine && !mine.mode && !lookup(c,mine.bot).warning && mine.bot.startsWith('bot:')
  const staleLabel = t('flagPrs')
  const inboxLabel = t('trackPrs')
  const address = active ? change.bot : mine?.bot
  const pick = (bot: string | null) => {
    if ((!bot && !mine) || (bot === mine?.bot && mine.mode === 'direct')) return
    return choose({kind:'inbox',bot})
  }
  const description = t('inboxHelp')
  return feature('inboxEnabled',t('inboxTitle'),description,inboxLabel,!!c.inboxEnabled,paused => [
    accountLine(c,'inbox',paused),
    <Box gap="sm">
      {botField(c,'inbox',address,active,pick,true,paused)}
      {!active && useDirect && <Button size="sm" variant="ghost" disabled={paused || locked()}
        onPress={() => pick(mine.bot)}>{t('directSync')}</Button>}
      {active && feedback()}
      {!paused && mine && !active && !lookup(c,mine.bot).warning && info.health.warnings.includes(en.warnInbox) &&
        <Text tone="warning">{t('checkBot')}</Text>}
    </Box>,
    <Switch label={staleLabel} checked={minutes > 0}
      disabled={paused || locked()} onChange={v => stale(v ? c.pausedStaleMinutes || 1440 : 0)} />,
    waitTime(c,minutes,paused || minutes === 0)
  ])
}

// An input example has no rule ID, destination or enabled state.
const ruleExample = {
  contains: '[todo]',
  nextAction: 'A new to-do was added. Please review it.'
}

const pageSize = 8

// The inset editor at 320px fits about 15 full-width characters per line.
function promptRows(value: string) {
  const lines = value.split(/\r?\n/).reduce((n,line) => n + Math.max(1,Math.ceil(line.length / 28)),0)
  return Math.min(8, Math.max(4,lines))
}

function ruleName(rule: Rule) {
  return rule.contains || rule.notificationName || events(rule)
}

// Keep the saved word visible even when the user replaces the input. The
// same inset groups every field and its actions with the row that opened it.
function ruleEditor(c: Config, rule: Rule | null, paused: boolean) {
  const change = read(draft)
  const deleting = rule && (read(confirmingDelete) === rule.id || change?.kind === 'deleteRule')
  return <Box paddingY="xs">
    {nested(<Box gap="none" radius="md" border background={paused ? 'none' : 'card'}>
      <Box background="muted" paddingX="sm" minHeight={32} justify="center">
        {!rule || deleting
          ? <Text weight="semibold" size="sm">{rule ? t('confirmDelete') : t('newRule')}</Text>
          : <Row gap="xs" align="center">
              <Box shrink={false}><Text size="sm" muted={paused}>{t('editing')}</Text></Box>
              <Box shrink minWidth={0}><Text weight="semibold" size="sm" muted={paused} truncate>{ruleName(rule)}</Text></Box>
            </Row>}
      </Box>
      <Separator />
      <Box gap="none" paddingX="sm">{deleting ? removalConfirmation(rule) : ruleFields(c,rule,paused)}</Box>
    </Box>)}
  </Box>
}

function removalConfirmation(rule: Rule) {
  const deleting = read(draft)?.kind === 'deleteRule'
  function cancel() {
    set(confirmingDelete,null)
  }
  function remove() {
    if (read(confirmingDelete) !== rule.id || read(writing)) return
    set(confirmingDelete,null)
    return choose({kind:'deleteRule',ruleId:rule.id})
  }
  return <Box gap="sm" paddingY="sm">
    <Text tone="warning">{t('deleteQuestion',{name:ruleName(rule)})}</Text>
    {deleting && read(message) ? feedback() : <Row justify="end" gap="xs" wrap>
      <Button size="sm" variant="ghost" disabled={read(writing)} onPress={cancel}>{t('cancel')}</Button>
      <Button size="sm" variant="outline" tone="danger" disabled={read(writing)} onPress={remove}>{t('deleteRule')}</Button>
    </Row>}
  </Box>
}

function discardRule() {
  if (read(writing)) return
  if (read(message) === 'conflict' || read(message) === 'unknown') return reload()
  resetEditor()
}

function ruleFields(c: Config, rule: Rule | null, paused: boolean) {
  // Show the same literal values that Save will write for an untouched example.
  const exampleWord = t('example',{value:ruleExample.contains})
  const examplePrompt = t('example',{value:ruleExample.nextAction})
  const id = rule?.id ?? null
  const form = read(ruleDraft)
  const row: Edit = form?.ruleId === id ? form :
    {kind:'rule',ruleId:id,enabled:rule?.enabled !== false,bot:rule?.bot ?? null}
  const change = read(draft)
  const active = (change?.kind === 'rule' || change?.kind === 'ruleToggle') && change.ruleId === id
  const disabled = paused || read(writing) || locked(active)
  function edit(fields: Partial<Edit>) {
    if (disabled) return
    const latest = read(ruleDraft)
    set(ruleDraft,{...(latest?.ruleId === id ? latest : row),...fields})
    if (active && (read(message) === 'failed' || read(message) === 'bot')) {
      set(message,null)
      set(draft,null)
      set(submitted,false)
    }
  }
  // An untouched new pair accepts the example only on explicit save. A bot
  // selection alone is fine. Clearing a typed keyword is not consent.
  const untouched = !rule && row.contains === undefined && row.nextAction === undefined
  const problem = issue(untouched ? {...row,...ruleExample} : row,c)
  const legacy = rule && !rule.contains
  const prompt = (row.nextAction === undefined ? rule?.nextAction : row.nextAction) ?? ''
  function save() {
    if (disabled || read(writing) || problem) return
    if (!read(ruleDraft)) return closeRule()
    return choose(untouched ? {...row,...ruleExample} : row)
  }
  return divided([
    botField(c,'rule',row.bot,active,bot => edit({bot}),row.enabled,paused),
    legacy ? setting(t('events'),events(rule)) : <Box gap="xs" paddingY="xs">
      <Text weight="medium" muted={paused}>{t('keyword')}</Text>
      <Box {...highlight(problem === 'word')}>
        <Input label={t('keyword')} labelHidden value={row.contains ?? rule?.contains ?? ''}
          placeholder={untouched ? exampleWord : t('enterKeyword')} disabled={disabled}
          invalid={problem === 'word'} onChange={contains => edit({contains})} />
      </Box>
    </Box>,
    <Box gap="xs" paddingY="xs">
      <Box direction="row" align="center" gap="xs" minHeight={24}>
        <Box grow><Text weight="medium" muted={paused}>{t('prompt')}</Text></Box>
        {!!prompt.trim() &&
          <Button size="xs" variant="ghost" disabled={disabled} onPress={() => edit({nextAction:null})}>{t('reset')}</Button>}
      </Box>
      <Textarea label={t('prompt')} labelHidden rows={promptRows(rule ? rule.nextAction ?? '' : examplePrompt)}
        maxLength={2000} value={prompt} placeholder={untouched ? examplePrompt : ''} disabled={disabled}
        onChange={nextAction => edit({nextAction})} />
    </Box>,
    active && read(message) && feedback(),
    <Row justify="end" align="center" gap="xs" wrap>
      {rule && <Box grow align="start">
        <Button size="xs" variant="ghost" disabled={disabled}
          onPress={() => set(confirmingDelete,rule.id)}>{t('delete')}</Button>
      </Box>}
      <Row gap="xs" align="center" justify="end" wrap>
        <Button size="xs" variant="solid" disabled={disabled || !!problem || !!read(message)} onPress={save}>{t('save')}</Button>
        <Button size="xs" variant="outline" disabled={disabled} onPress={discardRule}>{t('discardChanges')}</Button>
      </Row>
    </Row>
  ])
}

// Orca Table cells are text only. Use the same widths for the header and the
// interactive rows so the on/off control and the pencil stay in their columns.
function columns(control: OrcaNode, bot: OrcaNode, match: OrcaNode, prompt: OrcaNode, action: OrcaNode) {
  return <Row align="center" gap="xs">
    <Box width={40} shrink={false}>{control}</Box>
    <Box width="27%" minWidth={0}>{bot}</Box>
    <Box grow minWidth={66}>{match}</Box>
    <Box width="24%" minWidth={62} shrink={false}>{prompt}</Box>
    <Box width={24} shrink={false} align="center">{action}</Box>
  </Row>
}

function ruleRow(c: Config, rule: Rule, idle: boolean, paused: boolean) {
  const change = read(draft)
  const editing = read(selectedRule) === rule.id
  const toggle = change?.kind === 'ruleToggle' && change.ruleId === rule.id ? change : null
  const form = read(ruleDraft)
  const otherDraft = !!form && form.ruleId !== rule.id
  const address = rule.bot ? lookup(c,rule.bot) : undefined
  const bot = address?.warning ? t(address.warning) : (address?.bot ? '@' + address.bot.name : t('none'))
  const match = ruleName(rule)
  const prompt = (rule.nextAction ?? '').replace(/\s+/g,' ').trim()
  const on = toggle?.enabled ?? (form?.ruleId === rule.id ? form.enabled : rule.enabled !== false)
  const needsBot = on && (!address || !!address.warning)
  const markRow = !paused && !editing && needsBot
  const markSwitch = !paused && !editing && idle
  const identity = match.length > 40 ? match.slice(0,39) + '…' : match

  function edit() {
    if (editing) return discardRule()
    closeRule()
    set(selectedRule,rule.id)
  }
  function flip(enabled: boolean) {
    if (enabled && address?.warning) {
      set(selectedRule,rule.id)
      const current = form?.ruleId === rule.id ? form : {ruleId:rule.id,bot:rule.bot ?? null}
      set(ruleDraft,{...current,kind:'rule',enabled})
      return
    }
    // Only the saved destination can accompany a table toggle.
    return choose({kind:'ruleToggle',ruleId:rule.id,bot:rule.bot ?? null,enabled})
  }
  return <Box gap="none">
    <Box padding="xs" minHeight={40} justify="center" gap="sm" {...highlight(markRow)}>
      {columns(
        // Switch has no labelHidden. Name its toolbar and absorb the native
        // 12px label gap in the existing indent, leaving room for the keyword.
        <Box align="end" paddingY="xs" {...highlight(markSwitch)}>
          <Box width={52}>
            <Toolbar label={t('collect',{name:identity})} gap="none">
              <Switch label=" " checked={on} disabled={paused || locked() || otherDraft} onChange={flip} />
            </Toolbar>
          </Box>
        </Box>,
        <Text size="xs" tone={markRow ? 'warning' : 'neutral'} muted={paused || (!markRow && !address?.bot)} truncate>{bot}</Text>,
        <Text size="xs" muted={paused} weight={editing ? 'semibold' : 'medium'} truncate={match.length > 16}>{match}</Text>,
        editing ? <Text size="xs" weight="medium" muted={paused}>{t('editing')}</Text> : <Text size="xs" muted truncate>{prompt}</Text>,
        <IconButton icon={editing ? 'collapse' : 'edit'} size="xs" variant={editing ? 'outline' : 'ghost'}
          tone={markRow ? 'warning' : 'neutral'}
          tooltip={editing ? t('discardChanges') : markRow ? t('chooseBot') : undefined}
          label={t(editing ? 'closeEditor' : 'edit',{name:identity})}
          disabled={paused || locked() || otherDraft} onPress={edit} />
      )}
      {!editing && toggle && feedback()}
    </Box>
    {editing && ruleEditor(c,rule,paused)}
  </Box>
}

function addRule() {
  closeRule()
  closeSearch()
  set(ruleDraft,{kind:'rule',ruleId:null,enabled:true,bot:null})
}

function collection(c: Config) {
  const form = read(ruleDraft)
  const adding = form?.ruleId === null
  const rules = c.rules
  const pages = Math.max(1,Math.ceil(rules.length / pageSize))
  const page = Math.min(read(rulePage),pages - 1)
  const rows = rules.slice(page * pageSize,(page + 1) * pageSize)
  const empty = !adding && !rules.length
  const browsing = !adding && !read(selectedRule)
  const idle = browsing && !rules.some(r => r.enabled !== false)
  function turn(next: number) {
    closeRule()
    set(rulePage,next)
  }
  const title = (name: string) => <Text size="xs" weight="medium" muted>{name}</Text>
  const add = (paused: boolean) => <Box {...highlight(!paused && empty)}>
    <IconButton icon="add" variant={empty ? 'ghost' : 'outline'} tone={!paused && empty ? 'warning' : 'neutral'}
      size="xs" label={t('addRule')} disabled={paused || locked() || !!form} onPress={() => addRule()} />
  </Box>
  return feature('collectionEnabled',t('collectionTitle'),t('collectionHelp'),t('collectComments'),!!c.collectionEnabled,paused => [
      <Box gap="none">
        {empty && <Box padding="xs" minHeight={40} justify="center">
          <Row align="center" justify="between">
            <Text weight="medium" muted={paused}>{t('addRuleHint')}</Text>
            {add(paused)}
          </Row>
        </Box>}
        {!!rows.length && <Box padding="xs" minHeight={32} justify="center">
          {columns(null,title(t('bot')),title(t('keyword')),title(t('prompt')),add(paused))}
        </Box>}
        {adding && ruleEditor(c,null,paused)}
        {rows.map(rule => <Stack gap="none"><Separator />{ruleRow(c,rule,idle,paused)}</Stack>)}
        {pages > 1 && <Stack gap="none">
          <Separator />
          <Box direction="row" padding="sm" align="center" justify="end" gap="sm" wrap>
            <Text size="xs" muted>{(page+1) + ' / ' + pages}</Text>
            <Button size="xs" variant="outline" disabled={paused || locked() || !!form || page === 0} onPress={() => turn(page-1)}>{t('previous')}</Button>
            <Button size="xs" variant="outline" disabled={paused || locked() || !!form || page >= pages-1} onPress={() => turn(page+1)}>{t('next')}</Button>
          </Box>
        </Stack>}
      </Box>,
      !!c.invalid.length && <Text muted={paused} tone={paused ? 'neutral' : 'warning'}>{t('invalidRules',{rules:list(c.invalid)})}</Text>
  ])
}

export default function Panel() {
  const info = read(data)
  const note = read(message)
  const c = info?.config
  return <Stack gap="lg">
    <Row justify="between" align="center" wrap>
      <Heading>GitHub Bridge</Heading>
      <Row align="center" gap="xs">
        {read(writing) && <Text size="xs" muted>{t('saving')}</Text>}
        <IconButton icon="refresh" label={t('refresh')} tooltip={read(draft) || read(ruleDraft) ? t('refreshDiscard') :
          c?.bots && !c.bots.some(bot => !bot.paused) && (c.inboxEnabled || c.collectionEnabled)
            ? t('refreshBots') : t('refreshSettings')}
          disabled={read(loading) || !!read(pending) || read(writing) || (read(submitted) && !note)}
          onPress={() => Promise.all([reload(), run('status')])} />
      </Row>
    </Row>
    {read(loading) && <Text muted>{t('loading')}</Text>}
    {note && !read(draft) && <Text tone="warning">{t(messages[note])}</Text>}
    {info && general(info)}
    {c && comments(c)}
    {info && c && inbox(info,c)}
    {c && collection(c)}
  </Stack>
}
