# Sapphire

Your pull requests, CI, coding sessions, and Markdown notes in one terminal. Use the mouse or the keyboard.

## Install on Linux or macOS

```sh
curl -fsSL https://raw.githubusercontent.com/aidangarske/sapphire/main/install.sh | bash
```

On Linux the installer puts a standalone binary in `~/.local/bin`. If your shell can’t find it, run `export PATH="$HOME/.local/bin:$PATH"` and add that line to your shell profile. Linux builds cover x86-64 and 64-bit ARM on glibc distributions such as Ubuntu, Debian, and Fedora.

Install the GitHub CLI and sign in with your own account to see your PRs. Then open Sapphire.

```sh
gh auth login
sapphire
```

**Already have Sapphire?** Run `sapphire update --main` once. After that, `sapphire --update` installs the latest commit from `main` in place. Your workspace and watchlist stay where they are.

Sapphire checks for updates when you open the dashboard, at most once every 15 minutes. To ask first or skip automatic updates, run `sapphire config set auto_update ask` or `sapphire config set auto_update never`. Use `sapphire --update --check` to check immediately.

With a signed-in GitHub CLI, the installer downloads the build for your machine when available. Otherwise it builds that commit with Bun. Use `sapphire --update --release` to follow tagged releases.

## Around the app

| Tab | What you can do |
| --- | --- |
| **1 · PRs** | Click a repo heading to expand or collapse its PRs. Groups start expanded. Click a session badge or press `o` to find its Claude or Codex conversation. Press `w` to watch or `r` to refresh. |
| **2 · Watcher** | See which jobs failed, the diagnosis, and what happened after a retry. Press `i` on the PRs tab for a report or `c` to copy review feedback. |
| **3 · Top** | Open a live Codex or Claude session to see what it’s doing and which PRs belong to it. |
| **4 · Notes** | Edit local Markdown notes and read your daily GitHub activity. |

Top shows whether a linked conversation is live or saved. Press `y` to copy its resume command. When several sessions match, the one that supplied the branch’s compare link appears first. A `~` badge means only the live checkout matched.

Press `?` for shortcuts and `q` to quit.

## Pick a watcher backend

The watcher needs Python 3.9+ and a signed-in Codex CLI or Claude Code. Codex is the default. Click the backend name in **Watcher**, press `b`, or pick one in your shell:

```sh
sapphire watcher backend claude
sapphire watcher backend codex
```

Only PRs you select with `w` are monitored. The watcher groups related failures, diagnoses them with the selected backend, and applies your retry limit. Passing PRs stay on your watchlist until you remove them with `w`. Press `l` to change the limit, or set it to zero for reports only. Jenkins retests are manual.

For a script or an SSH session, try `sapphire watcher status --json`, `sapphire pr --json`, or `sapphire note ls`. [Watcher setup](docs/watcher.md) covers headless use and optional Jenkins access.

## From source

```sh
bun install --frozen-lockfile
bun run build
./dist/sapphire
```

MIT licensed. [Contributing](CONTRIBUTING.md) · [License](LICENSE)
