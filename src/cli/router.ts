import { parseArgs } from "./args.ts";
import { setJsonMode, fail } from "./output.ts";
import { noteCommand } from "./commands/note.ts";
import { prCommand } from "./commands/pr.ts";
import { logCommand } from "./commands/log.ts";
import { watchCommand } from "./commands/watch.ts";
import { workspaceCommand } from "./commands/workspace.ts";
import { configCommand } from "./commands/config.ts";
import { themeCommand } from "./commands/theme.ts";
import { updateCommand } from "./commands/update.ts";
import { watcherArgs } from "../platform/watcher.ts";
import { versionLine } from "../core/version.ts";

export const HELP = `sapphire — a fast terminal notes + PR workspace

usage:
  sapphire                         launch the interactive TUI
  sapphire watcher backend codex   select codex or claude for CI diagnosis
  sapphire note new <title>        create a note (prints path)
  sapphire note ls|search|show|open|rename|rm
  sapphire pr [ls] | pr attention | pr sync | pr status
  sapphire log today | log <YYYY-MM-DD> | log import | log add <done|blocked|inprogress> <text>
  sapphire watch [--interval 60] [--once]
  sapphire workspace [which|init <path>|use <path>|list]
  sapphire config [list|get <k>|set <k> <v>] | theme [name]
  sapphire --update [--check]      update this installation from main

global flags:
  -w, --workspace <path>   use this workspace
  --json                   machine-readable output (for CI)
  -h, --help               show this help
  -V, --version            show version

update flags:
  --main                   track main (default)
  --release                install the latest tagged release
  --check                  report whether an update is available, change nothing
  --force                  reinstall even when already up to date`;

export async function dispatch(argv: string[]): Promise<void> {
  if (argv[0] === "watcher") {
    const proc = Bun.spawn(watcherArgs(argv.slice(1)), { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
    process.exitCode = await proc.exited;
    return;
  }
  const args = parseArgs(argv);
  if (args.flags.json === true) setJsonMode(true);
  if (args.flags.help === true || args.flags.h === true) {
    process.stdout.write(HELP + "\n");
    return;
  }
  if (args.flags.version === true || args.flags.V === true) {
    process.stdout.write(versionLine() + "\n");
    return;
  }
  if (args.flags.update === true) {
    await updateCommand({ positionals: [], flags: args.flags });
    return;
  }

  const [cmd, sub = "", ...rest] = args.positionals;
  const subArgs = { positionals: sub ? [sub, ...rest] : rest, flags: args.flags };
  // hand each command its own (sub, {positionals: rest-after-sub})
  const withoutSub = { positionals: rest, flags: args.flags };

  switch (cmd) {
    case "note":
    case "n":
      noteCommand(sub, withoutSub);
      return;
    case "pr":
      await prCommand(sub, withoutSub);
      return;
    case "log":
      logCommand(sub, withoutSub);
      return;
    case "watch":
      await watchCommand(subArgs);
      return;
    case "workspace":
    case "ws":
      workspaceCommand(sub, withoutSub);
      return;
    case "config":
      configCommand(sub, withoutSub);
      return;
    case "theme":
      themeCommand(subArgs);
      return;
    case "update":
    case "upgrade":
      await updateCommand(subArgs);
      return;
    case "help":
      process.stdout.write(HELP + "\n");
      return;
    default:
      fail("bad-args", `unknown command '${cmd}'. Try: sapphire --help`);
  }
}
