import { access, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { constants } from "node:fs";
import { basename, dirname, join } from "node:path";
import { tmpdir } from "node:os";
import { createInterface } from "node:readline/promises";
import { Database } from "bun:sqlite";
import { ok, fail, isJson } from "../output.ts";
import { VERSION, COMMIT, CHANNEL, versionLine } from "../../core/version.ts";
import { loadConfig } from "../../platform/config.ts";
import { cacheDir } from "../../platform/paths.ts";
import { flagBool, type ParsedArgs } from "../args.ts";

const repo = process.env.SAPPHIRE_REPO || "aidangarske/sapphire";
type Channel = "main" | "release";

async function latest(channel: Channel, timeout: number): Promise<string> {
  const endpoint = channel === "main" ? "commits/main" : "releases/latest";
  const response = await fetch(`https://api.github.com/repos/${repo}/${endpoint}`, {
    headers: {"User-Agent":"sapphire-update", Accept:"application/vnd.github+json"},
    signal: AbortSignal.timeout(timeout),
  });
  if (!response.ok) throw new Error(`GitHub returned HTTP ${response.status} checking ${repo}/${channel}`);
  const data = await response.json() as {sha?: unknown; tag_name?: unknown} | null;
  const target = channel === "main" ? data?.sha : data?.tag_name;
  if (typeof target !== "string" || !(channel === "main" ? /^[0-9a-f]{40}$/ : /^v[\w.-]+$/).test(target)) {
    throw new Error("GitHub returned an invalid update target");
  }
  return target;
}

export function atTarget(channel: Channel, target: string, installed = CHANNEL, commit = COMMIT): boolean {
  return channel === "main" ? installed === "main" && /^[a-f0-9]{7,40}$/.test(commit) && target.startsWith(commit) :
    installed === "release" && target === `v${VERSION}`;
}

async function install(channel: Channel, target: string, automatic = false) {
  const exe = process.execPath;
  if (process.platform === "win32") throw new Error("Download the Windows binary from the Sapphire releases page.");
  if (!basename(exe).startsWith("sapphire")) throw new Error("For an installed CLI, use the installer in the README.");
  const ref = channel === "main" ? target : "main";
  const response = await fetch(`https://raw.githubusercontent.com/${repo}/${ref}/install.sh`, {signal:AbortSignal.timeout(15_000)});
  if (!response.ok) throw new Error(`Installer download returned HTTP ${response.status}`);
  const temp = await mkdtemp(join(tmpdir(), "sapphire-install-"));
  try {
    const script = join(temp, "install.sh");
    await writeFile(script, await response.text(), {mode:0o600});
    const args = channel === "main" ? ["--main"] : ["--version", target];
    const proc = Bun.spawn(["bash", script, "--dir", dirname(exe), ...args], {
      env: {...process.env, SAPPHIRE_REPO: repo, SAPPHIRE_INSTALL_NAME: basename(exe),
        SAPPHIRE_MAIN_COMMIT: channel === "main" ? target : "", SAPPHIRE_NO_SUDO: automatic ? "1" : "0"},
      stdin:"inherit", stdout: isJson() ? "ignore" : "inherit", stderr:"inherit",
    });
    if (await proc.exited !== 0) throw new Error("Sapphire installation failed");
  } finally { await rm(temp, {force:true, recursive:true}); }
}

export async function updateCommand(args: ParsedArgs): Promise<void> {
  const channel: Channel = flagBool(args.flags, "release") ? "release" : "main";
  try {
    const target = await latest(channel, 10_000);
    const upToDate = atTarget(channel, target) && !flagBool(args.flags, "force", "f");
    const label = channel === "main" ? target.slice(0, 12) : target;
    if (flagBool(args.flags, "check", "dry-run")) {
      ok({channel, current:versionLine(), latest:target, upToDate}, () => upToDate ? `up to date (${channel} ${label})` :
        `update available: ${channel} ${label} · run sapphire --update${channel === "release" ? " --release" : ""}`);
    } else if (upToDate) {
      ok({channel, latest:target, updated:false}, () => `already up to date (${channel} ${label})`);
    } else {
      await install(channel, target);
      ok({channel, latest:target, updated:true, dir:dirname(process.execPath)}, () => `updated to ${channel} ${label}`);
    }
  } catch (err) { fail("update-failed", err instanceof Error ? err.message : String(err)); }
}

// Atomically reserve a check so opening several terminals makes one network request.
export function claimStartupCheck(path: string, key: string, now = Date.now()): boolean {
  const db = new Database(path, {create:true});
  try {
    db.exec("CREATE TABLE IF NOT EXISTS checks (install TEXT PRIMARY KEY, checked INTEGER NOT NULL)");
    return db.query(`INSERT INTO checks VALUES (?,?) ON CONFLICT(install) DO UPDATE SET checked=excluded.checked
      WHERE checked <= ? OR checked > excluded.checked`).run(key, now, now - 15 * 60_000).changes === 1;
  } finally { db.close(); }
}

export async function startupUpdate(): Promise<boolean> {
  if (CHANNEL !== "main" || !COMMIT || process.platform === "win32" || !process.stdin.isTTY || !process.stdout.isTTY ||
      process.env.SAPPHIRE_SKIP_UPDATE_CHECK === "1") return false;
  const mode = loadConfig().auto_update;
  if (mode !== "always" && mode !== "ask") return false;
  try {
    await access(dirname(process.execPath), constants.W_OK);
    await mkdir(cacheDir(), {recursive:true});
    if (!claimStartupCheck(join(cacheDir(), "updates.sqlite3"), repo + "/" + process.execPath)) return false;
    const sha = await latest("main", 2000);
    if (atTarget("main", sha)) return false;
    if (mode === "ask") {
      const rl = createInterface({input: process.stdin, output: process.stderr});
      try {
        const answer = await rl.question(`Install Sapphire main ${sha.slice(0,12)}? [Y/n] `);
        if (!/^(?:y|yes)?$/i.test(answer.trim())) return false;
      } finally { rl.close(); }
    }
    process.stderr.write(`Updating Sapphire to main ${sha.slice(0,12)}…\n`);
    await install("main", sha, true);
    return true;
  } catch {
    // Offline starts, read-only installs and failed updates can still use the current executable.
    return false;
  }
}
