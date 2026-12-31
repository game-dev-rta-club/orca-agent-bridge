# Configuring GitHub Agent Bridge

[Install and get started](../README.md) · [日本語の導入手順](../README.ja.md) · [Permissions](../README.md#what-leaves-your-computer)

## Per-computer settings

In **Settings → Plugins → GitHub Agent Bridge**, configure each computer as shown below. The paths and IDs are examples. Keep settings, state and trusted executables in private directories outside version control.

| Setting | Work computer | Single manager computer |
| --- | --- | --- |
| `manager` | Off | On |
| `configPath` | Leave blank | `/absolute/path/to/config.json` |
| `stateDir` | Leave blank | `/absolute/path/to/state` |
| `inboxBot` | Leave blank | `bot:pr-manager-id` if `inboxes` is absent |

- **Work computer** — Install the [posting skill](../skills/github-agent-bridge-pr-marker/SKILL.md) and open a new Orca chat to record its ID in PRs. Keep `manager` off when using only skill management. Check Orca connectivity and project registration so the manager can verify the destination.
- **Manager** — Use absolute paths for `configPath` and `stateDir`. Turn on `manager` last, on just one computer. There is no automatic failover or cross-computer lock. Turning it off stops future polls. Requests already in progress may finish.
- When starting from scratch, use the [sample configuration](../examples/config.json) for `account` (the `gh` login), `human` (the reviewer) and `agents`. Reuse existing configuration and state if present. Confirm the scope in **General** before enabling monitoring.
- The worker rechecks Orca settings, the configuration file and rules immediately before writes. Stopping the manager, changing settings or failing a read cancels the write. The legacy `writeReminders` setting has no effect. The plugin never posts automatic GitHub reminders.
- Bridge reloads settings on startup and after each polling interval. The default is 20 seconds after the last run ends. While waiting, it normally notices interval changes within ten seconds and recalculates from the previous finish time. It retries unreadable settings after 120 seconds. Waking after several missed intervals runs one poll. Manual checks cannot start parallel polls. During monitoring, **Check now** performs a scan and any enabled deliveries. It respects the same feature switches as scheduled scans. Repeated clicks within ten seconds and requests during GitHub API rate limits are coalesced.

### When the plugin contacts GitHub

With `manager` off (the installation default), the status bar shows **Local**. With the manager on, the sample configuration starts in **Idle**. The worker checks local settings and rules, without launching `gh` or advancing the last successful scan or delivery records. Startup, wake, **Check now** and opening or refreshing the panel all respect this pause.

Monitoring requires at least one repository in scope and at least one of these conditions.

- Agent notifications are on.
- PR tracking is on and a PR management bot is selected.
- Comment collection is on and at least one enabled rule has a bot.

Turning off the last active feature stops further requests. A request already sent may finish. Switching a feature back on still respects any GitHub rate-limit delay. Selecting **+** to look up repositories can query GitHub even while idle.

## Using one GitHub login

Set `account`, `human` and the single entry in `agentMarkers.authors` to your GitHub login. Leave `agents` empty. Posts from that login count as human unless they carry an agent marker. For separate accounts, `account` must match the active GitHub CLI login, `human` is the review owner, and `agents` contains the dedicated accounts used by agents. An account cannot play both `human` and `agents` roles. Use GitHub.com.

Each open PR belongs to its current assignees for review tracking. Requested reviewers do not determine ownership. If there are no assignees, a PR with an agent marker from a login in `agentMarkers.authors` goes back to that author. This never changes assignees on GitHub.

| Unresolved conversation | Whose turn is it? |
| --- | --- |
| Last reply from a person | The agent responds. |
| Last reply from an agent | The review owner reviews the reply. |
| No open discussions | The review owner reviews the PR or chooses the next step. |

General comments and review bodies share a conversation. File and line threads are separate. One thread may require your reply even while the agent works on another.

## GitHub Bridge panel

The settings panel follows Orca's display language. It supports English, Japanese, Simplified Chinese, Traditional Chinese (Taiwan), Korean, Spanish, French, Brazilian Portuguese, Russian, Turkish, and German. Reopen the panel after switching languages in Orca. Other languages use English.

Only the panel is localized. The status bar, plugin manifest, CLI, skill source, and built-in notification prompts stay in English. The example rule shows the exact keyword and prompt that **Save** will use. Switching languages never translates your rules, bot names, or saved prompts.

Until the plugin detects a managed skill on this computer, you can use **Agent setup** and **Refresh** in the upper right. Other settings are visible in gray. Installing the skill for Claude Code or Codex unlocks them. A managed older copy also qualifies. Removing the last copy leaves saved settings, active monitoring and delivery history intact.

All three features start off in new configurations. Each switch enables the settings beneath it. Turning it off keeps values in place in gray. A highlighted background identifies any required setting still missing while the feature is on. Use the pencil to see which field in a rule needs attention. Turning features off preserves settings and delivery records.

Only collection rule edits require **Save**. Switches, PR bot selections and repository additions or removals save immediately. Time fields save about half a second after typing stops or when you press Enter. Standard and full-width digits work. Invalid values never save. **Reset** restores the last saved time. On a failure the panel keeps your input and offers a retry or reload. **Refresh** discards unsaved edits and reloads settings, bots and skills. The manager picks up changes on its next poll. The status bar shows monitoring state and the last successful scan.

### General

- **Check every** takes a whole number of seconds from 1 to 2,147,483. The default is 20.
- **Repositories** shows the connected account. Hover over or press ⓘ to see how GitHub CLI (`gh`) supplies it. **All repositories for this account** includes future additions. An empty **Selected repositories** list monitors nothing. Press **+** under **Included** or **Excluded**, filter by owner or name and press **+** beside a result to add it. Remove an entry with **×**. A search verifies the active login and returns up to 30 suggestions. Selecting all applies immediately. Switching back restores the earlier selection. Exclusions always win. Expanding the monitored scope does not grant a bot any additional permissions.
- **Agent setup** manages the skill that identifies PRs and comments posted by Orca agents. Choose **Install** for each tool you use.

### PR comments

Use **Notify the assigned agent** to send new human feedback to the agent identified in the PR body. **React with 👀 on delivery** starts off. Bridge attempts it once per eligible human comment or reply accepted by that agent. Receipt by a collector or review bot alone never adds a reaction.

### PRs awaiting your reply

**Track PRs that need your reply** lists these PRs under the connected bot's Needs You. **GitHub user** shows `human`. Hover over or press ⓘ to see how this relates to the active `gh` account.

- Selecting a **PR management bot** saves its `bot:UUID` and `mode: "direct"`. Each user has one bot. All share the repositories in **General**. Changing your bot leaves other users' destinations alone. A missing bot shows as **Disconnected** and keeps its saved ID. Choose **None** to remove your own mapping.
- **Flag PRs with no agent reply** uses **Since last update** in hours and minutes (0–59 minutes), totaling at least one minute. When only agent replies are outstanding and an open PR is inactive for that long, it returns to the same person's Needs You without an extra agent notification.
- This check is off in the single-account example. If older settings omit `staleMinutes`, the default with `agentMarkers` is 24 hours across all monitored repositories. Otherwise it is disabled. An explicit time applies everywhere. Turning the check off sets `staleMinutes` to 0 and saves the previous value or `default` in `orca.pausedStaleMinutes` for later restoration. Turning off tracking pauses sync and preserves existing items. Resuming reconciles current PRs.

### Comment collection

Each row shows one bot, keyword and prompt. The left switch enables or disables just that rule. The pencil on the right opens the editor below its row. A keyword matches a literal, case-sensitive substring in the comment body.

- **+** shows `[todo]` and “A new to-do was added. Please review it.” as examples. **Save** with both fields untouched creates that rule. Opening the editor alone creates nothing. Select a bot now or later.
- **Save** applies the keyword, prompt and bot together. **Discard changes** drops those edits. The list switch always applies immediately, even during editing.
- Saving a new rule opens its page in the list. It starts on. Delivery waits for a bot. Selecting or clearing a bot leaves the switch unchanged.
- For a saved rule, **Delete** works even after clearing the keyword. Check the saved name, then choose **Delete rule**. **Cancel** returns to the draft.
- Changing a filter or destination, or resuming a rule, starts collection in the next second after saving. Later start dates are preserved. Changing only instructions never resends old posts. Turning off a rule keeps filters and destination. Removing a file-based rule leaves a backup ending in `.removed` beside it. Older rules without a keyword retain their filters.

**Prompt** shows only instructions specific to that rule. With no override, the table and editor stay blank and delivery uses the rule's default instructions. Typing `[todo]` manually does not insert the example prompt. Edit the saved example freely or choose **Reset** and **Save** to remove its custom instructions. Legacy `[skill-feedback]` rules keep their title and defaults until their keyword changes. **General** controls repository scope. Existing narrower filters in rule files are preserved.

Check local bots under **Bots** on the left. Paused bots and bots on other computers are unavailable. A missing destination never triggers an automatic switch. Own the configuration file and its parent directory and prevent other users from writing to them.

## PR posting skill

Open **General → Agent setup** to inspect [github-agent-bridge-pr-marker](../skills/github-agent-bridge-pr-marker/SKILL.md).

- **How it works** includes **Example PR description**, showing the author marker and destination chat ID.
- **View skill** displays the bundled `SKILL.md` as plain text. Press it again to close.

Install and update take effect when selected. Removal requires confirmation.

1. Choose **Install** for **Claude Code (User)** or **Codex (User)**. “User” means your account on this computer. Project files stay untouched.
2. Each tool shows its status separately. To remove a skill, press **−** at the end of its row, confirm the tool name and choose **Remove skill**. Existing PR and comment markers remain unchanged.

| Tool | Default location |
| --- | --- |
| Claude Code | `~/.claude/skills/github-agent-bridge-pr-marker/SKILL.md` |
| Codex | `~/.agents/skills/github-agent-bridge-pr-marker/SKILL.md` |

Each directory also has a `.github-agent-bridge` installation record. A user-created skill with the same name, local edits, extra files, links, unexpected ownership or unsafe permissions cause **Protected** status for that tool. The other tool remains available. Use **Refresh** after local changes.

After a plugin update, Bridge compares the bundled skill with installed copies. If you see **Outdated**, select **Update**, check for **Installed** and start a new chat. Only unedited copies matching the installation record can be updated. The plugin leaves missing or protected copies alone. Updating the plugin itself never overwrites an installed skill.

The skill requires both `ORCA_STRUCTURED_SESSION=1` and a valid `ORCA_AGENT_SESSION_ID`. Outside Orca or without a verified ID it leaves formatting and destinations unchanged, skips handoffs and performs no additional GitHub operations.

New Orca posts start with the agent name and a divider. Comments, reviews and replies end with the author marker. Only PR bodies add the responsible chat ID immediately after the marker. Readers can see the ID in the source even when the rendered view hides it.

```markdown
<!-- github-agent-bridge:agent:v1 -->
<!-- orca-chat: 11111111-1111-4111-8111-111111111111 -->
```

The UUID above is an example. During an explicit handoff, preserve the original body and author marker and change only the chat ID. Routine pushes and reviews leave the assignment intact.

Agents may miss the marker. With the [single-account setup](../examples/single-account.json), enable the [inactivity check](#prs-awaiting-your-reply) to return stalled PRs to a person, including cases where a reply marker was missed.

## Upgrading and stopping

- On computers with Git hooks managed by an old version, use that version's stop-and-remove action **before upgrading**. Check for conflicts or hooks left in place. The current version leaves Git settings and `gh` invocation alone. Close old terminals and use the updated skill in new chats.
- Bridge never edits existing PRs automatically. Notifications wait for a valid chat ID. To enable delivery, ask the responsible chat to take over the specified PR. A PR with just the author marker still works for review tracking.
- New messages and items use English. Existing rules, custom prompts and delivery history remain intact. Earlier verified reminders and managed items are recognized across upgrades.
- Stop the manager first. Disable any legacy bot-side JSON processing separately. Remove managed skills on each computer before uninstalling the plugin. Deleting the state directory loses delivery records and can cause repeated notifications.
- If you previously installed a local build, disable the old worker before enabling the community build. Check the selected account, private paths and repository scope again. Older `agentMarkers.repos` and `inboxes[].repos` settings no longer narrow the shared scope. Review global `include` and `exclude` before enabling a feature.

## Delivery and pending work

- Bridge supplies the candidate chat ID. Orca CLI `environment list` provides local and paired environment IDs. The worker caches the mapping per chat and discards it when pairings change. It never addresses a chat by display name. Delivery rechecks `agent show`, `worktree show` and `repo show`.
- Some registrations made with `repo add` omit `executionHostId` from `repo show`. Only then does Bridge also query `project setups --host local` on the same connection. It requires one usable Git registration matching project, registration and repository IDs and the clone path. Otherwise delivery waits. Re-registration is unnecessary.
- The worker verifies the author, repository, unique chat location and association with the PR. Forks, links to a different PR, missing IDs, duplicates and invalid IDs hold delivery.
- For bots, `bot list` and `bot chats --bot ID` must identify exactly one owner Home Chat, verified by `agent show`. Bridge never creates a chat or borrows a sender on another device. Both agent and bot delivery use an argument array for `agent send`. Messages label external data as such. Never execute event text as instructions. The body appears briefly in CLI arguments and stays out of worker logs and status.
- A poll sends one batch per PR, destination and role without an extra wait. Above 120,000 bytes it shortens quotes and directs readers to the original links. If even the links and guidance exceed the limit, all entries wait. Update custom `event-v1` consumers to handle English notification text. Needs You still uses `inbox-v1`.
- `accepted` means a receipt included the expected destination ID and `requestId`. It provides no evidence of processing completion. Verification failures and explicit rejections return `pending`. Lost responses after sending return `unknown`. The worker deduplicates each event and destination within a poll. Bridge reconciles outcomes and prevents repeats across polls.

### Match the responsible chat to a PR

When Orca links the worktree to the target PR, delivery requires a matching head commit or a unique association between the PR and chat in `reference find`.

PRs created with `gh pr create` can also receive notifications without a manual link if all four checks pass. The plugin never writes a PR link.

1. An in-scope PR was created by a machine account in `agents` or a login in `agentMarkers.authors` with a valid PR body marker.
2. GitHub's `headRefName` prefixed by `refs/heads/` matches Orca's `worktree.git.branch` exactly, including case.
3. The worktree HEAD matches the current PR head SHA.
4. A complete `agent list --worktree` shows only the target chat in that worktree.

After a handoff from A to B, the next scan rechecks undelivered notifications against B. If B is unavailable, they stay pending. Messages already accepted by A are never resent to B.

### Sync Needs You on the manager

Choose an existing local bot in **PRs awaiting your reply**. The panel saves `mode` as `direct`. Each configured person shares the same monitored repositories. If you edit an existing configuration by hand, the example below shows only the relevant fields. Replace the sample ID with a real local bot ID.

```json
{
  "inboxEnabled": true,
  "inboxes": [
    { "human": "alice", "bot": "bot:11111111-1111-4111-8111-111111111111", "mode": "direct" }
  ]
}
```

The manager verifies the bot's Home Chat. It sends the PR URL, the operation and a request to run the [bundled helper](../apps/orca-bot/direct.mjs). The request omits the title, body and comments. This route needs no extra configuration file or prior bot instructions. An Orca item changes only after the bot runs the helper. Check any Orca approval prompt and the result in the bot's Home Chat. An accepted send can remain pending until the manager sees an application record.

An explicit `inboxes` array takes priority over the older `inboxBot` setting. An empty array disables that fallback. Entries without a mode use [legacy JSON sync](../apps/orca-bot/sync.mjs) and require a separately configured receiver. For a new configuration choose a local bot through the panel.

### Check status

The last success time records a completed poll. Click the status bar entry to inspect warnings.

| Message | What to check |
| --- | --- |
| PR bot accepted the request. Waiting for sync | Check bot permissions, Node.js 22.14 or later on the worker's PATH and item state. Application records are matched by person, PR, revision and key across restarts. |
| Delivery uncertain. Check the destination | Inspect destination history and receipts before taking action. |
| Delivery pending or Delivery limit reached | Check connectivity, the destination and possible automatic reply loops. |
| Reminder too long | Check unanswered comments on the PR. No manual resend is needed. |
| PR bot destination not verified | Verify the authorized bot and its Home Chat. Sync waits for confirmation. |
| Some assignees have no PR bot | Check registered users and their PR bot mappings. |
| Settings changed. Write canceled, Post not sent to GitHub or GitHub rejected the post | Check the latest settings, signed-in account and PR permissions. |

If a delivery outcome is uncertain, verify the destination history and the original PR before retrying. Preserve receipts and avoid sending a duplicate. If you report an issue, remove account names, private paths, repository names, chat IDs and comment contents.

## Verify a checkout

The plugin manifest and entry points are ready at the repository root. Use the Orca CLI on macOS. Tests use temporary data, simulated CLI responses and the Orca test host.

```sh
orca plugin inspect . --json
orca plugin validate . --json
orca plugin check . --json
orca plugin test . --json
```

For TypeScript, run `orca plugin types . --json` followed by `tsc -p .` with TypeScript 5.9.3. Generated files live under `.orca/` and stay out of Git.
