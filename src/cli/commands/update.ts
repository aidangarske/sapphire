import { basename, dirname } from "node:path";
import { ok, fail, isJson } from "../output.ts";
import { VERSION, COMMIT, CHANNEL, versionLine } from "../../core/version.ts";
import { flagBool } from "../args.ts";
import type { ParsedArgs } from "../args.ts";

const REPO = process.env.SAPPHIRE_REPO || "aidangarske/sapphire";
const INSTALLER = `https://raw.githubusercontent.com/${REPO}/main/install.sh`;
const API = `https://api.github.com/repos/${REPO}`;

interface Remote {
  release: string;
  mainCommit: string;
}

async function fetchRemote(): Promise<Remote> {
  const headers = { Accept: "application/vnd.github+json", "User-Agent": "sapphire-update" };
  const [rel, main] = await Promise.all([
    fetch(`${API}/releases/latest`, { headers }).catch(() => null),
    fetch(`${API}/commits/main`, { headers }).catch(() => null),
  ]);
  const release = rel?.ok ? ((await rel.json()) as any).tag_name || "" : "";
  const mainCommit = main?.ok ? (((await main.json()) as any).sha || "").slice(0, 7) : "";
  return { release, mainCommit };
}

function selfPath(): string {
  const exe = process.execPath;
  if (!basename(exe).startsWith("sapphire")) {
    fail(
      "not-installed",
      "running from source, not an installed binary — update with: git pull && bun run build",
    );
  }
  return exe;
}

function quote(s: string): string {
  return `'${s.replace(/'/g, `'\\''`)}'`;
}

async function runInstaller(dir: string, main: boolean): Promise<number> {
  const flags = ["--dir", quote(dir)];
  if (main) flags.push("--from-source");
  const piped = isJson();
  const proc = Bun.spawn(["bash", "-c", `curl -fsSL ${quote(INSTALLER)} | bash -s -- ${flags.join(" ")}`], {
    stdout: piped ? "pipe" : "inherit",
    stderr: piped ? "pipe" : "inherit",
  });
  return await proc.exited;
}

export async function updateCommand(args: ParsedArgs): Promise<void> {
  const wantMain = flagBool(args.flags, "main", "edge", "master");
  const checkOnly = flagBool(args.flags, "check", "dry-run");
  const force = flagBool(args.flags, "force", "f");

  const remote = await fetchRemote();
  const target = wantMain ? remote.mainCommit : remote.release;
  const channel = wantMain ? "main" : "release";
  if (!target) {
    fail("no-target", `could not reach GitHub to find the latest ${channel} build`);
  }

  const atTarget = wantMain ? COMMIT !== "" && COMMIT === target : CHANNEL === "release" && `v${VERSION}` === target;
  const upToDate = atTarget && !force;

  if (checkOnly) {
    ok({ channel, current: versionLine(), latest: target, upToDate }, (r) =>
      r.upToDate
        ? `up to date (${channel} ${r.latest})`
        : `update available: ${r.current} -> ${channel} ${r.latest}\nrun: sapphire update${wantMain ? " --main" : ""}`,
    );
    return;
  }

  if (upToDate) {
    ok({ channel, current: versionLine(), latest: target, updated: false }, (r) => `already up to date (${channel} ${r.latest})`);
    return;
  }

  if (process.platform === "win32") {
    fail("unsupported", `self-update needs bash; download the new binary from https://github.com/${REPO}/releases`);
  }

  const dest = dirname(selfPath());
  if (!isJson()) {
    process.stderr.write(`updating ${versionLine()} -> ${channel} ${target}\n`);
  }
  const code = await runInstaller(dest, wantMain);
  if (code !== 0) fail("update-failed", `installer exited with code ${code}`);

  ok({ channel, latest: target, dir: dest, updated: true }, (r) => `updated to ${channel} ${r.latest}`);
}
