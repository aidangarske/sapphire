import { requireWorkspace } from "../context.ts";
import { isJson } from "../output.ts";
import { flagStr } from "../args.ts";
import { runDailyCycle } from "../../services/dailyCycle.ts";
import * as gh from "../../platform/gh.ts";
import type { ParsedArgs } from "../args.ts";

function log(msg: string) {
  if (!isJson()) process.stderr.write(`[${new Date().toISOString()}] ${msg}\n`);
}

// Resident poll: today's wolfSSL GitHub activity plus daily rollover/logging.
// `--once` runs one tick (for cron); otherwise loop until SIGINT.
export async function watchCommand(args: ParsedArgs): Promise<void> {
  const ws = requireWorkspace(args.flags);
  const once = args.flags.once === true;
  const interval = Math.max(15, Number(flagStr(args.flags, "interval") ?? 60)) * 1000;

  const status = await gh.status();
  if (status !== "ok") log(`gh not ready (${status}); PR sync disabled until authenticated`);

  const tick = async () => {
    try {
      const result = await runDailyCycle(ws);
      const details = [
        `${result.added} GitHub action(s)`,
        result.rolled ? "new workday" : "",
        result.flushed.length ? `logged ${result.flushed.join(", ")}` : "",
        result.githubAvailable ? "" : "GitHub unavailable",
      ].filter(Boolean);
      log(`tick: ${details.join(", ")}`);
    } catch (e) {
      log(`tick error: ${String(e)}`);
    }
  };

  await tick();
  if (once) return;

  log(`watching every ${interval / 1000}s (Ctrl+C to stop)`);
  const timer = setInterval(tick, interval);
  await new Promise<void>((resolve) => {
    const stop = () => {
      clearInterval(timer);
      log("stopped");
      resolve();
    };
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  });
}
