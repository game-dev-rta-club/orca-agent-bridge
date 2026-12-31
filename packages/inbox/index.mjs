import { conversations } from '../collector/index.mjs';
import { byAgent, usesMarkers } from '../collector/agent.mjs';
import { includesLogin, inScope, reminderBody } from '../collector/messages.mjs';

/**
 * @typedef {{id:string, url:string, kind:string, threadId?:string,
 *   createdAt?:string, updatedAt?:string, nudged?:boolean, ambiguous?:boolean, staleMinutes?:number}} Todo
 * @typedef {{visible:boolean, human:Todo[], agent:Todo[]}} Assessment
 * @typedef {{repo:string, number:number, headSha:string, observedAt:string,
 *   pending:{id:string, threadId?:string, version:string, since:string|null, nudged:boolean}[]}} ReminderState
 */

// Only an opted-in shared login can stand in for an empty assignment.
// Dedicated machine accounts keep their existing assignment semantics.
export function inboxAssignees(pr, config) {
  if (pr.state === 'open' && pr.assignees.length === 0 &&
      !includesLogin(config.agents, pr.author) && byAgent(pr, config)) return [pr.author];
  return pr.assignees;
}

/**
 * Evaluate the current person's inbox. Agent work remains discoverable on
 * open PRs even if that person isn't assigned. No inferred merge request.
 * @returns {Assessment}
 */
export function assess(pr, config, now) {
  if (pr.state !== 'open' || !inScope(pr.repo, config)) return { visible: false, human: [], agent: [] };
  const { human, agent, hasActivity } = conversations(pr, config);
  const assigned = includesLogin(inboxAssignees(pr, config), config.human) && !includesLogin(config.agents, config.human);
  if (!assigned) return { visible: false, human: [], agent };

  // A missed marker can strand the turn even when there is no new push.
  // Surface one check per PR without changing any conversation or reminder.
  if (!human.length && agent.length) {
    const minutes = config.staleMinutes ?? (usesMarkers(config, pr.repo) ? 1440 : 0);
    let last = Date.parse(pr.updatedAt);
    for (const todo of agent) {
      last = Math.max(last, Date.parse(todo.createdAt), Date.parse(todo.updatedAt ?? todo.createdAt));
    }
    if (minutes > 0 && Date.parse(now) - last >= minutes * 60_000) {
      human.push({ id: 'pr:' + pr.repo + '#' + pr.number, url: pr.url, kind: 'stale', staleMinutes: minutes });
    }
  } else if (!human.length) {
    human.push({
      id: 'pr:' + pr.repo + '#' + pr.number,
      url: pr.url,
      kind: hasActivity ? 'decision' : 'initial',
    });
  }
  return { visible: human.length > 0, human, agent };
}

/**
 * Observe a fresh snapshot. Pass the returned state back on every scan,
 * including the check immediately before a potential post. A candidate is
 * not a receipt. The bridge owns durable writes and safe retries.
 * @param {object} pr
 * @param {object} config
 * @param {ReminderState|null|undefined} previous
 * @param {string} now ISO UTC observation time
 * @returns {{state:ReminderState|null,candidates:Todo[],body:string|null,reason?:'size'}}
 */
export function reminders(pr, config, previous, now) {
  const time = Date.parse(now);
  if (!Number.isFinite(time) || !Number.isFinite(config.quietMinutes) || config.quietMinutes < 0) {
    throw new RangeError('Invalid reminder clock or quiet period');
  }
  if (pr.state !== 'open' || !inScope(pr.repo, config) || !byAgent(pr, config)
    || !pr.headSha) return { state: null, candidates: [], body: null };

  const repo = pr.repo.toLowerCase();
  const state = { repo, number: pr.number, headSha: pr.headSha, observedAt: now, pending: [] };
  const candidates = [];
  const prior = new Map();
  if (previous?.repo === repo && previous.number === pr.number && previous.headSha
    && Date.parse(previous.observedAt) <= time) {
    for (const item of previous.pending) prior.set(item.id, item);
  }

  for (const todo of conversations(pr, config).agent) {
    // A new question and new head first seen together have no known order.
    // Require a later observation of a changed head for this exact question.
    const version = todo.updatedAt ?? todo.createdAt;
    if (todo.ambiguous || !(Date.parse(version) <= time)) continue;
    const { id, threadId } = todo;
    const before = prior.get(id);
    let since = null;
    let nudged = todo.nudged;
    if (before && before.threadId === threadId) {
      nudged ||= before.nudged;
      if (version === before.version) since = previous.headSha === pr.headSha ? before.since : now;
    }
    state.pending.push({ id, ...(threadId != null && { threadId }), version, since, nudged });
    if (!nudged && since && time - Date.parse(since) >= config.quietMinutes * 60000) {
      candidates.push(todo);
    }
  }
  const body = candidates.length ? reminderBody(pr, candidates) : null;
  return { state, candidates, body, ...(candidates.length && !body && { reason:'size' }) };
}
