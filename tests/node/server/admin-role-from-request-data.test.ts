import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `isAdmin` path 2 in `src/server/services/admin-service.ts` grants on
 * `role === "admin"`, with no `emailVerified` condition attached. So the
 * `role` column on a user row is admin, directly, and whoever can write it
 * decides who runs the install.
 *
 * LAC-5216 found one writer: `configureSetup`, a `"use server"` export in
 * `src/server/actions/setup/configure-setup.ts`. It took
 * `{ adminEmail, adminPassword, ... }` from the caller, validated the shape
 * with Zod and nothing else, and inserted a row with `role: "admin"` and
 * `emailVerified` stamped. No session check, no admin check, no feature gate,
 * not even the `assertFeatureEnabled` LAC-5095 added across the rest of the
 * actions directory. Its only existence check was per-email, so an existing
 * install was not protected either: any address without a row yet was free.
 *
 * It was latent rather than live. Nothing in `src/` imported it, so Next never
 * built it into the action graph and there was no action id to POST
 * (`grep -c configure-setup .next/server/server-reference-manifest.json`
 * returned 0 against a build that listed `server/actions/payments.ts` five
 * times). The exposure was that wiring any setup-wizard page to it would ship
 * an unauthenticated admin-creation endpoint on that same commit, and review
 * would not flag it, because the dangerous part was the absence of a check.
 *
 * It was deleted rather than hardened, for three reasons:
 *
 *  1. Nothing called it, and no UI, flag, route or test referenced it.
 *  2. It could not do what it claimed. Credentials auth runs through
 *     `payload.login` against Payload's own collection, which keeps its own
 *     hash. No login path reads `users.password`, so the scrypt hash this
 *     function wrote there was unreadable by design. The working part of the
 *     insert was the privilege, not the password.
 *  3. Both capabilities already exist elsewhere: `rbacService.createRole`
 *     owns role and permission seeding, and Payload's `registerFirstUser`
 *     owns first-admin bootstrapping with `overrideAccess`, which is the one
 *     place where "no session yet" is legitimately true.
 *
 * These tests read source text because importing a `"use server"` module to
 * prove a negative about code that is no longer there cannot tell "refused"
 * from "deleted", and deleted is the fix.
 */

const ROOT = join(__dirname, "..", "..", "..");

const readSource = (relativePath: string) =>
  readFileSync(join(ROOT, relativePath), "utf8").replace(/\r\n/g, "\n");

/** Source with block and line comments stripped, so prose cannot satisfy a test. */
const stripComments = (source: string) =>
  source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^[ \t]*\/\/.*$/gm, "");

/** Every .ts/.tsx file under src/, excluding tests. */
const sourceFiles = (): string[] => {
  const out: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(join(ROOT, dir), { withFileTypes: true })) {
      const rel = `${dir}/${entry.name}`;
      if (entry.isDirectory()) {
        walk(rel);
      } else if (/\.tsx?$/.test(entry.name) && !/\.test\.tsx?$/.test(entry.name)) {
        out.push(rel);
      }
    }
  };
  walk("src");
  return out;
};

describe("the deleted setup action", () => {
  it("is gone from disk, directory and all", () => {
    expect(existsSync(join(ROOT, "src/server/actions/setup/configure-setup.ts"))).toBe(false);
    expect(existsSync(join(ROOT, "src/server/actions/setup"))).toBe(false);
  });

  it("is gone by name from the whole source tree", () => {
    // A re-import is the shape the next setup-wizard task would reach for.
    const offenders = sourceFiles().filter((file) => readSource(file).includes("configureSetup"));
    expect(offenders).toEqual([]);
  });

  // A fork that dropped the registry (LAC-8213) has nothing to check.
  it.skipIf(!existsSync(join(ROOT, "registry.json")))(
    "left no reference behind in the shadcn registry",
    () => {
      // `registry.json` and the built `public/r/*.json` artifacts inline full
      // file text, so a deleted path can survive there and be reinstalled into
      // a downstream project long after it is gone from src/.
      const registryFiles = ["registry.json"].concat(
        readdirSync(join(ROOT, "public/r"))
          .filter((name) => name.endsWith(".json"))
          .map((name) => `public/r/${name}`)
      );

      const offenders = registryFiles.filter((file) => {
        const text = readSource(file);
        return text.includes("actions/setup") || text.includes("configureSetup");
      });
      expect(offenders).toEqual([]);
    }
  );
});

describe("the set of modules that may grant the admin role", () => {
  it("is empty, so any new writer fails this test", () => {
    // Scanned rather than asserted file by file: the risk is a *new* path
    // appearing somewhere reachable, and no per-file test catches a file
    // nobody thought to list. `role` is checked by `isAdmin` with no
    // `emailVerified` condition, so adding an entry here grants admin and
    // needs a reason the path cannot be reached without an admin session.
    const grantsAdminRole = /\brole:\s*["']admin["']/;
    const found = sourceFiles()
      .filter((file) => grantsAdminRole.test(stripComments(readSource(file))))
      .sort();

    expect(found).toEqual([]);
  });
});

describe("what the deletion was allowed to take with it", () => {
  it("left role and permission seeding with the service that owns it", () => {
    // `configureSetup` also seeded the `role`, `permission` and
    // `role_permission` tables. That was a duplicate: deleting it must not
    // have removed the only seeder.
    const rbac = stripComments(readSource("src/server/services/rbac.ts"));
    expect(rbac).toMatch(/\.insert\(\s*roles\s*\)/);
    expect(rbac).toMatch(/\.insert\(\s*rolePermissions\s*\)/);
  });

  it("left the admin check reading the role column, which is why this matters", () => {
    // If this assertion ever fails, the census above is measuring the wrong
    // column and needs rewriting against whatever replaced it.
    //
    // Matched as a pattern rather than a literal because LAC-5087 replaced the
    // single `findFirst` row with a fold over every row the email matches, so
    // the comparison moved from `user?.role` to a per-candidate predicate. What
    // this test is guarding did not move: path 2 still grants on the `role`
    // column alone, with no `emailVerified` condition attached.
    const adminService = stripComments(readSource("src/server/services/admin-service.ts"));
    expect(adminService).toMatch(/\.role === "admin"/);
  });
});
