import { createHash } from 'node:crypto';
import { byAgent } from './agent.mjs';
import { inScope as inRepositoryScope } from '../bridge/scope.mjs';

/** Shared GitHub roles and the bridge's issue-comment format. */
export function includesLogin(logins, login) {
  return !!login && logins?.some(value => value.toLowerCase() === login.toLowerCase()) === true;
}

export function inScope(repo, config) {
  return inRepositoryScope(config, repo);
}

export function speaker(comment, config) {
  if (byAgent(comment, config)) return 'agent';
  if (comment.isBot || /\[bot\]$/i.test(comment.author)) return 'bot';
  return 'human';
}

// Only emit links, never user-provided text. Keep IDs opaque (including colons,
// punctuation and Unicode), and keep the HTML comment free of "--".
const heading = 'Some comments still need a reply. Please review and respond at the links below.';
// Recognize the exact heading used before the switch to English. A copied
// marker with a different heading must still fail the full-body check.
const previousHeadingHash = 'a28765dce0131b77c1cc5afbf5a16c314ef68ebb979c597088fb67b54060470e';
const prefix = '<!-- github-agent-bridge:reminder:v1:';
const link = /^- (https:\/\/[a-z0-9._:-]+\/[^\s<>()\x00-\x1f]+)$/i;
const compactLink = /^- \[\d+\]\(#[a-z0-9_-]+\)$/i;
const maxLength = 65536;

// Detect edits to the link list or marker. The GitHub author check below
// supplies the trust boundary, since anyone can recompute a checksum.
function render(pr, ids, lines, title = heading) {
  const payload = JSON.stringify([pr.repo.toLowerCase(), pr.number, ids, lines]);
  const digest = createHash('sha256').update(payload).digest('base64');
  const marker = prefix + Buffer.from(JSON.stringify(ids)).toString('base64') + ':' + digest + ' -->';
  return [title, '', ...lines, '', marker].join('\n');
}

export function reminderBody(pr, todos) {
  const lines = todos.map(todo => '- ' + todo.url);
  if (!lines.every(line => link.test(line))) throw new Error('Invalid reminder URL');
  const ids = todos.map(todo => todo.id);
  const body = render(pr, ids, lines);
  if (body.length <= maxLength) return body;
  // Keep one link per finding. Only shorten fragments on this exact PR;
  // links into the files view and other URLs must retain their paths.
  const short = todos.map(({ url }, index) => {
    const fragment = url.slice(pr.url.length);
    return url.startsWith(pr.url) && /^#[a-z0-9_-]+$/i.test(fragment)
      ? '- [' + (index + 1) + '](' + fragment + ')' : lines[index];
  });
  const compact = render(pr, ids, short);
  return compact.length <= maxLength ? compact : null;
}

/** Return the referenced comment IDs only for a complete, trusted PR comment. */
export function reminderIds(event, config) {
  if (event.type !== 'comment' || event.threadId != null || (event.kind && event.kind !== 'comment')
    || !config.account || !includesLogin([config.account], event.author)
    || typeof event.body !== 'string' || event.body.length > maxLength * 2) return null;

  const body = event.body.replaceAll('\r\n', '\n');
  const lines = body.split('\n');
  const marker = lines.at(-1);
  if (!marker.startsWith(prefix) || !marker.endsWith(' -->')) return null;
  if (lines[0] !== heading && createHash('sha256').update(lines[0]).digest('hex') !== previousHeadingHash) return null;
  const [encoded] = marker.slice(prefix.length).split(':');
  let ids;
  try {
    ids = JSON.parse(Buffer.from(encoded, 'base64').toString());
  } catch {
    return null;
  }
  const links = lines.slice(2, -2);
  if (!Array.isArray(ids) || !ids.length || ids.length !== links.length
    || !ids.every(id => typeof id === 'string' && id.length)
    || new Set(ids).size !== ids.length
    || !links.every(line => link.test(line) || compactLink.test(line))) return null;
  return render(event, ids, links, lines[0]) === body ? ids : null;
}
