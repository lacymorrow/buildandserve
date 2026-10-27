/**
 * Guard against a whole users row coming back anywhere in the services layer
 * (LAC-4833). Background: `src/server/db/public-user-columns.ts`.
 *
 * The per-service tests cover the call sites that exist today. This one covers
 * the ones nobody has written yet: both shapes below are the shortest thing to
 * type, they read as harmless, and they select the password hash.
 */

import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";

const SERVICES_DIR = path.resolve(import.meta.dirname, "../../../../src/server/services");

/**
 * The two shapes that hand over every users column, and the files still
 * allowed to contain each.
 *
 * Both have shipped here. `user: true` is Drizzle's relational form; `user:
 * users` is the `db.select()` projection form, which is what reached Redis
 * through `getUserApiKeys` and survived this PR's first review pass in
 * `validateApiKey` (LAC-5526).
 *
 * No file is exempt from either shape. `project-service.ts` held the last
 * exemption until PR #434 (LAC-2359) merged.
 */
const WHOLE_USER_SHAPES = [
  {
    shape: "`user: true` relation",
    pattern: /\buser:\s*true\b/,
  },
  {
    shape: "`user: users` select projection",
    pattern: /\buser:\s*users\b/,
  },
] as const;

const serviceFiles = readdirSync(SERVICES_DIR, { recursive: true, encoding: "utf8" }).filter(
  (file) => file.endsWith(".ts") && !file.endsWith(".test.ts")
);

describe("no service selects a whole users row", () => {
  it("finds the services to scan", () => {
    // A broken path would make the scans below vacuously pass.
    expect(serviceFiles.length).toBeGreaterThan(10);
    expect(serviceFiles).toContain("team-service.ts");
  });

  describe.each(WHOLE_USER_SHAPES)("$shape", ({ pattern }) => {
    it.each(serviceFiles)("%s is clean", (file) => {
      const source = readFileSync(path.join(SERVICES_DIR, file), "utf8");

      expect(source).not.toMatch(pattern);
    });
  });
});
