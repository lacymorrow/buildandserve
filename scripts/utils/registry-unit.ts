import { execFileSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";

/**
 * The shadcn registry "unit": the nine paths that only make sense on a repo that
 * publishes `/r/*.json`. A downstream site never does, and the moment it deletes a
 * template page `registry.json` points at files that no longer exist (LAC-8213).
 *
 * Keep in sync with `REGISTRY_UNIT_PATHS` in lacymorrow/shipkit-cli (`src/registry-unit.ts`).
 * tests/node/scripts/registry-unit.test.ts fails if this list stops matching the repo,
 * and fails if a test reads `registry.json` or `public/r` without joining the list or
 * guarding on `existsSync("registry.json")`.
 *
 * Not in the unit on purpose: the `build:registry`, `registry:check`, `registry:closure`
 * and `registry:smoke` scripts in package.json. They dangle on a fork, but they only fail
 * if someone runs them, and stripping them would make package.json (which every upstream
 * sync touches) conflict on each merge. `bun run build:registry` on a fork is a no-op
 * error, not a CI failure.
 */
export const REGISTRY_UNIT_PATHS: readonly string[] = [
  "registry.json",
  "public/r",
  "scripts/registry-check.sh",
  "scripts/registry-closure.ts",
  "scripts/registry-smoke.sh",
  ".github/workflows/registry.yml",
  "docs/features/registry.mdx",
  "tests/node/scripts/registry-artifacts-match-source.test.ts",
  "tests/node/scripts/registry-api-routes-shipped.test.ts",
];

const git = (cwd: string, args: string[], allowFail = false): string => {
  try {
    return execFileSync("git", args, { cwd, encoding: "utf8", stdio: "pipe" });
  } catch (error) {
    if (allowFail) return "";
    throw error;
  }
};

/**
 * A repo is a registry source only while it still has `registry.json`. A downstream
 * that deleted the file has opted out, and that deletion is the signal we honor.
 */
export const isRegistrySource = (cwd: string): boolean => existsSync(join(cwd, "registry.json"));

/**
 * `git merge <ref>`, except a repo that is not a registry source never takes the
 * registry unit back. Without this, upstream edits to `registry.json` meet the
 * downstream's deletion as a modify/delete conflict, and upstream adds to `public/r`
 * land as new files.
 *
 * Registry sources (shipkit, shipkit-www) take the plain merge path, unchanged.
 * Any conflict outside the unit is left in place for a human, with the merge still open.
 */
export function mergeUpstream(cwd: string, ref: string): { stripped: boolean } {
  if (isRegistrySource(cwd)) {
    git(cwd, ["merge", ref]);
    return { stripped: false };
  }

  let mergeFailed: unknown;
  try {
    git(cwd, ["merge", "--no-commit", "--no-ff", ref]);
  } catch (error) {
    mergeFailed = error;
  }

  const merging = git(cwd, ["rev-parse", "-q", "--verify", "MERGE_HEAD"], true).trim() !== "";
  if (!merging) {
    // Already up to date, or the merge refused to start (dirty tree). Not ours to hide.
    if (mergeFailed) throw mergeFailed;
    return { stripped: false };
  }

  // -f: files the merge just added are staged, and plain `git rm` refuses those.
  git(cwd, ["rm", "-rqf", "--ignore-unmatch", "--", ...REGISTRY_UNIT_PATHS]);
  const unresolved = git(cwd, ["diff", "--name-only", "--diff-filter=U"]).trim();
  if (unresolved) {
    throw new Error(
      `Merge has conflicts outside the registry unit; resolve them and commit:\n${unresolved}`
    );
  }

  git(cwd, ["commit", "--no-edit"]);
  return { stripped: true };
}
