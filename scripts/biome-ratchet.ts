#!/usr/bin/env bun
/**
 * Biome warning ratchet (LAC-3830).
 *
 * Why: `biome lint .` reports ~530 warnings and 0 errors, so it exits 0 and the
 * `lint` gate accepts any number of new ones. The count went 509 -> 531 in a
 * month with nothing watching it. This freezes the per-rule counts in
 * `biome-baseline.json` and fails when one grows. Counts may drop freely; they
 * may never rise. No refactor, no rule promotion: the only defect being fixed
 * is that the number was allowed to grow.
 *
 * Usage:
 *   bun run lint:ratchet           # check against the baseline (the gate)
 *   bun run lint:ratchet --write   # record today's counts as the new baseline
 *
 * Exit codes:
 *   0  every rule is at or below its baseline
 *   1  a rule grew (a verdict on the code)
 *   3  the check could not run at all (missing baseline, biome did not produce
 *      readable output, output was truncated). Infrastructure trouble, not a
 *      verdict: never read a 3 as "the code is fine" or as "the code is broken".
 *
 * See docs/development/ci-local-verify.mdx#biome-warning-ratchet.
 */

import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

/** Well above the ~530 findings on main. Biome's own default is 20, which is the
 * trap this ticket was filed with: at the default you measure a slice and
 * undercount badly. We also assert nothing was dropped, below. */
const MAX_DIAGNOSTICS = 10_000;

export const BASELINE_FILE = "biome-baseline.json";

export interface Baseline {
  /**
   * Provenance, so a stale baseline is visible in the file rather than
   * inferred. The biome version earns its place because counts are specific to
   * it. A commit sha deliberately does not: it changed on every `--write` even
   * when no count moved, which is diff noise and a merge conflict between two
   * branches that agree, and `git log biome-baseline.json` already answers it.
   */
  generated?: { biome?: string; at?: string };
  /** Diagnostic category -> highest count allowed. Anything absent must be 0. */
  rules: Record<string, number>;
}

export interface Diagnostic {
  category: string;
  file: string;
}

/** One diagnostic as the `json` reporter emits it. Only these fields are read. */
interface BiomeDiagnostic {
  category?: string;
  location?: { path?: string };
}

interface BiomeReport {
  summary?: { diagnosticsNotPrinted?: number };
  diagnostics?: BiomeDiagnostic[];
}

export class MeasurementError extends Error {}

/** Parse the `--reporter=json` payload into flat (category, file) pairs. */
export function parseDiagnostics(stdout: string): Diagnostic[] {
  let report: BiomeReport;
  try {
    report = JSON.parse(stdout) as BiomeReport;
  } catch {
    const head = stdout.trim().slice(0, 300);
    throw new MeasurementError(
      `biome did not emit JSON. First 300 bytes of its output:\n${head || "(nothing)"}`
    );
  }
  if (!Array.isArray(report.diagnostics)) {
    throw new MeasurementError("biome's JSON had no `diagnostics` array.");
  }
  // Biome truncates silently once the cap is hit, which would make every rule
  // look like it shrank and would turn the ratchet into a rubber stamp.
  const dropped = report.summary?.diagnosticsNotPrinted ?? 0;
  if (dropped > 0) {
    throw new MeasurementError(
      `biome dropped ${dropped} diagnostics at --max-diagnostics=${MAX_DIAGNOSTICS}, ` +
        "so this run undercounts. Raise MAX_DIAGNOSTICS in scripts/biome-ratchet.ts."
    );
  }
  return report.diagnostics.map((diagnostic) => ({
    category: diagnostic.category ?? "unknown",
    file: diagnostic.location?.path ?? "(no file)",
  }));
}

export function countByRule(diagnostics: Diagnostic[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const { category } of diagnostics) {
    counts[category] = (counts[category] ?? 0) + 1;
  }
  return counts;
}

export interface RuleDelta {
  rule: string;
  baseline: number;
  current: number;
}

export interface Comparison {
  /** Rules above baseline. Non-empty means the gate fails. */
  regressions: RuleDelta[];
  /** Rules below baseline. Free improvements waiting to be recorded. */
  improvements: RuleDelta[];
  baselineTotal: number;
  currentTotal: number;
}

/**
 * A rule missing from the baseline is compared against 0, so a brand new rule
 * (or a biome upgrade that adds one) has to be recorded deliberately rather
 * than arriving pre-forgiven.
 */
