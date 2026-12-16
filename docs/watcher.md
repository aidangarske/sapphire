# Watching PRs

Install Python 3.9 or newer, GitHub CLI, and either Codex CLI or Claude Code. Sign in to GitHub with `gh auth login`, then sign in to the AI CLI you plan to use. The watcher runs as your user.

Pick a PR in **PRs** and press `w`. Click **Codex** or **Claude** in **Watcher** (or press `b`) to choose the backend for future diagnoses. Both get the same grouped evidence and return a short structured report. Sapphire handles polling and retry decisions. A passing PR stays watched for new commits. Sapphire removes a PR from the watchlist when GitHub reports it merged. Monitoring stops when the list is empty or you pause it. After a reboot, open Sapphire to resume your saved watchlist.

From an SSH terminal you can do the same things:

```sh
sapphire watcher backend claude
sapphire watcher watch 'owner/repo#123'
sapphire watcher status --json
sapphire watcher report 'owner/repo#123'
sapphire watcher feedback 'owner/repo#123' --latest
sapphire watcher unwatch 'owner/repo#123'
```

Press `c` in Watcher to copy the selected PR’s CI details for your AI. It uses saved evidence and also works while a diagnosis is pending.

Use `--copy` with `feedback` or `report` on a desktop. Linux uses `wl-copy` on Wayland, or `xclip` / `xsel` on X11. Over SSH, omit `--copy` to print the text. Desktop alerts use `notify-send` when available. Findings are always available in Watcher.

The optional [PR watcher skill](../watcher/skills/pr-ci-watcher) teaches an interactive Codex or Claude session how to read the same reports. The background worker already includes its classification instructions.

## Is it deciding whether to retry?

Open the PR’s CI report or the Watcher tab to see the current stage. A queued failure is waiting for a poll. A running worker shows the backend, job, elapsed time and its 90-second response timeout. Evidence collection, GitHub backoff and workflow completion have separate waits, so total investigation time can vary.

For GitHub Actions, Sapphire sends the selected AI a short, redacted excerpt from the failed step. The report cites the log line behind a code fix or infrastructure diagnosis. A retry recommendation can still require manual action when the watcher cannot verify that an automatic rerun is appropriate.

Click **Agent sessions** or press `s` in Watcher or a PR report. Open a run to see the grouped evidence sent to Codex or Claude and its returned diagnosis. Sapphire keeps these local records for up to 30 days; the viewer lists the most recent 80. The actual retry decision and outcome are in the PR report. Run `sapphire watcher sessions 'owner/repo#123'` for the same history in a shell. Recording starts with this version.

## Optional wolfSSL Jenkins access

For private build logs, create a Jenkins API token under your own Jenkins account. Save the following in `~/.config/sapphire/jenkins.netrc` (under `$XDG_CONFIG_HOME` when set). Use your own login and token for the placeholders.

```text
machine cloud.wolfssl-test.com login YOUR_LOGIN password YOUR_API_TOKEN
```

Run `chmod 600 ~/.config/sapphire/jenkins.netrc`, then click **Connect wolfSSL Jenkins** or run `sapphire watcher jenkins-connect`. Sapphire verifies the identity and reads the numbered build’s console, test results, and relevant artifacts. Jenkins retest comments are manual. Existing Mac installs can also use their Sapphire Jenkins sign-in window.

Sign in once through **Watcher → Connect wolfSSL Jenkins**. As long as monitoring is on, future Jenkins failures on the wolfSSL PRs you select are inspected automatically. A normal browser login uses a separate session. For the optional legacy Mac sign-in window, install its dedicated read helper with `sh watcher/macos/build-reader.sh` from the checkout.

Background Jenkins access is limited in code to GET requests for identity and the selected numbered build’s metadata, console, test results and diagnostic artifacts. When the logs already identify a failure, the watcher skips artifact downloads. Otherwise it reads up to three matching diagnostic files, each at most 1 MiB. Redirects are refused. Jenkins account permissions are managed by your Jenkins administrator; an account with read-only job permissions also enforces the boundary server-side.
