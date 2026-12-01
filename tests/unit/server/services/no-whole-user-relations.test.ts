/**
 * Guard against a whole users row coming back anywhere that reads one
 * (LAC-4833, LAC-5138). Background: `src/server/db/public-user-columns.ts`.
 *
 * The per-service tests cover the call sites that exist today. This one covers
 * the ones nobody has written yet: every shape below is the shortest thing to
 * type, reads as harmless, and selects the password hash.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SRC_DIR = path.resolve(import.meta.dirname, "../../../../src");

/**
 * The roots to scan, repo-relative.
 *
 * `services` was the whole scan until LAC-5138, which found the raw-select
 * form in a route handler (`src/app`) instead. A leak does not care which
 * directory it is written in, so the scan follows the shapes, not the layer:
 * route handlers, server actions and payment providers all read users rows and
 * all serialize them somewhere.
 */
const SCAN_ROOTS = ["app", "server/actions", "server/providers", "server/services"] as const;

/**
 * Every shape that hands over all of a users row.
 *
 * All three have shipped here:
 *
 * - `user: true` is Drizzle's relational form, which is how
 *   `projects-list.tsx` serialized a password hash into the RSC payload of a
 *   `"use client"` component (LAC-2359, PR #434).
 * - `user: users` is the `db.select()` projection form, which is what reached
 *   Redis through `getUserApiKeys` (LAC-5526).
 * - `select().from(users)` is the raw form, which served every password hash
 *   and every live OAuth token to the admin drawer (LAC-5138).
 *
 * There are no exemptions. `project-service.ts` held the last one until
 * PR #434 merged.
 */
const WHOLE_USER_SHAPES = [
  {
    shape: "`user: true` relation",
    pattern: /\buser:\s*true\b/,
    fix: "list the columns, e.g. PUBLIC_USER_COLUMNS from @/server/db/public-user-columns",
  },
  {
    shape: "`user: users` select projection",
    pattern: /\buser:\s*users\b/,
    fix: "list the columns, e.g. publicUserSelect from @/server/db/public-user-columns",
  },
  {
    shape: "`select().from(users)` raw select",
    // `.select()` with no argument means every column. Newlines between the
    // calls are the formatter's doing, so \s* spans them.
    pattern: /\.select\(\s*\)\s*\n?\s*\.from\(\s*users\s*\)/,
    fix: "pass a projection to select(), e.g. .select(publicUserSelect)",
  },
] as const;

const sourceFiles = SCAN_ROOTS.flatMap((root) =>
  readdirSync(path.join(SRC_DIR, root), { recursive: true, encoding: "utf8" })
    .filter((file) => /\.tsx?$/.test(file) && !/\.test\.tsx?$/.test(file))
    .map((file) => path.join(root, file))
);

describe("nothing selects a whole users row", () => {
  it("finds the files to scan", () => {
    // A broken path would make the scans below vacuously pass.
    expect(sourceFiles.length).toBeGreaterThan(100);
    expect(sourceFiles).toContain(path.join("server/services", "team-service.ts"));
    expect(sourceFiles).toContain(path.join("app", "(app)/api/admin/users/[userId]/route.ts"));
  });

  it.each(WHOLE_USER_SHAPES)("no file contains a $shape", ({ pattern, fix }) => {
    const offenders = sourceFiles.filter((file) =>
      pattern.test(readFileSync(path.join(SRC_DIR, file), "utf8"))
    );

    // Named rather than counted: the failure should say which file to open.
    expect(offenders, `selects every users column -- ${fix}`).toEqual([]);
  });
});
