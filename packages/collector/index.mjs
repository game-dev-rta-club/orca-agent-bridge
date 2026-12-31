import { includesLogin, inScope, reminderIds, speaker } from './messages.mjs';
import { byAgent } from './agent.mjs';

/**
 * @typedef {{id:string, repo:string, number:number, type:'comment'|'merge',
 *   author:string|null, body:string, createdAt:string, url:string,
 *   kind?:string, threadId?:string, isBot?:boolean, updatedAt?:string}} Event
 * @typedef {{id:string, types?:string[], contains?:string,
 *   repos?:string[], authors?:string[]}} Rule
 */

/**
 * Read one normalized PR snapshot, regardless of state or assignment.
 * @returns {Event[]} Oldest first, with a stable tie-breaker for display.
 */
export function eventsFor(pr) {
  const events = new Map();
  const { repo, number } = pr;
  function add(comment, threadId) {
    const { id, author, body, createdAt, url, kind, isBot } = comment;
    if (!body?.trim() || events.has(id)) return;
    events.set(id, {
      repo, number, id, type: 'comment', author, body, createdAt, url, kind,
      ...(threadId != null && { threadId }),
      ...(comment.updatedAt && { updatedAt: comment.updatedAt }),
      ...(isBot != null && { isBot }),
    });
  }
  // Prefer a thread over a duplicate occurrence in the general conversation.
  for (const thread of pr.threads) {
    for (const comment of thread.comments) add(comment, thread.id);
  }
  for (const comment of pr.comments) add(comment);
  if (pr.state === 'merged' && pr.mergedAt) {
    const id = 'merge:' + repo + '#' + number;
    events.set(id, {
      repo, number, id, type: 'merge', author: pr.mergedBy ?? null,
      body: '', createdAt: pr.mergedAt, url: pr.url,
    });
  }
  return [...events.values()].sort((a, b) =>
    Date.parse(a.createdAt) - Date.parse(b.createdAt) || (a.id < b.id ? -1 : 1));
}

function matches(rule, event) {
  return (!rule.types || rule.types.includes(event.type))
    && (!rule.repos || includesLogin(rule.repos, event.repo))
    && (!rule.authors || includesLogin(rule.authors, event.author))
    && (rule.contains == null || (event.type === 'comment' && event.body.includes(rule.contains)));
}

/**
 * @param {object} pr
 * @param {Rule[]} rules Normalized selectors, already active for this scan.
 * @returns {{event:Event,ruleIds:string[]}[]} One row per matching event.
 */
export function collect(pr, rules) {
  const results = [];
  for (const event of eventsFor(pr)) {
    const ids = new Set();
    for (const rule of rules) {
      if (matches(rule, event)) ids.add(rule.id);
    }
    if (ids.size) results.push({ event, ruleIds: [...ids] });
  }
  return results;
}

/** @returns {'reminder'|'feedback'|'normal'|'merge'} */
export function classify(event, config) {
  if (event.type === 'merge') return 'merge';
  if (reminderIds(event, config)) return 'reminder';
  return event.body.includes('[skill-feedback]') ? 'feedback' : 'normal';
}

// Share one definition of the current turn between inbox and reminder delivery.
export function conversations(pr, config) {
  const resolved = new Set(pr.threads.filter(thread => thread.resolved).map(thread => thread.id));
  const latest = new Map();
  const nudged = new Set();
  let lastHumanReview = -Infinity;
  let hasActivity = false;

  for (const event of eventsFor(pr)) {
    if (event.type !== 'comment') continue;
    const ids = reminderIds(event, config);
    if (ids) {
      for (const id of ids) nudged.add(id);
      continue;
    }
    const role = speaker(event, config);
    if (role === 'bot') continue;
    hasActivity = true;

    const time = Date.parse(event.createdAt);
    if (role === 'human' && (event.threadId != null || event.kind === 'review')) {
      lastHumanReview = time;
    }
    if (resolved.has(event.threadId)) continue;

    // GitHub may report both participants in the same second. Keep both
    // sides visible then, without treating the display order as causality.
    const previous = latest.get(event.threadId);
    const turn = previous?.time === time ? previous : { time };
    turn[role] = event;
    latest.set(event.threadId, turn);
  }

  const human = [];
  const agent = [];
  for (const [threadId, turn] of latest) {
    const todo = ({ id, url, kind, createdAt, updatedAt }) => ({
      id, url, kind, createdAt, ...(threadId != null && { threadId }),
      ...(updatedAt && { updatedAt }),
      ...(turn.agent && turn.human && { ambiguous: true }),
    });
    if (turn.agent && (threadId != null || turn.time >= lastHumanReview)) {
      human.push(todo(turn.agent));
    }
    if (turn.human) {
      agent.push({ ...todo(turn.human), nudged: nudged.has(turn.human.id) });
    }
  }
  return { human, agent, hasActivity };
}

/**
 * Standard agent delivery eligibility. Selection of a trusted destination,
 * opt-in time, receipts and retries belong to the caller.
 * @param {object} pr
 * @param {Event} event
 * @param {object} config
 * @param {object} [assessment] Inbox assessment of this same snapshot.
 */
export function shouldNotify(pr, event, config, assessment) {
  if (config.notifyAgent === false || !inScope(pr.repo, config)
    || event.repo.toLowerCase() !== pr.repo.toLowerCase() || event.number !== pr.number) return false;
  const kind = classify(event, config);
  if (kind === 'reminder') {
    if (pr.state !== 'open' || !byAgent(pr, config)) return false;
    const ids = new Set(reminderIds(event, config));
    return (assessment ?? conversations(pr, config)).agent.some(todo => !todo.ambiguous && ids.has(todo.id));
  }
  if (kind === 'merge') {
    return pr.state === 'merged' && pr.mergedAt === event.createdAt
      && eventsFor(pr).some(input => input.type === 'comment'
        && Date.parse(input.createdAt) <= Date.parse(pr.mergedAt)
        && speaker(input, config) === 'human' && !reminderIds(input, config));
  }
  // A machine reply (including feedback) must not wake its own author.
  // A real person's mention of the feedback tag is still human input.
  return speaker(event, config) === 'human' && !!event.body.trim();
}

export { representative } from './agent.mjs';
