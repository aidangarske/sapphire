const DAY_HEADING = /^([A-Za-z]+)\s+(\d{1,2})\/(\d{1,2})\/(\d{2})\s*$/;
const TIME_RANGE = /^\d{1,4}[-=]\d{1,4}\s*$/;
const BULLET = /^-\s*(.*)$/;

export type DailyImportStatus = "appended" | "updated" | "unchanged";

export interface DailyImportResult {
  text: string;
  date: string;
  added: number;
  status: DailyImportStatus;
}

interface Section {
  label: string;
  lines: string[];
}

interface ParsedBlock {
  heading: string;
  preamble: string[];
  sections: Section[];
}

function dayKey(line: string): string | null {
  const match = line.match(DAY_HEADING);
  if (!match) return null;
  const month = Number(match[2]);
  const day = Number(match[3]);
  if (month < 1 || month > 12 || day < 1 || day > 31) return null;
  return `${month}/${day}/${match[4]}`;
}

function trimBlank(lines: string[]): string[] {
  let end = lines.length;
  while (end > 0 && lines[end - 1].trim() === "") end--;
  return lines.slice(0, end);
}

function parseBlock(lines: string[]): ParsedBlock {
  const body = trimBlank(lines);
  const preamble: string[] = [];
  const sections: Section[] = [];
  let current: Section | null = null;

  for (const line of body.slice(1)) {
    if (TIME_RANGE.test(line)) {
      current = { label: line.trim().replace("=", "-"), lines: [] };
      sections.push(current);
    } else if (current) {
      current.lines.push(line);
    } else {
      preamble.push(line);
    }
  }

  return { heading: body[0] ?? "", preamble, sections };
}

function bullets(section: Section): string[] {
  return section.lines.flatMap((line) => {
    const match = line.match(BULLET);
    return match && match[1].trim() ? [match[1].trim()] : [];
  });
}

function bulletKey(body: string): string {
  const url = body.match(/https?:\/\/\S+/)?.[0].replace(/[),.;]+$/, "");
  if (url) return `url:${url.toLowerCase()}`;
  return `text:${body.toLowerCase().replace(/\s+/g, " ").trim()}`;
}

function lunchIndex(sections: Section[]): number {
  return sections.findIndex((section) =>
    bullets(section).some((body) => body.toLowerCase() === "lunch"),
  );
}

function targetSection(
  sourceIndex: number,
  source: Section,
  sourceLunch: number,
  existing: Section[],
  existingLunch: number,
): number {
  const exact = existing.findIndex((section) => section.label === source.label);
  if (exact >= 0) return exact;

  if (sourceIndex === sourceLunch && existingLunch >= 0) return existingLunch;
  if (sourceLunch >= 0 && existingLunch >= 0) {
    if (sourceIndex < sourceLunch) return Math.max(0, existingLunch - 1);
    if (sourceIndex > sourceLunch) return existing.length - 1;
  }

  return existing.length - 1;
}

function mergeExistingBlock(existingLines: string[], stagedLines: string[]): { lines: string[]; added: number } {
  const existing = parseBlock(existingLines);
  const staged = parseBlock(stagedLines);

  if (existing.sections.length === 0) {
    return {
      lines: [staged.heading, ...trimBlank(existing.preamble), ...stagedLines.slice(1)],
      added: staged.sections.flatMap(bullets).length,
    };
  }

  const known = new Set(existing.sections.flatMap(bullets).map(bulletKey));
  const additions = new Map<number, string[]>();
  const sourceLunch = lunchIndex(staged.sections);
  const existingLunch = lunchIndex(existing.sections);
  let added = 0;

  staged.sections.forEach((source, sourceIndex) => {
    const target = targetSection(
      sourceIndex,
      source,
      sourceLunch,
      existing.sections,
      existingLunch,
    );
    for (const body of bullets(source)) {
      const key = bulletKey(body);
      if (known.has(key)) continue;
      known.add(key);
      const pending = additions.get(target) ?? [];
      pending.push(`- ${body}`);
      additions.set(target, pending);
      added++;
    }
  });

  const lines = [staged.heading, ...existing.preamble];
  existing.sections.forEach((section, index) => {
    lines.push(section.label);
    const kept = trimBlank(section.lines.filter((line) => !/^-\s*$/.test(line)));
    lines.push(...kept, ...(additions.get(index) ?? []));
  });
  return { lines, added };
}

// Merge a staged, time-blocked daily log into the matching day in Daily Notes.
// A misspelled weekday still matches by M/D/YY. Existing schedules and manual
// bullets are preserved; staged bullets dedupe by URL (or normalized text).
export function mergeStagedDailyLog(note: string, staged: string): DailyImportResult {
  const stagedLines = trimBlank(staged.replace(/\r\n/g, "\n").trim().split("\n"));
  const date = dayKey(stagedLines[0] ?? "");
  if (!date) throw new Error("staged daily log has no '<Weekday> M/D/YY' heading");
  const stagedBlock = parseBlock(stagedLines);
  const stagedItems = stagedBlock.sections.flatMap(bullets);
  if (stagedItems.length === 0) throw new Error("staged daily log has no time-blocked items");

  const normalizedNote = note.replace(/\r\n/g, "\n");
  const noteLines = normalizedNote.split("\n");
  const start = noteLines.findIndex((line) => dayKey(line) === date);

  if (start < 0) {
    const base = normalizedNote.replace(/[\s\n]+$/, "");
    const text = `${base}${base ? "\n\n" : ""}${stagedLines.join("\n")}\n`;
    return {
      text,
      date,
      added: stagedItems.length,
      status: "appended",
    };
  }

  let end = start + 1;
  while (end < noteLines.length && dayKey(noteLines[end]) === null) end++;
  const merged = mergeExistingBlock(noteLines.slice(start, end), stagedLines);
  const prefix = noteLines.slice(0, start);
  const suffix = noteLines.slice(end);
  while (suffix.length && suffix[0].trim() === "") suffix.shift();

  const combined = [...prefix, ...trimBlank(merged.lines), "", ...suffix].join("\n");
  const text = combined.replace(/\n*$/, "\n");
  return {
    text,
    date,
    added: merged.added,
    status: text === normalizedNote ? "unchanged" : "updated",
  };
}
