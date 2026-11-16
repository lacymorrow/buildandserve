import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

/**
 * `auth()` accepted a `role?: UserRole` option whose enforcement branch was
 * commented out behind a `// TODO: RBAC`. Nothing in this repo passed it, so
 * there was no live bypass here, but shipkit is a template: a customer writing
 * `auth({ protect: true, role: "admin" })` got a silent pass for every
 * signed-in user and believed the route was gated. Authorization belongs to
 * `isAdmin()` and `RBACService`, called inside the route.
 *
 * This is a source assertion rather than a type assertion on purpose.
 * `AuthProps` is not exported and the option was type-only, so there is no
 * runtime witness to probe, and `tsconfig` excludes `tests/`, which would make
 * an `@ts-expect-error` here unchecked.
 *
 * The registry artifacts are checked too: `public/r/*.json` inline the full
 * text of the files they ship, so they are a second copy of this surface that
 * a `bun run build:registry` has to keep in step.
 */
const ROOT = process.cwd();
const AUTH_TS = join(ROOT, "src", "server", "auth.ts");
const REGISTRY_ARTIFACTS = ["auth.json", "clerk.json"].map((f) => join(ROOT, "public", "r", f));

const authSource = readFileSync(AUTH_TS, "utf8");

/** Body of `interface AuthProps { … }` in the given source text. */
const authPropsBody = (source: string) => {
  const match = /interface AuthProps\s*\{([^}]*)\}/.exec(source);
  expect(match, "interface AuthProps not found; this test needs updating").toBeTruthy();
  return match?.[1] ?? "";
};

describe("auth() advertises no role option", () => {
  it("AuthProps has no role member", () => {
    expect(authPropsBody(authSource)).not.toMatch(/\brole\s*\??\s*:/);
  });

  it("carries no commented-out role gate", () => {
    expect(authSource).not.toMatch(/TODO:\s*RBAC/);
    expect(authSource).not.toMatch(/user\?\.role/);
  });

  // A fork that dropped the registry (LAC-8213) has no artifacts to check.
  it.skipIf(!existsSync(join(ROOT, "registry.json"))).each(REGISTRY_ARTIFACTS)(
    "%s ships an auth.ts without the role option",
    (artifact) => {
      const files = (
        JSON.parse(readFileSync(artifact, "utf8")) as {
          files?: { path?: string; content?: string }[];
        }
      ).files;
      const inlined = files?.find((f) => f.path?.endsWith("src/server/auth.ts"))?.content;
      expect(inlined, `${artifact} no longer inlines src/server/auth.ts`).toBeTruthy();
      expect(authPropsBody(inlined ?? "")).not.toMatch(/\brole\s*\??\s*:/);
      expect(inlined).not.toMatch(/TODO:\s*RBAC/);
    }
  );
});
