import { check, iso, login, matchRepository, page, pages, prNumber, repoKey } from './api.mjs'
import { inScope } from '../bridge/scope.mjs'

const affiliations = '[OWNER, COLLABORATOR, ORGANIZATION_MEMBER]'

function list(input, validate) {
  check(Array.isArray(input), 'Expected a list')
  return new Set(Array.from(input, validate))
}

export function scope(include, exclude) {
  const allow = include === undefined ? null : list(include, repoKey)
  const deny = list(exclude === undefined ? [] : exclude, repoKey)
  return { allow, deny }
}

export function permits({ allow, deny }, repo) {
  return inScope({ include: allow ?? undefined, exclude: deny }, repo)
}

// Alias only trusted indices. All owner/repo strings travel as variables.
async function* selected(request, names, fields, prior) {
  for (let i = 0; i < names.length; i += 25) {
    const batch = names.slice(i, i + 25)
    const vars = {}
    const declarations = []
    const aliases = batch.map((repo, j) => {
      const [owner, name] = repo.split('/')
      vars[`o${j}`] = owner
      vars[`n${j}`] = name
      declarations.push(`$o${j}:String!, $n${j}:String!`)
      return `r${j}:repository(owner:$o${j}, name:$n${j}) { ...Summary }`
    })
    const data = await request(`query Selected(${declarations.join(',')}) {
      viewer { login }
      ${aliases.join('\n')}
    }
    fragment Summary on Repository { id nameWithOwner viewerPermission ${fields} }`, vars)
    for (const [j, repo] of batch.entries()) yield matchRepository(data[`r${j}`], repo, prior?.get(repo))
  }
}

async function* repositories(request, size, { allow, deny }, fields) {
  if (allow) {
    yield* selected(request, [...allow].filter(key => !deny.has(key)), fields)
    return
  }
  // Without exclusions, gather the first pages inside the repository listing.
  // Otherwise read names only, then fetch summaries for allowed repositories.
  const query = `query Repositories($size:Int!, $after:String) {
    viewer {
      login
      repositories(first:$size, after:$after, affiliations:${affiliations},
        ownerAffiliations:${affiliations}, orderBy:{field:NAME,direction:ASC}) {
        ${page}
        nodes { id nameWithOwner viewerPermission ${deny.size ? '' : fields} }
      }
    }
  }`
  const fetch = async after => (await request(query, { size: Math.min(50, size), after })).viewer.repositories
  const prior = new Map()
  for await (const repository of pages(await fetch(null), fetch)) {
    const key = repoKey(repository.nameWithOwner)
    if (deny.has(key)) continue
    matchRepository(repository, key)
    if (deny.size) {
      check(!prior.has(key), 'GitHub repository inventory changed')
      prior.set(key, repository)
    } else yield repository
  }
  if (deny.size) yield* selected(request, [...prior.keys()], fields, prior)
}

// Same authenticated inventory as an all-repositories scan. No PRs are read.
export async function inventory(request, query, signal) {
  const items = []
  const terms = query.toLowerCase().trim().split(/\s+/)
  for await (const row of repositories(request, 50, scope(), '')) {
    signal.throwIfAborted()
    const key = repoKey(row.nameWithOwner)
    if (terms.every(term => key.includes(term))) items.push(key)
    if (items.length > 30) break
  }
  return items
}

function openFilter(assignees = [], authors = []) {
  const key = name => login(name).toLowerCase()
  return {
    assignees: list(assignees, key),
    authors: list(authors, key),
  }
}

function summary(open, filter, size, after = false) {
  // Retain the candidate on assignee overflow. Its complete list is read below.
  const users = open && filter?.assignees.size ? 'assignees(first:10) { pageInfo { hasNextPage } nodes { login } }' : ''
  const author = open && filter?.authors.size ? 'author { login }' : ''
  return `${open ? 'current' : 'changed'}:pullRequests(
    first:${size}, ${after ? 'after:$after,' : ''} ${open ? 'states:[OPEN],' : ''}
    orderBy:{field:UPDATED_AT,direction:DESC}
  ) { ${page} nodes { number updatedAt ${users} ${author} } }`
}

function watched(node, filter) {
  if (!filter) return true
  if (filter.authors.size && node.author !== null
    && filter.authors.has(login(node.author?.login).toLowerCase())) return true
  if (!filter.assignees.size) return false
  const users = node.assignees
  check(typeof users?.pageInfo?.hasNextPage === 'boolean' && Array.isArray(users.nodes))
  return users.pageInfo.hasNextPage
    || users.nodes.some(user => filter.assignees.has(login(user?.login).toLowerCase()))
}

/** Discover from the authenticated inventory, independent of search indexing and its result cap. */
export async function discover(request, size, limits, { since, known = [], assignees, watchAuthors, prNumber: number }) {
  const filter = assignees === undefined && watchAuthors === undefined ? null : openFilter(assignees, watchAuthors)
  const lower = since == null ? null : Date.parse(iso(since)) - 5 * 60_000
  const candidates = new Map()
  const repos = new Map()
  function add(repo, number, required) {
    const key = `${repo}#${prNumber(number)}`
    if (required || !candidates.has(key)) candidates.set(key, { repo, number, required })
  }
  check(Array.isArray(known), 'Expected a list of known PRs')
  for (const item of known) {
    const repo = repoKey(item?.repo)
    prNumber(item.number)
    if (number === undefined && permits(limits, repo)) add(repo, item.number, true)
  }

  // A PR number is repository-local. Never widen an ambiguous request to
  // inventory or history discovery. The Pull read verifies access itself.
  if (number !== undefined) {
    prNumber(number)
    check(limits.allow, 'PR number requires one explicit repository')
    const names = [...limits.allow].filter(repo => permits(limits, repo))
    check(names.length <= 1, 'PR number requires one explicit repository')
    for (const repo of names) {
      repos.set(repo, null)
      add(repo, number, true)
    }
    return { candidates, filter, repos }
  }

  const walks = []
  if (!filter || filter.assignees.size || filter.authors.size) walks.push(true)
  if (lower !== null) walks.push(false)
  const fields = walks.map(open => summary(open, filter, Math.min(10, size))).join('\n')
  for await (const repository of repositories(request, size, limits, fields)) {
    const repo = repoKey(repository.nameWithOwner)
    check(!repos.has(repo) && permits(limits, repo), 'GitHub repository inventory changed')
    repos.set(repo, { id: repository.id, viewerPermission: repository.viewerPermission })
    const [owner, name] = repo.split('/')
    for (const open of walks) {
      const field = open ? 'current' : 'changed'
      async function next(after) {
        const result = await request(`query MorePulls($owner:String!, $name:String!, $after:String!) {
          viewer { login }
          repository(owner:$owner, name:$name) {
            id nameWithOwner viewerPermission ${summary(open, filter, size, true)}
          }
        }`, { owner, name, after })
        return matchRepository(result.repository, repo, repository)[field]
      }
      let previous = Infinity
      for await (const node of pages(repository[field], next, n => prNumber(n.number))) {
        const updated = Date.parse(iso(node.updatedAt))
        check(updated <= previous, 'GitHub discovery order changed')
        previous = updated
        if (!open && updated < lower) break
        if (!open || watched(node, filter)) add(repo, node.number, !open)
      }
    }
  }
  for (const { repo } of candidates.values()) {
    check(repos.has(repo), 'Tracked repository missing from GitHub scope')
  }
  return { candidates, filter, repos }
}
