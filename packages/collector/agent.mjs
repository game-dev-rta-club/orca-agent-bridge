import { inScope } from '../bridge/scope.mjs'

// The marker locates a candidate chat. Orca independently verifies that route.
export const agentMarker = '<!-- github-agent-bridge:agent:v1 -->'

// The second line is written on PRs only. A role-only post is still valid
// (comments, older PRs and clients without a structured Orca session).
const route = /^<!-- orca-chat: ([a-fA-F0-9]{8}-(?:[a-fA-F0-9]{4}-){3}[a-fA-F0-9]{12}) -->$/
function footer(body) {
  if (typeof body !== 'string') return null
  const text = body.replaceAll('\r\n', '\n').trimEnd()
  const index = text.indexOf(agentMarker)
  if (index <= 0 || text[index - 1] !== '\n' || !text.slice(0, index).trim()) return null
  const rest = text.slice(index + agentMarker.length)
  if (!rest) return { chat: null }
  const chat = rest.startsWith('\n') && route.exec(rest.slice(1))?.[1].toLowerCase()
  if (!chat || chat === '00000000-0000-0000-0000-000000000000' ||
      /<!--\s*orca-chat\b/i.test(text.slice(0, index))) return null
  return { chat }
}

export function marked(body) {
  return footer(body) !== null
}

// Use only the PR description. Never infer a destination from a commit,
// reviewer, comment, or a cached destination from an earlier assignment.
export function representative(pr) {
  return footer(pr?.body)?.chat ?? null
}

export function usesMarkers(config, repo) {
  return !!config.agentMarkers && inScope(config, repo)
}

// A machine account always keeps its legacy role. A shared login can write
// both sides of a conversation, including on a PR opened by someone else.
export function byAgent(post, config) {
  const login = post.author?.toLowerCase()
  if (!login) return false
  if (config.agents?.some(a => a.toLowerCase() === login)) return true
  return !post.isBot && usesMarkers(config, post.repo) &&
    config.agentMarkers.authors.includes(login) && marked(post.body)
}
