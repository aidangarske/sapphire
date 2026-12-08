import { createHash } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import worker from "../../watcher/scripts/pr_watcher.py" with { type: "text" };
import jenkins from "../../watcher/scripts/jenkins_evidence.py" with { type: "text" };
import instructions from "../../watcher/skills/pr-ci-watcher/classify.md" with { type: "text" };
import schema from "../../watcher/skills/pr-ci-watcher/response.schema.json";

const files = {
  "scripts/pr_watcher.py": worker,
  "scripts/jenkins_evidence.py": jenkins,
  "skills/pr-ci-watcher/classify.md": instructions,
  "skills/pr-ci-watcher/response.schema.json": JSON.stringify(schema),
};
const revision = createHash("sha256").update(JSON.stringify(files)).digest("hex").slice(0, 16);

export function watcherAvailable(): boolean {
  return process.platform !== "win32" && !!Bun.which("python3");
}

// Python needs real files for its child processes. Publish a complete bundle
// atomically so a running diagnosis can finish against its original version.
export function watcherArgs(args: string[]): string[] {
  const python = Bun.which("python3");
  if (!watcherAvailable() || !python) throw new Error("The PR watcher needs Python 3.9+ on Linux or macOS.");
  const parent = join(process.env.XDG_DATA_HOME || join(homedir(), ".local", "share"), "sapphire", "watcher");
  const dest = join(parent, revision);
  if (!existsSync(dest)) {
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const tmp = mkdtempSync(join(parent, ".install-"));
    try {
      for (const [name, text] of Object.entries(files)) {
        const path = join(tmp, name);
        mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
        writeFileSync(path, text, { mode: 0o600 });
      }
      try { renameSync(tmp, dest); } catch (e) {
        if (!existsSync(dest)) throw e;
      }
    } finally { rmSync(tmp, { recursive: true, force: true }); }
  }
  return [python, join(dest, "scripts/pr_watcher.py"), ...args];
}
