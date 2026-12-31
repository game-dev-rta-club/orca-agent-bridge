import { isAbsolute } from 'node:path'
import { representative } from '../collector/agent.mjs'

const uuid = /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/i
const rawId = id => typeof id === 'string' ? id.replace(/^orca_session_id:/i, '').toLowerCase() : ''
const oid = /^(?:[a-f0-9]{40}|[a-f0-9]{64})$/

function repository(remote) {
  const match = /^(?:https:\/\/github\.com\/|ssh:\/\/git@github\.com\/|git@github\.com:)([\w.-]+\/[\w.-]+?)(?:\.git)?\/?$/i.exec(remote)
  return match?.[1].toLowerCase()
}

async function unlinkedChat(at, selector, worktree, id, pr, agents) {
  if (!Array.isArray(agents) || !agents.some(login => login.toLowerCase() === pr.author?.toLowerCase()) ||
      !pr.headRefName || typeof pr.headRefName !== 'string' ||
      worktree.git.branch !== 'refs/heads/' + pr.headRefName) return false
  const list = await at('agent', 'list', '--worktree', selector)
  if (list.truncated !== false || !Array.isArray(list.agents)) return false
  const chats = list.agents.filter(a => a.kind === 'chat')
  return chats.length === 1 && chats[0].hostId === 'local' &&
    chats[0].worktreeId === worktree.id && rawId(chats[0].orcaSessionId) === id
}

// Repos first registered with "repo add" can omit executionHostId. Require
// the matching local setup on the very same Orca host on every lookup.
async function localRepo(at, repo, worktree, name) {
  if (repo.id !== worktree.repoId || repo.kind !== 'git' ||
      repository(repo.gitRemoteIdentity?.remoteUrl) !== name) return false
  if (Object.hasOwn(repo, 'executionHostId')) return repo.executionHostId === 'local'

  const { projectId, projectHostSetupId } = worktree
  if (typeof projectId !== 'string' || projectId.toLowerCase() !== 'github:' + name ||
      typeof projectHostSetupId !== 'string' || !projectHostSetupId ||
      typeof repo.path !== 'string' || !isAbsolute(repo.path)) return false
  const { setups, truncated } = await at('project', 'setups', '--project', projectId, '--host', 'local')
  if (!Array.isArray(setups) || (truncated !== undefined && truncated !== false)) return false
  const matches = setups.filter(s => s.id === projectHostSetupId || s.repoId === repo.id || s.path === repo.path)
  if (matches.length !== 1) return false
  const [setup] = matches
  return setup.hostId === 'local' && setup.kind === 'git' && setup.setupState === 'ready' &&
    setup.projectId === projectId && setup.id === projectHostSetupId &&
    setup.repoId === repo.id && setup.path === repo.path
}

/** A public PR marker locates a candidate. Only Orca's own records authorize the route. */
async function evidence(cli, environment, id, pr, agents) {
  const at = (...args) => cli([...args, '--environment', environment])
  const chat = await at('agent', 'show', 'orca_session_id:' + id)
  if (chat.kind !== 'chat' || rawId(chat.orcaSessionId) !== id || chat.places?.length !== 1) return false
  const [place] = chat.places
  if (place.kind !== 'chat' || rawId(place.orcaSessionId) !== id ||
      place.hostId !== 'local' || !place.worktreeId) return false
  const selector = 'id:' + place.worktreeId
  const { worktree } = await at('worktree', 'show', '--worktree', selector)
  if (worktree.id !== place.worktreeId || worktree.hostId !== 'local' ||
      worktree.isArchived || !worktree.repoId || worktree.git?.isBare ||
      (worktree.linkedPR !== null && worktree.linkedPR !== pr.number)) return false
  const links = worktree.linkedItems
  if (!Array.isArray(links) || links.some(link => link.type === 'pr' &&
      (link.provider !== 'github' || link.number !== pr.number ||
       (link.url && link.url.toLowerCase() !== pr.url.toLowerCase())))) return false
  const { repo } = await at('repo', 'show', '--repo', 'id:' + worktree.repoId)
  if (!await localRepo(at, repo, worktree, pr.repo.toLowerCase())) return false

  const atHead = worktree.git?.head === pr.headSha
  if (worktree.linkedPR === pr.number && atHead) return true
  const found = await at('reference', 'find', pr.url, '--worktree', selector)
  if (found.truncated !== false || !Array.isArray(found.matches)) return false
  if (found.matches.length) {
    const [match] = found.matches
    const linked = match.agents.filter(a => a.linked === true)
    return found.matches.length === 1 && match.workspace?.id === worktree.id &&
      linked.length === 1 && rawId(linked[0].orcaSessionId ?? linked[0].mailbox) === id
  }
  // Without an explicit PR link, require the precise branch, current head
  // and a single local chat on that worktree.
  if (worktree.linkedPR !== null || !atHead || links.some(link => link.type !== 'issue')) return false
  return unlinkedChat(at, selector, worktree, id, pr, agents)
}

export function createRoutes(cli) {
  const cache = new Map()
  let fingerprint
  async function refresh(signal) {
    signal?.throwIfAborted()
    const { environments } = await cli(['environment', 'list'], signal)
    if (!Array.isArray(environments)) throw Error('missing pairings')
    const pairs = environments.filter(e => uuid.test(e.id)).map(e =>
      [e.id, e.pairingRevision, e.pairedDeviceId, e.runtimeId, e.installationId])
    const next = JSON.stringify(pairs)
    if (fingerprint !== next) cache.clear()
    fingerprint = next
    return ['local', ...pairs.map(([id]) => id)]
  }
  async function resolve(sessionId, pr, agents = [], signal) {
    const id = rawId(sessionId)
    if (!uuid.test(id) || id === '00000000-0000-0000-0000-000000000000') return null
    if (representative(pr) !== id || !oid.test(pr.headSha) ||
        pr.headRepository?.toLowerCase() !== pr.repo.toLowerCase()) return null
    const targets = await refresh(signal)
    const read = args => {
      signal?.throwIfAborted()
      return cli(args, signal)
    }
    const prior = cache.get(id)
    if (prior) {
      try {
        if (await evidence(read, prior, id, pr, agents)) return prior
      } catch (error) {
        // An offline destination is held. Only definitive absence permits rediscovery.
        if (error.code !== 'agent_unknown') throw error
      }
      cache.delete(id)
    }
    for (const target of targets) {
      if (target === prior) continue
      try {
        if (await evidence(read, target, id, pr, agents)) {
          cache.set(id, target)
          return target
        }
      } catch (error) {
        if (signal?.aborted || error.code === 'cli_unavailable') throw error
        // Unreachable servers cannot authorize delivery.
      }
    }
    return null
  }
  return { resolve, refresh }
}
