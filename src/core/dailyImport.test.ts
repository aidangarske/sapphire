import { describe, expect, it } from "bun:test";
import { mergeStagedDailyLog } from "./dailyImport.ts";

const STAGED = `Wednesday 9/2/26
8-10
- Merge thing https://github.com/example/repo/pull/1
10-1130
- Review thing https://github.com/example/repo/pull/2
1130-12
- lunch
12-2
- Write docs
2-430
- Finish tests
`;

describe("mergeStagedDailyLog", () => {
  it("appends a day that is not present", () => {
    const result = mergeStagedDailyLog("# Daily Notes\n", STAGED);
    expect(result.status).toBe("appended");
    expect(result.added).toBe(5);
    expect(result.text).toContain("\n\nWednesday 9/2/26\n8-10\n");
  });

  it("fills a broad, blank schedule and fixes a misspelled weekday", () => {
    const note = `# Daily Notes

Wednsedsay 9/2/26
7-12
-
12-1230
- lunch
1230-430
`;
    const result = mergeStagedDailyLog(note, STAGED);
    expect(result.status).toBe("updated");
    expect(result.added).toBe(4);
    expect(result.text).toContain("Wednesday 9/2/26\n7-12\n- Merge thing");
    expect(result.text).toContain("12-1230\n- lunch\n1230-430\n- Write docs\n- Finish tests");
    expect(result.text).not.toContain("8-10");
    expect(result.text).not.toContain("- \n");
  });

  it("preserves manual bullets and dedupes staged items by URL", () => {
    const note = `Tuesday 9/1/26
8-430
- Earlier day

Wednesday 9/2/26
8-10
- My own note
- Old wording https://github.com/example/repo/pull/1
1130-12
- lunch
12-430
`;
    const result = mergeStagedDailyLog(note, STAGED);
    expect(result.text).toContain("- My own note");
    expect(result.text.match(/github\.com\/example\/repo\/pull\/1/g)).toHaveLength(1);
    expect(result.text).toContain("- Review thing https://github.com/example/repo/pull/2");
    expect(result.text).toContain("Tuesday 9/1/26\n8-430\n- Earlier day");
  });

  it("preserves a day note that has no time ranges", () => {
    const note = "Wednesday 9/2/26\nout sick, worked briefly in the evening\n";
    const result = mergeStagedDailyLog(note, STAGED);
    expect(result.text).toContain("out sick, worked briefly in the evening");
    expect(result.text).toContain("8-10\n- Merge thing");
  });

  it("is idempotent", () => {
    const first = mergeStagedDailyLog("# Daily Notes\n", STAGED);
    const second = mergeStagedDailyLog(first.text, STAGED);
    expect(second.status).toBe("unchanged");
    expect(second.added).toBe(0);
    expect(second.text).toBe(first.text);
  });

  it("rejects a staging file without a date heading", () => {
    expect(() => mergeStagedDailyLog("# Daily Notes\n", "8-10\n- work\n")).toThrow(
      "staged daily log",
    );
  });

  it("rejects a staging file without time-blocked items", () => {
    expect(() => mergeStagedDailyLog("# Daily Notes\n", "Wednesday 9/2/26\n")).toThrow(
      "time-blocked items",
    );
  });
});
