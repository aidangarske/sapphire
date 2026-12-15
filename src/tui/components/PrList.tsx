import { Button, MouseBox } from "../mouse.tsx";
import { Text } from "ink";
import { prKey, type Pr } from "../../core/github/types.ts";
import type { ThemeTokens } from "../theme.ts";

interface PrGroup { repo: string; list: Pr[] }
export type PrListRow = { kind: "header"; repo: string; count: number } | { kind: "pr"; pr: Pr };

export function groupPrs(prs: Pr[], collapsed?: ReadonlySet<string>): PrListRow[] {
  const groups = new Map<string, PrGroup>();
  for (const p of prs) {
    const key = p.repo.toLowerCase();
    const group = groups.get(key);
    if (group) group.list.push(p);
    else groups.set(key, { repo: p.repo, list: [p] });
  }
  const rows: PrListRow[] = [];
  for (const group of [...groups.values()].sort((a,b) => a.repo.localeCompare(b.repo))) {
    rows.push({ kind: "header", repo: group.repo, count: group.list.length });
    if (collapsed?.has(group.repo.toLowerCase())) continue;
    for (const pr of group.list.sort((a, b) => b.updated_at.localeCompare(a.updated_at))) rows.push({ kind: "pr", pr });
  }
  return rows;
}

export function rowKey(row: PrListRow): string {
  return row.kind === "header" ? row.repo : prKey(row.pr);
}

function ciGlyph(ci: Pr["ci"], c: ThemeTokens): { g: string; color: string } {
  switch (ci) {
    case "failing":
      return { g: "✗", color: c.bad };
    case "cancelled":
      return { g: "⊘", color: c.warn };
    case "pending":
      return { g: "●", color: c.warn };
    case "passing":
      return { g: "✓", color: c.ok };
    default:
      return { g: "○", color: c.muted };
  }
}

function reviewGlyph(review: Pr["review"], c: ThemeTokens): { g: string; color: string } | null {
  switch (review) {
    case "approved":
      return { g: "✓", color: c.ok };
    case "changes_requested":
      return { g: "✎", color: c.bad };
    default:
      return null;
  }
}

export function PrRow({ row, selected, c, watched = false, onClick, onToggle, sessionBadge, onSession, commentCount, onComments }: {
  row: PrListRow; selected: boolean; c: ThemeTokens; watched?: boolean;
  sessionBadge?: string; onSession?: () => void;
  commentCount?: number; onComments?: () => void;
  onClick?: (double: boolean) => void; onToggle?: () => void;
}) {
  if (row.kind === "header") return <Text color={c.accent} bold wrap="truncate">{row.repo} ({row.count})</Text>;
  const p = row.pr;
  const { g, color } = ciGlyph(p.ci, c);
  const rg = reviewGlyph(p.review, c);
  const bg = selected ? c.bg3 : undefined;
  return <MouseBox onClick={onClick && ((at) => onClick(at.double))}>
    <Text backgroundColor={bg}>{selected ? "› " : "  "}<Text color={color}>{g} </Text>
      <Text color={rg ? rg.color : c.muted}>{rg ? rg.g : " "} </Text></Text>
    {onToggle ? <Button onClick={onToggle} color={watched ? c.accentHi : c.muted} backgroundColor={bg}>
      {watched ? "[w] " : "[ ] "}</Button> : watched && <Text color={c.accentHi} backgroundColor={bg}>[w] </Text>}
    <Text color={p.authored ? c.accent : c.muted} bold={p.authored} backgroundColor={bg}>{`#${p.number}`.padEnd(7)}</Text>
    {commentCount !== undefined && <Button onClick={onComments} color={c.accentHi} backgroundColor={bg}>
      {commentCount} {commentCount === 1 ? "comment" : "comments"} </Button>}
    {sessionBadge && <Button onClick={onSession} color={c.accentHi} backgroundColor={bg}>{sessionBadge} </Button>}
    <Text wrap="truncate" backgroundColor={bg}>
      <Text color={selected ? c.accentHi : c.text}>{p.title}</Text>
      {p.draft && <Text color={c.muted}> (draft)</Text>}
      {p.conflict && <Text color={c.bad}> ⚠</Text>}
    </Text>
  </MouseBox>;
}
