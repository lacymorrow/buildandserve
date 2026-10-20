import { describe, expect, it } from "vitest";
import {
  type Baseline,
  blameFiles,
  compare,
  countByRule,
  type Diagnostic,
  MeasurementError,
  parseDiagnostics,
} from "../../../scripts/biome-ratchet";

/**
 * LAC-3830: `biome lint .` reports only warnings, so it exits 0 and the lint
 * gate accepted any number of new ones. The count drifted 509 -> 531 in a
 * month. These lock in the three ways a ratchet can quietly stop ratcheting:
 * a truncated measurement, a rule that is new since the baseline, and a count
 * that grows while the total happens to fall.
 */

const baseline = (rules: Record<string, number>): Baseline => ({ rules });

function report(diagnostics: { category: string; path: string }[], diagnosticsNotPrinted = 0) {
  return JSON.stringify({
    summary: { diagnosticsNotPrinted },
    diagnostics: diagnostics.map((d) => ({ category: d.category, location: { path: d.path } })),
  });
}

describe("parseDiagnostics", () => {
  it("flattens the json reporter's shape to category and file", () => {
    expect(
      parseDiagnostics(report([{ category: "lint/suspicious/noExplicitAny", path: "src/a.ts" }]))
    ).toEqual([{ category: "lint/suspicious/noExplicitAny", file: "src/a.ts" }]);
  });

  it("refuses a truncated run rather than reporting fewer findings", () => {
    // Biome's default cap is 20 diagnostics and it drops the rest silently.
    // Trusting a truncated run would read as a repo-wide improvement and let
    // every rule's baseline be rewritten downward on the next --write.
    expect(() => parseDiagnostics(report([], 400))).toThrow(MeasurementError);
    expect(() => parseDiagnostics(report([], 400))).toThrow(/undercounts/);
  });

  it("reports non-json output as unmeasurable instead of zero findings", () => {
    expect(() => parseDiagnostics("Checked 1199 files in 463ms. No fixes applied.")).toThrow(
      MeasurementError
    );
    expect(() => parseDiagnostics("{}")).toThrow(/no `diagnostics` array/);
  });

  it("survives a diagnostic with no category or location", () => {
    expect(parseDiagnostics(JSON.stringify({ diagnostics: [{}] }))).toEqual([
      { category: "unknown", file: "(no file)" },
    ]);
  });
});

describe("countByRule", () => {
  it("counts per category", () => {
    const diagnostics: Diagnostic[] = [
      { category: "lint/style/useConst", file: "src/a.ts" },
      { category: "lint/style/useConst", file: "src/b.ts" },
      { category: "lint/performance/noImgElement", file: "src/a.ts" },
    ];
    expect(countByRule(diagnostics)).toEqual({
      "lint/style/useConst": 2,
      "lint/performance/noImgElement": 1,
    });
  });
});

describe("compare", () => {
  it("passes when every rule is at its baseline", () => {
    expect(
      compare(baseline({ "lint/style/useConst": 20 }), { "lint/style/useConst": 20 })
    ).toMatchObject({ regressions: [], improvements: [] });
  });

  it("fails the rule that grew even when the total fell", () => {
    // The whole point of per-rule counts. A branch that deletes 50 `any`s and
    // adds one `<img>` must still be told about the `<img>`.
    const result = compare(
      baseline({ "lint/suspicious/noExplicitAny": 286, "lint/performance/noImgElement": 12 }),
      { "lint/suspicious/noExplicitAny": 236, "lint/performance/noImgElement": 13 }
    );
    expect(result.regressions).toEqual([
      { rule: "lint/performance/noImgElement", baseline: 12, current: 13 },
    ]);
    expect(result.currentTotal).toBeLessThan(result.baselineTotal);
  });

  it("treats a rule missing from the baseline as zero", () => {
    // A biome upgrade that adds a rule, or a rule nobody has violated yet,
    // must not arrive pre-forgiven.
    expect(compare(baseline({}), { "lint/a11y/noSvgWithoutTitle": 1 }).regressions).toEqual([
      { rule: "lint/a11y/noSvgWithoutTitle", baseline: 0, current: 1 },
    ]);
  });

  it("reports a rule that dropped to zero as an improvement, not a regression", () => {
    const result = compare(baseline({ "lint/style/useConst": 20 }), {});
    expect(result.regressions).toEqual([]);
    expect(result.improvements).toEqual([
      { rule: "lint/style/useConst", baseline: 20, current: 0 },
    ]);
  });

  it("orders regressions by how much they grew", () => {
    const result = compare(baseline({ a: 0, b: 0 }), { a: 1, b: 5 });
    expect(result.regressions.map((r) => r.rule)).toEqual(["b", "a"]);
  });
});

describe("blameFiles", () => {
  const diagnostics: Diagnostic[] = [
    { category: "lint/suspicious/noExplicitAny", file: "src/huge.ts" },
    { category: "lint/suspicious/noExplicitAny", file: "src/huge.ts" },
    { category: "lint/suspicious/noExplicitAny", file: "src/huge.ts" },
    { category: "lint/suspicious/noExplicitAny", file: "src/mine.ts" },
    { category: "lint/style/useConst", file: "src/other.ts" },
  ];

  it("lists only the branch's own files when it touched any", () => {
    // Listing the ten busiest files in the repo under a +1 is noise: the one
    // file the author just edited is the answer.
    expect(
      blameFiles(diagnostics, "lint/suspicious/noExplicitAny", new Set(["src/mine.ts"]))
    ).toEqual([{ file: "src/mine.ts", count: 1, changed: true }]);
  });

  it("falls back to the busiest files when the branch touched none of them", () => {
    const rows = blameFiles(diagnostics, "lint/suspicious/noExplicitAny", new Set());
    expect(rows[0]).toEqual({ file: "src/huge.ts", count: 3, changed: false });
    expect(rows).toHaveLength(2);
  });

  it("ignores other rules' diagnostics", () => {
    expect(blameFiles(diagnostics, "lint/style/useConst", new Set())).toEqual([
      { file: "src/other.ts", count: 1, changed: false },
    ]);
  });

  it("caps the list", () => {
    const many = Array.from({ length: 30 }, (_, i) => ({
      category: "lint/style/useConst",
      file: `src/f${i}.ts`,
    }));
    expect(blameFiles(many, "lint/style/useConst", new Set())).toHaveLength(10);
  });
});