export function compare(baseline: Baseline, current: Record<string, number>): Comparison {
  const regressions: RuleDelta[] = [];
  const improvements: RuleDelta[] = [];
  for (const rule of new Set([...Object.keys(baseline.rules), ...Object.keys(current)])) {
    const allowed = baseline.rules[rule] ?? 0;
    const now = current[rule] ?? 0;
    if (now > allowed) regressions.push({ rule, baseline: allowed, current: now });
    else if (now < allowed) improvements.push({ rule, baseline: allowed, current: now });
  }
  const sum = (counts: Record<string, number>) =>
    Object.values(counts).reduce((total, n) => total + n, 0);
  return {
    regressions: regressions.sort((a, b) => b.current - b.baseline - (a.current - a.baseline)),
    improvements: improvements.sort((a, b) => b.baseline - b.current - (a.baseline - a.current)),
    baselineTotal: sum(baseline.rules),
    currentTotal: sum(current),
  };
}

/**
 * Files holding a regressed rule, the ones this branch touched first. A count
 * alone ("286 -> 287") is useless when 286 of them are someone else's; the
 * branch's own files are almost always the answer.
 */
export function blameFiles(
  diagnostics: Diagnostic[],
  rule: string,
  changedFiles: Set<string>,
  limit = 10
): { file: string; count: number; changed: boolean }[] {
  const perFile = new Map<string, number>();
  for (const diagnostic of diagnostics) {
    if (diagnostic.category !== rule) continue;
    perFile.set(diagnostic.file, (perFile.get(diagnostic.file) ?? 0) + 1);
  }
  const rows = [...perFile].map(([file, count]) => ({
    file,
    count,
    changed: changedFiles.has(file),
  }));
  rows.sort((a, b) => Number(b.changed) - Number(a.changed) || b.count - a.count);
  const changedRows = rows.filter((row) => row.changed);
  // If the branch touched any of them, those are the whole answer: listing ten
  // untouched files underneath buries it.
  return (changedRows.length > 0 ? changedRows : rows).slice(0, limit);
}

function runBiome(root: string): string {
  const binary = [join(root, "node_modules/.bin/biome"), join(root, "node_modules/.bin/biome.cmd")]
    .filter((path) => existsSync(path))
    .at(0);
  if (!binary) {
    throw new MeasurementError(
      "no biome binary at node_modules/.bin/biome. Run `bun install` and try again."
    );
  }
  try {
    return execFileSync(
      binary,
      ["lint", `--max-diagnostics=${MAX_DIAGNOSTICS}`, "--reporter=json", "."],
      // Biome exits non-zero when it finds errors and writes the report to
      // stdout either way, so a non-zero exit is not a reason to stop reading.
      {
        cwd: root,
        encoding: "utf-8",
        maxBuffer: 256 * 1024 * 1024,
        stdio: ["ignore", "pipe", "ignore"],
      }
    );
  } catch (error) {
    const stdout = (error as { stdout?: string }).stdout;
    if (stdout) return stdout;
    throw new MeasurementError(`could not run biome: ${(error as Error).message}`);
  }
}

/**
 * Everything this branch touched: commits since `origin/main`, uncommitted
 * edits, and untracked files. The working tree has to be included, because the
 * common case is a finding you added seconds ago and have not committed; left
 * out, the blame list showed the ten busiest files in the repo and none of them
 * was yours.
 */
function changedFilesAgainstMain(root: string): Set<string> {
  const git = (args: string[]) => {
    try {
      return execFileSync("git", args, {
        cwd: root,
        encoding: "utf-8",
        stdio: ["ignore", "pipe", "ignore"],
      });
    } catch {
      // No origin/main, a shallow clone, or not a repo. Blame falls back to the
      // busiest files, which is a worse message but never a wrong verdict.
      return "";
    }
  };
  const base = git(["merge-base", "origin/main", "HEAD"]).trim();
  const lines = [
    // Two dots, not three: diff the base against the working tree, not HEAD.
    ...(base ? git(["diff", "--name-only", base]).split("\n") : []),
    ...git(["ls-files", "--others", "--exclude-standard"]).split("\n"),
  ];
  return new Set(lines.filter(Boolean));
}

function readBaseline(path: string): Baseline {
  const parsed = JSON.parse(readFileSync(path, "utf-8")) as Baseline;
  if (!parsed.rules || typeof parsed.rules !== "object") {
    throw new MeasurementError(`${BASELINE_FILE} has no \`rules\` object.`);
  }
  return parsed;
}

