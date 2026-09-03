# Sapphire

A fast, lightweight terminal workspace: Markdown **notes**, a **task board**, and your **GitHub PRs** — all in one keyboard-driven TUI that runs anywhere (macOS, Linux, Raspberry Pi).

Type `sapphire` to open the interactive UI, or use the same actions as plain
subcommands for scripts and CI. Every note and task is a plain `.md` file on your
disk — no account, no database, no lock-in.

```
 ◈ Sapphire   1 Notes   2 Board   3 PRs                      Sapphire · ~/notes
```

## Install

One command on macOS or Linux (including Raspberry Pi), then run `sapphire`:

```sh
curl -fsSL https://raw.githubusercontent.com/aidangarske/sapphire/main/install.sh | bash
```

The installer detects your platform, grabs the matching self-contained binary
from the [releases page](../../releases), and installs it to `/usr/local/bin`
(falling back to `~/.local/bin` when that isn't writable). If no release binary
exists for your platform it builds one from source instead, installing
[Bun](https://bun.sh) first if you don't have it.

| Platform | Binary |
| --- | --- |
| macOS (Apple Silicon) | `sapphire-macos-arm64` |
| macOS (Intel) | `sapphire-macos-x64` |
| Linux (x86_64) | `sapphire-linux-x64` |
| Linux / Raspberry Pi (64-bit ARM) | `sapphire-linux-arm64` |
| Windows (x86_64) | `sapphire-windows-x64.exe` (manual, see below) |

Options — pass them after `bash -s --`, or run `./install.sh` from a clone:

```sh
curl -fsSL .../install.sh | bash -s -- --dir ~/bin        # install elsewhere
curl -fsSL .../install.sh | bash -s -- --from-source      # always build locally
curl -fsSL .../install.sh | bash -s -- --version v0.2.0   # pin a release
```

### Updating

Sapphire updates itself in place — it replaces whichever binary you're running,
wherever you installed it:

```sh
sapphire update            # upgrade to the newest release
sapphire update --main     # track the latest main commit (builds from source)
sapphire update --check    # just say whether an update is available
sapphire update --force    # reinstall even if already current
```

`--main` is the "live on master" path: it fetches the newest commit and rebuilds,
so you can run ahead of the release cadence. `sapphire --version` reports which
channel and commit you're on, and `sapphire update --check --json` is scriptable
for cron. Building from source needs Bun; the installer sets it up if missing.

Uninstall with `rm $(command -v sapphire)`.

<details>
<summary>Manual install</summary>

Download the binary for your platform from the [releases page](../../releases):

```sh
BIN=sapphire-linux-x64                   # pick your platform's file from the table
chmod +x "$BIN"
xattr -dr com.apple.quarantine "$BIN"    # macOS only, the binary is unsigned
sudo mv "$BIN" /usr/local/bin/sapphire
sapphire
```

On Windows, put `sapphire-windows-x64.exe` somewhere on your `PATH`.

Or build it yourself with [Bun](https://bun.sh) on any platform:

```sh
git clone https://github.com/aidangarske/sapphire.git && cd sapphire
bun install
bun run build        # -> dist/sapphire (or: bun run src/index.ts)
```

</details>

Optional: install the [GitHub CLI](https://cli.github.com) and run `gh auth login`
for the PR features. Notes open in your `$EDITOR` (defaults to `vim`).

## Use it

Run `sapphire` with no arguments for the interactive UI:

- **Notes** — a list of notes with a live Markdown preview. `j`/`k` switch notes,
  the wheel or `↑`/`↓` scroll the open note, `e` edits it in `$EDITOR`. Drag to
  select + copy works normally.
- **Board** — a kanban board backed by `tasks/board.md`. `↑`/`↓` pick a card,
  `<`/`>` move it between columns, `space` completes it, `Enter` shows details.
- **PRs** — your GitHub PRs grouped by category with CI status. `Enter` opens one
  in the browser, `t` files it as a task. PRs you authored or that request your
  review are auto-added to Todo.

Press `u` to apply a staged nightly log to Daily Notes, `?` for the full keymap,
`:` for the command palette, or `q` to quit. Applying a log is idempotent: it
fills an existing day without duplicating its links or replacing manual notes.

## Scripting

Everything is also a subcommand. Add `--json` for machine-readable output and
`-w <path>` to target a workspace:

```sh
sapphire note new "Release checklist"   # create a note, print its path
sapphire board                          # print the active board
sapphire board add Todo "Ship it #release"
sapphire board done 3                   # complete task #3
sapphire pr --json                      # your PRs as JSON
sapphire pr sync                        # file authored/review PRs into Todo
sapphire log today                      # append today's activity to the daily note
sapphire log import                     # apply /tmp/daily-log-YYYY-MM-DD.md files
sapphire watch                          # resident: PR->Todo sync + nightly clear
sapphire update --check --json          # is a newer build available?
```

`sapphire watch` (or `sapphire watch --once` from cron/launchd/systemd) keeps the
board's Todo column synced with your PRs and clears the Done column nightly, even
when the UI isn't open. Run `sapphire --help` for the full command list.

## Workspace

A workspace is just a folder:

```
notes/    # each note is a .md file
tasks/    # board.md (+ extra boards), kanban stored as `- [ ]` markdown
config/   # index + per-workspace state (JSON)
```

Sapphire finds it via `-w <path>`, `$SAPPHIRE_WORKSPACE`, the current directory
(walking up), or your saved default (`sapphire workspace use <path>`).

## Develop

```sh
bun install
bun run src/index.ts        # run from source
bun test src/core src/tui   # unit + render/input tests
bun run typecheck
bun run build               # compile a standalone binary
```

Built with [Bun](https://bun.sh) + [Ink](https://github.com/vadimdemedes/ink).
See [CONTRIBUTING.md](CONTRIBUTING.md) for the architecture.

## License

MIT, Aidan Garske. See [LICENSE](LICENSE).
