import { setTimeout as delay } from 'node:timers/promises'
import {
  AccountMismatch, check, CommentError, id, iso, login, matchRepository, page, pages,
  createApi, pinCredential, RateLimited, repoKey, string, writeSession,
} from './api.mjs'

const actor = 'author { __typename login }'
const comment = `id url body createdAt updatedAt ${actor}`
const replies = `comments(first:$size, after:$replyAfter) {
  ${page}
  nodes { ${comment} state publishedAt pullRequestReview { submittedAt } }
}`
const fields = {
  assignees: 'id login',
  comments: comment,
  reviews: `${comment} state submittedAt`,
  reviewThreads: `id isResolved subjectType ${replies}`,
}
function connection(name) {
  const size = name === 'reviewThreads' ? '$threads' : '$size'
  return `${name}(first:${size}, after:$after) { ${page} nodes { ${fields[name]} } }`
}

const identity = 'id number url state updatedAt headRefOid'
const source = 'repository { id nameWithOwner viewerPermission }'
const nested = '$threads:Int!, $replyAfter:String'
const detail = `fragment Detail on PullRequest {
  ${identity} title body ${actor} mergedAt mergedBy { login }
  headRepository { nameWithOwner } headRefName
  commits(last:1) { nodes { commit { id oid } } }
  ${Object.keys(fields).map(connection).join('\n')}
}`
const threadQuery = `query Replies($id:ID!, $size:Int!, $replyAfter:String) {
  viewer { login }
  node(id:$id) {
    ... on PullRequestReviewThread {
      id isResolved pullRequest { ${identity} ${source} }
      ${replies}
    }
  }
}`

function sha(value) {
  check(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(string(value)))
  return value
}

function headRepository(value) {
  if (value == null) return null
  repoKey(value.nameWithOwner)
  return value.nameWithOwner
}

function headRefName(value) {
  if (value == null) return null
  // Branch names are opaque data. Never execute or interpolate them into commands.
  check(string(value).length && !/[\x00-\x20\x7f]/.test(value), 'Invalid head ref name')
  return value
}

function author(value) {
  return value === null ? 'ghost' : login(value?.login)
}

function pullUrl(value, repo, number) {
  check(string(value).toLowerCase() === `https://github.com/${repo.toLowerCase()}/pull/${number}`)
  return value
}

