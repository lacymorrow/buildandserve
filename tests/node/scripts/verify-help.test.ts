import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `scripts/verify.sh -h` used to print its header with `sed -n 2,13p`, a hardcoded
 * line range that drifted one line past the comment block and printed `set -u` as
 * if it were documentation (LAC-4956, found while porting the script to other repos).
 *
 * A line count cannot survive an edit to the header it points at, so the fix reads
 * the comment block itself. This test is the thing that keeps it honest: it fails if
 * help ever prints a line of code again, or stops printing the usage line.
 */

const ROOT = path.resolve(__dirname, "../../..");

const help = () =>
  execFileSync("bash", [path.join(ROOT, "scripts/verify.sh"), "-h"], {
    encoding: "utf8",
    cwd: ROOT,
  });

describe("scripts/verify.sh -h", () => {
  it("prints the usage line", () => {
    expect(help()).toContain("Usage: scripts/verify.sh");
  });

  it("prints no code, only the header comment block", () => {
    for (const line of help().split("\n")) {
      expect(line).not.toMatch(/^set -/);
      expect(line).not.toMatch(/^[A-Z_]+=/);
    }
  });
});
