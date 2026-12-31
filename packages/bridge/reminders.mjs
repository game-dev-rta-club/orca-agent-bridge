import { digest, markPosted } from './store.mjs'
import { prKey } from './outbox.mjs'
import { inScope, lower } from './config.mjs'
import { byAgent } from '../collector/agent.mjs'

function eligible(pr, config) {
  return pr.state === 'open' && inScope(config, pr.repo) && !!pr.author &&
    byAgent(pr, config) && !!pr.headSha
}

// No message text on disk. A matching GitHub comment can settle an interrupted POST.
function reconcile(state, pr, config) {
  for (const item of Object.values(state.queue)) {
    if (item.kind !== 'reminder' || item.prKey !== prKey(pr)) continue
    if (pr.comments.some(c => c.author && lower(c.author) === config.account &&
        digest(c.body.replaceAll('\r\n','\n')) === item.bodyHash)) {
      markPosted(state, item)
      delete state.queue[item.key]
    }
  }
}

function evaluate({state, config, now, inbox, warnings}, pr) {
  const id = prKey(pr)
  reconcile(state,pr,config)
  if (!eligible(pr,config)) {
    delete state.timers[id]
    return
  }
  const prior = state.timers[id]
  // Carry local receipts into the timer even if the POST has not yet
  // appeared in a read replica, or its comment was subsequently removed.
  for (const todo of prior?.pending ?? []) {
    if (state.posted[id]?.includes(todo.id)) todo.nudged = true
  }
  const result = inbox.reminders(pr, config, prior, now)
  state.timers[id] = result.state
  if (result.reason === 'size') {
    warnings.push({code:'REMINDER_TOO_LARGE',repo:pr.repo,number:pr.number})
    state.timers[id].blocked = 'size'
    return result
  }
  if (!result.body || !result.candidates.length) return
  const ids = result.candidates.map(todo => todo.id).sort()
  // Fail closed for a mixed batch. Never alter a domain-generated message.
  if (ids.some(i => state.posted[id]?.includes(i))) return
  if (Object.values(state.queue).some(x => x.kind === 'reminder' && x.prKey === id)) return
  return { ids, body: result.body, candidates: result.candidates }
}

export async function checkReminders(ctx, prs, write, onFresh) {
  const {state, checkpoint, github, verify, config} = ctx
  const reminders = []
  for (const pr of prs) {
    const plan = evaluate(ctx, pr)
    if (!plan) continue
    const { repo, number } = pr
    if (plan.reason === 'size') {
      reminders.push({repo,number,candidates:plan.candidates,status:'too-large'})
      continue
    }
    if (!write) {
      reminders.push({repo, number, candidates:plan.candidates, status:'due'})
      continue
    }

    const fresh = await github.getPr(repo, number)
    if (prKey(fresh) !== prKey(pr) || !inScope(config,fresh.repo)) throw Error('OUT_OF_SCOPE')
    onFresh(fresh)
    const confirmed = evaluate(ctx, fresh)
    if (confirmed?.reason === 'size') {
      reminders.push({repo,number,candidates:confirmed.candidates,status:'too-large'})
      continue
    }
    if (!confirmed || lower(pr.author) !== lower(fresh.author) || pr.headSha !== fresh.headSha ||
        confirmed.body !== plan.body || digest(confirmed.ids) !== digest(plan.ids)) continue
    const key = digest([state.id, 'reminder', prKey(pr), confirmed.ids])
    const item = { key, kind:'reminder', repo, number, prKey:prKey(pr),
      status:'unknown', ids:confirmed.ids, bodyHash:digest(confirmed.body) }
    await verify()
    state.queue[key] = item
    await checkpoint()
    if (!await ctx.guard()) {
      delete state.queue[key]
      await checkpoint()
      continue
    }
    let posted
    try { posted = await github.postComment(repo, number, confirmed.body) }
    catch (error) {
      if (['GITHUB_NOT_SENT','GITHUB_REJECTED'].includes(error?.code)) {
        delete state.queue[key]
        await checkpoint()
        ctx.warnings.push({code:error.code})
        reminders.push({repo,number,candidates:confirmed.candidates,status:'not-sent'})
        continue
      }
      // All other failures may have happened after dispatch.
    }
    if (posted?.id) {
      markPosted(state, item)
      delete state.queue[key]
      await checkpoint()
    }
    reminders.push({repo, number, candidates:confirmed.candidates, status:posted?.id ? 'posted' : 'unknown'})
  }
  return reminders
}
