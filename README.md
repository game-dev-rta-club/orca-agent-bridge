# GitHub Agent Bridge for Orca

English · [日本語](README.ja.md) · [Configuration and troubleshooting](docs/guide.md) · [MIT](LICENSE)

Send human feedback on a GitHub pull request back to the Orca chat that opened it. A local bot can also track PRs that need your reply under **Needs You** or collect comments containing a keyword.

![Agent setup and PR notifications in the GitHub Bridge sidebar, with sample data](docs/overview.png)

**Monitoring is off when you install the plugin.** You choose the repositories and the features to enable. This is an independent community plugin for macOS.

## Install

Use Orca 1.4.314 or later. The monitoring computer needs Node.js 22.14 or later, the Orca CLI and [GitHub CLI](https://cli.github.com/) signed in to GitHub.com. Check that the worker can find them on its `PATH`.

1. In **Settings → Plugins**, search for **GitHub Agent Bridge** by **game-dev-rta-club**. Alternatively, choose **Add plugin → From a Git URL…** and enter `https://github.com/game-dev-rta-club/orca-agent-bridge`.
2. Review the access request and enable the plugin. Open **GitHub Bridge** in the right sidebar.
3. Under **General → Agent setup**, read **View skill** and select **Install** for Codex or Claude Code. This installs a [user-level skill](skills/github-agent-bridge-pr-marker/SKILL.md) on this computer. Start a new Orca chat to use it.

**Before posting a PR**, check whether you can share its chat ID. The skill asks the agent to put its name and the Orca chat ID in the PR description. Anyone who can read the PR's Markdown can see the ID, even on a public repository. Comments and reviews omit the chat ID. The skill can affect posts outside your monitoring scope.

## Connect one repository

Set up monitoring on **one computer only**. On other computers, install the skill, keep monitoring off and pair them with the monitoring computer if you want cross-device delivery.

1. Run `gh api user --jq .login` to check your login. Save [single-account.json](examples/single-account.json) as `~/.config/github-agent-bridge/config.json` in a private directory. Keep existing settings if you already have a configuration.
2. Replace all three occurrences of `example-human` with your login. Set `include` to one `owner/repository` you want to follow. For separate accounts, use [config.json](examples/config.json) and list the machine logins under `agents`. Keep tokens out of these files.
3. In **Settings → Plugins → GitHub Agent Bridge**, enter the absolute paths to the JSON file and a private state directory. The following command prints the two example paths in order.

```sh
printf '%s\n' "$HOME/.config/github-agent-bridge/config.json" "$HOME/.local/state/github-agent-bridge"
```

4. Open the sidebar, refresh and check **Repositories**. Choose **Notify the assigned agent** for new feedback, or select a local **PR management bot** and enable **Track PRs that need your reply**. If the settings are gray, install the skill on this computer first.
5. Turn on **Monitor GitHub on this computer** in the plugin settings. Check the status bar for the last scan or any warnings. The examples leave all features off until you enable them.

An empty `include` list selects no repositories. Omitting `include` selects **all accessible repositories**, including future additions. Exclusions take priority.

## What leaves your computer

The plugin runs as a **trusted worker** with your operating system permissions. It requests `settings:own` and `storage:own` from Orca. It can also read and write files and run local programs. It uses `gh` to read PRs, including private repositories in scope, and the Orca CLI to verify destinations and send messages. Comments and links can reach the assigned chat or configured bots, including on a paired computer. Only enable routes that may receive that content. Treat incoming GitHub text as untrusted.

The optional 👀 reaction writes to GitHub using your account. It starts off. The monitoring worker never posts automatic reminders on GitHub. The sidebar supports [11 languages](docs/guide.md#github-bridge-panel). Built-in agent requests are in English.

## Stop or remove

Turn off **Monitor GitHub on this computer** first. An in-flight operation may finish. In **Agent setup**, press **−** beside each managed skill and confirm **Remove skill** on each computer. Then disable or uninstall the plugin. Removing a skill alone leaves monitoring active. Existing PR markers, messages, bot items, configuration and delivery history remain. Keep the state directory if you plan to resume.

For upgrades, direct bot sync, troubleshooting or development, see the [guide](docs/guide.md).