function commentUrl(value, url) {
  check(string(value).startsWith(url) && /^(?:\/files)?#[A-Za-z0-9_-]+$/.test(value.slice(url.length)))
  return value
}

function readComment(node, kind, url) {
  // Draft reviews and their inline comments can predate submission by days.
  const created = iso(node.createdAt)
  let createdAt = created
  if (kind === 'review') {
    check(['APPROVED', 'CHANGES_REQUESTED', 'COMMENTED', 'DISMISSED', 'PENDING'].includes(node.state))
    if (node.state === 'PENDING' || !string(node.body).trim()) return null
    createdAt = iso(node.submittedAt)
  } else if (kind === 'reply') {
    if (node.state === 'PENDING') return null
    check(node.state === 'SUBMITTED')
    const publication = [node.publishedAt, node.pullRequestReview?.submittedAt]
      .filter(date => date != null).map(iso)
    check(publication.length, 'Missing review comment publication time')
    for (const date of publication) if (date > createdAt) createdAt = date
  }
  const name = author(node.author)
  return {
    kind, id: id(node.id), url: commentUrl(node.url, url), body: string(node.body),
    author: name, isBot: node.author?.__typename === 'Bot' || /\[bot\]$/i.test(name),
    createdAt, updatedAt: iso(node.updatedAt),
  }
}

function stable(pr, extra) {
  check(identity.split(' ').every(field => pr[field] === extra?.[field]),
    'PR changed during pagination')
}

function byTime(a, b) {
  return a.createdAt.localeCompare(b.createdAt)
}

// Batch the common single-page case while keeping worst-case fanout bounded.
// Variables, including names and numbers, are never interpolated into GraphQL.
export async function readPulls(request, targets, size, repos) {
  const rows = []
  const threads = Math.min(20, size)
  for (let i = 0; i < targets.length; i += 8) {
    const batch = targets.slice(i, i + 8)
    const vars = { size, threads }
    const declarations = ['$size:Int!', '$after:String', nested]
    const aliases = batch.map(({ repo, number }, j) => {
      check(!repos || repos.has(repo), 'Repository outside GitHub scope')
      const [owner, name] = repo.split('/')
      vars[`owner${j}`] = owner
      vars[`name${j}`] = name
      vars[`number${j}`] = number
      declarations.push(`$owner${j}:String!, $name${j}:String!, $number${j}:Int!`)
      return `r${j}:repository(owner:$owner${j}, name:$name${j}) {
        id nameWithOwner viewerPermission
        pullRequest(number:$number${j}) { ...Detail }
      }`
    })
    const data = await request(`query Pull(${declarations.join(',')}) {
      viewer { login }
      ${aliases.join('\n')}
    }
    ${detail}`, vars)
    for (const [j, target] of batch.entries()) {
      const repository = matchRepository(data[`r${j}`], target.repo, repos?.get(target.repo))
      if (repos?.get(target.repo) === null) {
        repos.set(target.repo, { id: repository.id, viewerPermission: repository.viewerPermission })
      }
      rows.push(await complete(request, repository, target, size, threads))
    }
  }
  return rows
}

async function complete(request, repository, { repo, number }, size, threads) {
  const pr = repository.pullRequest
  check(pr?.number === number && ['OPEN', 'CLOSED', 'MERGED'].includes(pr.state))
  const url = pullUrl(pr.url, repo, number)
  const headSha = sha(pr.headRefOid)
  const mergedAt = pr.mergedAt === null ? null : iso(pr.mergedAt)
  check((pr.state === 'MERGED') === (mergedAt !== null))
  const pullId = id(pr.id)

  function walk(field, key) {
    return pages(pr[field], async after => {
      const more = field === 'reviewThreads' ? `, ${nested}` : ''
      const query = `query ContinuePull($id:ID!, $size:Int!, $after:String!${more}) {
        viewer { login }
        node(id:$id) { ... on PullRequest { ${identity} ${source} ${connection(field)} } }
      }`
      const { node } = await request(query, { id: pullId, after, size, ...(more && { threads }) })
      stable(pr, node)
      matchRepository(node.repository, repo, repository)
      return node[field]
    }, key)
  }

  const assignees = []
  for await (const user of walk('assignees')) assignees.push(login(user.login))

  const comments = []
  const reviewThreads = []
  const ids = new Set()
  function add(list, node, kind) {
    const entry = readComment(node, kind, url)
    if (!entry) return
    check(!ids.has(entry.id), 'Conflicting comment identity')
    ids.add(entry.id)
    list.push(entry)
  }
  for await (const node of walk('comments')) add(comments, node, 'comment')
  for await (const node of walk('reviews')) add(comments, node, 'review')
  for await (const thread of walk('reviewThreads')) {
    check(typeof thread.isResolved === 'boolean' && ['LINE', 'FILE'].includes(thread.subjectType))
    const replies = []
    const next = async replyAfter => {
      const { node } = await request(threadQuery, { id: thread.id, size, replyAfter })
      check(node?.id === thread.id && node.isResolved === thread.isResolved)
      stable(pr, node.pullRequest)
      matchRepository(node.pullRequest.repository, repo, repository)
      return node.comments
    }
    for await (const node of pages(thread.comments, next)) add(replies, node, 'reply')
    if (replies.length) reviewThreads.push({
      id: thread.id, resolved: thread.isResolved, subjectType: thread.subjectType,
      comments: replies.sort(byTime),
    })
  }

  // CI needs only the head node. Routing never reads commit messages.
  const commits = pr.commits?.nodes
  check(Array.isArray(commits) && commits.length <= 1, 'Invalid GitHub head')
  const head = commits[0]?.commit
  check(!commits.length || head?.oid === headSha, 'Inconsistent GitHub head')
  const headId = head ? id(head.id) : null
  return {
    headId, pullId,
    pr: {
      repo: repository.nameWithOwner, number, title: string(pr.title), url,
      author: author(pr.author), isBot: pr.author?.__typename === 'Bot', body: string(pr.body),
      assignees, state: pr.state.toLowerCase(),
      updatedAt: iso(pr.updatedAt), mergedAt, mergedBy: pr.mergedBy === null ? null : author(pr.mergedBy),
      headRepository: headRepository(pr.headRepository), headRefName: headRefName(pr.headRefName),
      headSha, comments: comments.sort(byTime), threads: reviewThreads,
      ciState: null,
    },
  }
}

/** Optional. Rollups can require additional access to statuses and checks. */
export async function addCi(request, results) {
  const ids = [...new Set(results.map(row => row.headId).filter(Boolean))]
  const states = new Map()
  for (let i = 0; i < ids.length; i += 50) {
    const batch = ids.slice(i, i + 50)
    try {
      const { nodes } = await request(`query Checks($ids:[ID!]!) {
        viewer { login }
        nodes(ids:$ids) { ... on Commit { id statusCheckRollup { state } } }
      }`, { ids: batch })
      for (const node of nodes) {
        const state = node?.statusCheckRollup?.state
        if (batch.includes(node?.id) && ['SUCCESS', 'FAILURE', 'ERROR', 'PENDING', 'EXPECTED'].includes(state)) {
          states.set(node.id, state)
        }
      }
    } catch (error) {
      if (error instanceof AccountMismatch || error instanceof RateLimited) throw error
      break
    }
  }
  for (const row of results) row.pr.ciState = states.get(row.headId) ?? null
}

export async function post(repo, number, body, { run, account, expectedId, access, beforeWrite, authorized }) {
  check(string(body).trim() && body.length <= 65536 && !body.includes('\0'), 'Invalid comment body')
  const [owner, name] = repo.split('/')
  const { request, verify } = await writeSession(run, account)
  const { repository } = await request(`query Target($owner:String!, $name:String!, $number:Int!) {
    viewer { login }
    repository(owner:$owner, name:$name) {
      id nameWithOwner viewerPermission
      pullRequest(number:$number) { id number url state }
    }
  }`, { owner, name, number })
  const target = matchRepository(repository, repo, access).pullRequest
  check(target?.number === number && target.state === 'OPEN' && target.id === expectedId, 'Comment requires an open PR')
  const url = pullUrl(target.url, repo, number)
  check(authorized(), 'GitHub scan changed during comment preflight')
  const subjectId = id(target.id)
  let allowed = false
  try {
    allowed = await beforeWrite() === true
  } catch { /* fail closed without exposing callback errors */ }
  check(allowed, 'GitHub write guard denied the comment')
  await verify()
  check(authorized(), 'GitHub scan changed during comment preflight')
  try {
    const data = await request(`mutation Post($subjectId:ID!, $body:String!) {
      addComment(input:{ subjectId:$subjectId, body:$body }) { commentEdge { node { id url } } }
    }`, { subjectId, body })
    const node = data.addComment?.commentEdge?.node
    return { id: id(node?.id), url: commentUrl(node.url, url) }
  } catch (error) {
    if (error instanceof CommentError) throw error
    throw new CommentError('GITHUB_UNKNOWN', 'Comment outcome unknown. Reconcile before retrying.')
  }
}

// Only accepted notifications need these fields. Keep the hot polling query
// unchanged and bind the REST destination to the re-read GraphQL node.
const reactionFields = `id fullDatabaseId url body ${actor}
  viewerCanReact reactionGroups { content viewerHasReacted }`
const reactionQuery = `query Receipts($ids:[ID!]!) {
  viewer { login }
  nodes(ids:$ids) {
    __typename
    ... on IssueComment { ${reactionFields} issuePr:pullRequest { id number ${source} } }
    ... on PullRequestReviewComment {
      ${reactionFields} isCopilotCodeReview reviewPr:pullRequest { id number ${source} }
    }
  }
}`

export async function react(targets, { run, account, beforeReaction, authorized }) {
  const bound = await pinCredential(run)
  const request = createApi(bound.run,account)
  let wrote = false
  for (let i = 0; i < targets.length; i += 20) {
    const batch = targets.slice(i,i+20)
    const {nodes} = await request(reactionQuery,{ids:batch.map(({event}) => id(event.id))})
    check(Array.isArray(nodes) && nodes.length === batch.length)
    for (const [j,{event,key,pullId,access}] of batch.entries()) {
      const node = nodes[j]
      const inline = event.kind === 'reply'
      check(node?.__typename === (inline ? 'PullRequestReviewComment' : 'IssueComment'))
      const pr = inline ? node.reviewPr : node.issuePr
      check(pr?.id === pullId && pr.number === event.number)
      matchRepository(pr.repository,key,access)
      check(node.id === event.id && node.url === event.url && node.body === event.body &&
        node.author?.login === event.author && Array.isArray(node.reactionGroups))
      if (node.author.__typename !== 'User' || node.isCopilotCodeReview ||
          node.reactionGroups.some(group => group.content === 'EYES' && group.viewerHasReacted)) continue
      const value = node.fullDatabaseId
      check(node.viewerCanReact === true && (typeof value === 'string' || Number.isSafeInteger(value)) &&
        /^[1-9]\d{0,18}$/.test(value))
      if (wrote) await delay(1000)
      check(await beforeReaction() === true)
      await bound.verify()
      check(authorized())
      const endpoint = `repos/${key}/${inline ? 'pulls' : 'issues'}/comments/${value}/reactions`
      const output = await bound.run(['api',endpoint,'--hostname','github.com','--method','POST',
        '--header','Accept: application/vnd.github+json','--input','-'], '{"content":"eyes"}')
      let result
      try { result = JSON.parse(output) } catch { /* never expose response data */ }
      check(result?.content === 'eyes' && login(result.user?.login).toLowerCase() === account.toLowerCase())
      wrote = true
    }
  }
}
