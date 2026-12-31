---
name: github-agent-bridge-pr-marker
description: Mark GitHub PRs, comments, reviews and replies posted by an Orca agent. Record the destination chat when creating a PR or explicitly taking it over.
---

Outside Orca, continue the original task without changing any posts or assignments. In Orca, run the check below first. Apply these steps only if it prints exactly one UUID for the current chat.

## New posts the user requested

For Claude Code, use `🤖 **Claude Code**` on the first line. Do not append a signature.

```markdown
🤖 **Codex**

---

Post body

<!-- github-agent-bridge:agent:v1 -->
<!-- orca-chat: <UUID> -->
```

- For a PR, replace `<UUID>` with the current chat ID. Use `gh pr create --body-file`, then verify the footer with `gh pr view`. Anyone who can read the PR source can see this ID.
- For comments, reviews and replies, omit the final `orca-chat` line. Leave commits unchanged.

## Handoff only on explicit request

1. Verify the repository and PR. Stop and report human-authored PRs and invalid or duplicate markers or IDs.
2. Replace only the final chat ID. For older PRs with just the agent marker, append the chat line immediately after it. If the ID matches, do nothing.
3. Fetch the body again just before saving. If it changed, stop and report the conflict. Otherwise use `gh pr edit --body-file` and read the body back.

## Check the current chat ID

```sh
LC_ALL=C awk 'BEGIN {
  id = ENVIRON["ORCA_AGENT_SESSION_ID"]
  sub(/^orca_session_id:/, "", id)
  if (ENVIRON["ORCA_STRUCTURED_SESSION"] == "1" &&
      id ~ /^[[:xdigit:]]{8}(-[[:xdigit:]]{4}){3}-[[:xdigit:]]{12}$/ &&
      id ~ /[1-9a-fA-F]/) print id
}'
```