function writeBaseline(path: string, root: string, counts: Record<string, number>): void {
  const sorted = Object.fromEntries(Object.entries(counts).sort(([a], [b]) => a.localeCompare(b)));
  let version: string | undefined;
  try {
    version = execFileSync(join(root, "node_modules/.bin/biome"), ["--version"], {
      cwd: root,
      encoding: "utf-8",
      stdio: ["ignore", "pipe", "ignore"],
    })
      .trim()
      .replace("Version: ", "");
  } catch {
    // Provenance is a nicety; failing to read it must not fail the write.
    version = undefined;
  }
  const baseline: Baseline = {
    generated: { biome: version, at: new Date().toISOString().slice(0, 10) },
    rules: sorted,
  };
  writeFileSync(path, `${JSON.stringify(baseline, null, 2)}\n`);
}

export function main(argv: string[]): number {
  const write = argv.includes("--write");
  const root = execFileSync("git", ["rev-parse", "--show-toplevel"], { encoding: "utf-8" }).trim();
  const baselinePath = join(root, BASELINE_FILE);

  let counts: Record<string, number>;
  let diagnostics: Diagnostic[];
  try {
    diagnostics = parseDiagnostics(runBiome(root));
    counts = countByRule(diagnostics);
  } catch (error) {
    if (!(error instanceof MeasurementError)) throw error;
    console.error(`biome ratchet: COULD NOT MEASURE (not a verdict on the code)\n${error.message}`);
    return 3;
  }

  const total = Object.values(counts).reduce((sum, n) => sum + n, 0);

  if (write) {
    writeBaseline(baselinePath, root, counts);
    console.log(
      `biome ratchet: recorded ${total} findings across ${Object.keys(counts).length} rules in ${BASELINE_FILE}.`
    );
    console.log("Commit it with the change that moved the counts.");
    return 0;
  }

  if (!existsSync(baselinePath)) {
    console.error(
      "biome ratchet: COULD NOT MEASURE (not a verdict on the code)\n" +
        `${BASELINE_FILE} is missing, so there is nothing to compare ${total} findings against.\n` +
        "Create it with `bun run lint:ratchet --write` and commit it."
    );
    return 3;
  }

  let baseline: Baseline;
  try {
    baseline = readBaseline(baselinePath);
  } catch (error) {
    console.error(
      `biome ratchet: COULD NOT MEASURE (not a verdict on the code)\ncannot read ${BASELINE_FILE}: ${(error as Error).message}`
    );
    return 3;
  }

  const result = compare(baseline, counts);

  if (result.regressions.length > 0) {
    const changed = changedFilesAgainstMain(root);
    console.log(
      `biome ratchet: FAIL. ${result.regressions.length} rule(s) grew past the baseline ` +
        `(${result.baselineTotal} findings -> ${result.currentTotal}).\n`
    );
    for (const { rule, baseline: allowed, current } of result.regressions) {
      console.log(`  ${rule}: ${allowed} -> ${current} (+${current - allowed})`);
      for (const row of blameFiles(diagnostics, rule, changed)) {
        console.log(
          `      ${row.count}x ${row.file}${row.changed ? "  <- changed on this branch" : ""}`
        );
      }
    }
    console.log(
      "\nFix the new findings, or add a `// biome-ignore` with a reason on the line.\n" +
        "Raising the baseline is not the fix. If a rule genuinely has to grow, say why in the PR and run `bun run lint:ratchet --write`."
    );
    return 1;
  }

  console.log(
    `biome ratchet: pass. ${result.currentTotal} findings, baseline allows ${result.baselineTotal}.`
  );
  if (result.improvements.length > 0) {
    const fewer = result.baselineTotal - result.currentTotal;
    console.log(
      `${fewer} fewer than the baseline across ${result.improvements.length} rule(s). ` +
        "Run `bun run lint:ratchet --write` and commit, so the gain cannot be spent by the next branch:"
    );
    for (const { rule, baseline: allowed, current } of result.improvements.slice(0, 10)) {
      console.log(`  ${rule}: ${allowed} -> ${current}`);
    }
  }
  return 0;
}

// Only run when invoked directly, so the tests can import the pure helpers.
if (process.argv[1]?.includes("biome-ratchet")) {
  process.exit(main(process.argv.slice(2)));
}
