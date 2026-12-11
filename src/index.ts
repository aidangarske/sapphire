import { dispatch } from "./cli/router.ts";

const argv = process.argv.slice(2);
const first = argv[0];

// No subcommand (or explicit `tui`) launches the interactive UI, like `claude`.
const wantsTui =
  argv.length === 0 || first === "tui" || first === "-i" || first === "--interactive";

if (wantsTui) {
  const { startupUpdate } = await import("./cli/commands/update.ts");
  if (await startupUpdate()) {
    const child = Bun.spawn([process.execPath, ...argv], {
      env: {...process.env, SAPPHIRE_SKIP_UPDATE_CHECK:"1"}, stdin:"inherit", stdout:"inherit", stderr:"inherit",
    });
    process.exit(await child.exited);
  }
  const { launchTui } = await import("./tui/main.tsx");
  await launchTui();
} else {
  try {
    await dispatch(argv);
  } catch (e) {
    process.stderr.write(`error: ${e instanceof Error ? e.message : String(e)}\n`);
    process.exit(1);
  }
}
