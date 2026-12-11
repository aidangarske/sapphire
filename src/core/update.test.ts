import { expect, it } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { atTarget, claimStartupCheck } from "../cli/commands/update.ts";
import { VERSION } from "./version.ts";

it("tracks main by commit and migrates release or source installs even at the same version", () => {
  const sha = "1234567890abcdef1234567890abcdef12345678";
  expect(atTarget("main", sha, "main", sha)).toBe(true);
  expect(atTarget("main", sha, "main", sha.slice(0,7))).toBe(true);
  expect(atTarget("main", sha, "main", "")).toBe(false);
  expect(atTarget("main", sha, "main", "abc1234")).toBe(false);
  expect(atTarget("main", sha, "source", sha)).toBe(false);
  expect(atTarget("main", sha, "release", sha)).toBe(false);
  expect(atTarget("release", "v" + VERSION, "release", "")).toBe(true);
});

it("shares a startup check across launches and allows checking again after the interval", () => {
  const dir = mkdtempSync(join(tmpdir(), "sapphire-check-"));
  const db = join(dir, "checks.sqlite3");
  try {
    expect(claimStartupCheck(db, "binary", 1000)).toBe(true);
    expect(claimStartupCheck(db, "binary", 1100)).toBe(false);
    expect(claimStartupCheck(db, "other", 1100)).toBe(true);
    expect(claimStartupCheck(db, "binary", 901000)).toBe(true);
    expect(claimStartupCheck(db, "binary", 100)).toBe(true);
  } finally { rmSync(dir, {recursive:true, force:true}); }
});
