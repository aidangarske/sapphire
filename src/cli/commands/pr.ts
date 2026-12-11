import { requireWorkspace } from "../context.ts";
import { ok, fail } from "../output.ts";
import * as prs from "../../services/prs.ts";
import * as gh from "../../platform/gh.ts";
import { runDailyCycle } from "../../services/dailyCycle.ts";
import { needsAttention } from "../../core/github/types.ts";
import type { Pr } from "../../core/github/types.ts";
import type { ParsedArgs } from "../args.ts";

const CI_GLYPH: Record<Pr["ci"], string> = {
  failing: "✗",
  cancelled: "⊘",
  pending: "●",
  passing: "✓",
  "no-checks": "○",
  unknown: "?",
};

function renderPrs(list: Pr[]): string {
  if (list.length === 0) return "(no open PRs)";
  const byRepo = new Map<string, Pr[]>();
  for (const p of list) {
    const arr = byRepo.get(p.repo);
    if (arr) arr.push(p);
    else byRepo.set(p.repo, [p]);
  }
  const repos = [...byRepo.entries()].sort((a, b) => a[0].localeCompare(b[0]));
  const out: string[] = [];
  for (const [repo, prs] of repos) {
    out.push(`${repo} (${prs.length})`);
    for (const p of prs) {
      const tags = [
        p.authored ? "mine" : p.author ? `by @${p.author}` : "",
        p.review === "approved" ? "approved" : "",
        p.review === "changes_requested" ? "changes-requested" : "",
        p.review === "review_required" ? "needs-review" : "",
        p.review_requested_of_me ? "review-requested" : "",
        p.assignees.length ? `→ ${p.assignees.join(",")}` : "unassigned",
        p.draft ? "draft" : "",
        p.conflict ? "conflict" : "",
      ]
        .filter(Boolean)
        .join(", ");
      out.push(`  ${CI_GLYPH[p.ci]} #${p.number}  ${p.title}${tags ? `  [${tags}]` : ""}`);
    }
  }
  return out.join("\n");
}

export async function prCommand(sub: string, args: ParsedArgs): Promise<void> {
  switch (sub) {
    case "status": {
      const s = await gh.status();
      ok({ status: s }, (r) => r.status);
      if (s !== "ok") process.exitCode = 1;
      return;
    }
    case "":
    case "ls":
    case "list": {
      try {
        const list = await prs.fetchPrs();
        ok(list, renderPrs);
      } catch (e) {
        const code = e instanceof gh.GhError ? e.code : "gh-error";
        fail(code, code === "gh-missing" ? "gh CLI not found — install GitHub CLI" :
          code === "not-authed" ? "run: gh auth login" :
          code === "gh-timeout" ? "GitHub timed out. Retry the refresh." : "GitHub refresh failed", 1);
      }
      return;
    }
    case "attention": {
      try {
        const list = (await prs.fetchPrs()).filter(needsAttention);
        ok(list, renderPrs);
      } catch (e) {
        const code = e instanceof gh.GhError ? e.code : "gh-error";
        fail(code, "gh error", 1);
      }
      return;
    }
    case "sync": {
      const ws = requireWorkspace(args.flags);
      const result = await runDailyCycle(ws);
      ok(result, (r) => `synced ${r.added} GitHub action(s) for ${r.date}`);
      return;
    }
    default:
      fail("bad-args", `unknown: pr ${sub}`);
  }
}
