import { check, CommentError, createApi, gh, iso, login, prNumber, RateLimited, repoKey, ValidationError } from './api.mjs'
import { discover, permits, scope } from './discovery.mjs'
import { addCi, post, react, readPulls } from './pull.mjs'

/**
 * Create a GitHub.com client. Nothing writes unless explicitly enabled.
 * @param {object} [options]
 * @param {string} [options.account] Expected gh viewer. Required to post.
 * @param {boolean} [options.allowWrite=false]
 * @param {boolean} [options.allowReactions=false]
 * @param {AbortSignal} [options.signal] Stop issuing requests after this scan is canceled.
 * @param {Function} [options.onRateLimit] Pause polling even if an optional write fails.
 * @param {string[]} [options.include] Maximum repository scope.
 * @param {string[]} [options.exclude]
 * @param {()=>boolean|Promise<boolean>} [options.beforeWrite] Must return true after Target.
 * @param {(argv:string[], input:string, override?:{GH_TOKEN:string})=>Promise<string>} [options.run] Trusted gh transport.
 * @param {()=>string} [options.now] UTC ISO clock.
 * @param {number} [options.pageSize=100]
 */
export function createGithub({
  account, allowWrite = false, allowReactions = false, include, exclude, run:transport = gh,
  beforeWrite = () => true, onRateLimit, signal,
  now = () => new Date().toISOString(), pageSize = 100,
} = {}) {
  check(Number.isInteger(pageSize) && pageSize >= 1 && pageSize <= 100, 'Invalid page size')
  let limited
  async function run(...args) {
    // A request already sent may finish. Do not start another page, detail
    // lookup or write after the manager has revoked this pass.
    signal?.throwIfAborted()
    if (limited) throw limited
    try { return await transport(...args) }
    catch (error) {
      if (error instanceof RateLimited) {
        limited = error
        onRateLimit?.(error)
      }
      throw error
    }
  }
  const request = createApi(run, account)
  const base = scope(include, exclude)
  let scanned
  let scannedNumber
  let generation = 0
  let writeTargets = new Map()
  let reactionTargets = new Map()

  function validate(repo, number) {
    const key = repoKey(repo)
    prNumber(number)
    check(permits(base, key) && (!scanned || scanned.has(key)), 'Repository outside GitHub scope')
    check(scannedNumber === undefined || scannedNumber === number, 'PR outside GitHub scope')
    return key
  }

  return {
    async viewer() {
      const data = await request('query Viewer { viewer { login } }')
      return login(data.viewer.login)
    },

    /**
     * since=null establishes an open-PR baseline. A UTC since also collects
     * recently updated PRs in every state. known forces reconciliation within scope.
     * @param {{include?:string[],exclude?:string[],since?:string|null,
     *   known?:{repo:string,number:number}[],assignees?:string[],watchAuthors?:string[],prNumber?:number}} [options]
     */
    async scan(options = {}) {
      const current = ++generation
      limited = undefined
      reactionTargets = new Map()
      writeTargets = new Map()
      const number = options.prNumber
      const limits = scope(options.include, options.exclude)
      for (const key of base.deny) limits.deny.add(key)
      if (base.allow) {
        if (!limits.allow) limits.allow = base.allow
        for (const key of limits.allow) check(base.allow.has(key), 'Cannot widen GitHub scope')
      }
      const through = iso(now())
      if (options.since != null) check(iso(options.since) <= through, 'GitHub scan clock moved backwards')
      const { candidates, filter, repos } = await discover(request, pageSize, limits, options)
      const targets = [...candidates.values()]
      const rows = await readPulls(request, targets, pageSize, repos)
      const results = rows.filter(({ pr }, i) => targets[i].required || !filter
        || filter.authors.has(pr.author.toLowerCase())
        || pr.assignees.some(name => filter.assignees.has(name.toLowerCase())))
      await addCi(request, results)
      const prs = results.map(row => row.pr)
      check(current === generation, 'Superseded GitHub scan')
      scanned = repos
      scannedNumber = number
      if (allowReactions === true) {
        for (const { pr, pullId } of results) reactionTargets.set(`${repoKey(pr.repo)}#${pr.number}`, pullId)
      }
      writeTargets = new Map(results.filter(({ pr }) => pr.state === 'open')
        .map(({ pr, pullId }) => [`${repoKey(pr.repo)}#${pr.number}`, pullId]))
      return { prs, through, complete: true }
    },

    async getPr(repo, number) {
      const [row] = await readPulls(request, [{ repo: validate(repo, number), number }], pageSize, scanned)
      await addCi(request, [row])
      return row.pr
    },

    async reactOnReceipt(events, beforeReaction) {
      check(allowReactions === true && account !== undefined && typeof beforeReaction === 'function')
      const current = generation
      const targets = events.map(event => {
        const key = validate(event.repo,event.number)
        const pullId = reactionTargets.get(`${key}#${event.number}`)
        check(pullId && event.type === 'comment' && ['comment','reply'].includes(event.kind))
        return { event, key, pullId, access:scanned.get(key) }
      })
      return react(targets, { run, account, beforeReaction, authorized: () => current === generation })
    },

    async postComment(repo, number, body) {
      try {
        const key = validate(repo, number)
        check(allowWrite === true && account !== undefined, 'GitHub writes disabled or account missing')
        check(typeof beforeWrite === 'function', 'Invalid GitHub write guard')
        const current = generation
        const expectedId = writeTargets.get(`${key}#${number}`)
        check(expectedId, 'PR not open in last successful GitHub scan')
        return await post(key, number, body, {
          run, account, expectedId, access: scanned.get(key), beforeWrite,
          authorized: () => current === generation,
        })
      } catch (error) {
        if (error instanceof CommentError) throw error
        const reason = error instanceof ValidationError ? error.message : 'GitHub comment preflight failed'
        throw new CommentError('GITHUB_NOT_SENT', reason)
      }
    },
  }
}
