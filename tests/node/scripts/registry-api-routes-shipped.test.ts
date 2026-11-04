import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { routes } from "@/config/routes";

/**
 * A registry item that ships a component calling `fetch(routes.api.x)` must also ship the
 * route handler that answers it. `scripts/registry-closure.ts` cannot catch this: it follows
 * `import` edges, and a `fetch()` to a URL is not an import, so the handler is invisible to it.
 *
 * The gap is not theoretical. `@shipkit/dashboard` shipped `project-switcher.tsx`,
 * `projects/page.tsx`, `teams/page.tsx`, `team-switcher.tsx`, `project-dialog.tsx` and
 * `deployments-list.tsx` while shipping none of `/api/projects`, `/api/teams` or
 * `/api/deployments`, so `npx shadcn add @shipkit/dashboard` installed a dashboard whose
 * project and team switchers fetched 404s (LAC-5731). It also hid the membership gate that
 * [LAC-2359](https://github.com/lacymorrow/shipkit/pull/434) added to `/api/projects`: the
 * item shipped `project-service.ts` with `userHasAccessToTeam()` and no route to call it
 * from, so a consumer wiring their own handler had nothing to copy.
 *
 * Bones is deliberately not consulted here, unlike in `registry-closure.ts`. Bones ships no
 * `/api/*` business route handlers at all (only NextAuth, Better Auth, tRPC and health), so
 * every route named through `routes.api.*` has to come from this registry or from nowhere.
 * If Bones ever adopts one, this test will flag it and the fix is to teach it about Bones,
 * not to drop the assertion.
 */

const ROOT = path.resolve(__dirname, "../../..");
const APP_DIR = path.join(ROOT, "src/app");

interface RegistryItem {
  name: string;
  files?: { path: string }[];
  registryDependencies?: string[];
}

const items: RegistryItem[] = JSON.parse(
  readFileSync(path.join(ROOT, "registry.json"), "utf8")
).items;

const itemsByName = new Map(items.map((item) => [item.name, item]));

/** `routes.api` key chain (e.g. `payments.checkSubscription`) to the URL it resolves to. */
const apiUrlByKey = new Map<string, string>();
const flatten = (node: unknown, prefix: string) => {
  if (typeof node === "string") {
    apiUrlByKey.set(prefix, node);
    return;
  }
  // Dynamic routes are `(params) => string`; they carry no literal URL to resolve.
  if (!node || typeof node !== "object") return;
  for (const [key, value] of Object.entries(node)) {
    flatten(value, prefix ? `${prefix}.${key}` : key);
  }
};
flatten(routes.api, "");

/** Every route handler in the app, keyed by the URL path it serves (route groups dropped). */
const handlerByUrl = new Map<string, string>();
const collectHandlers = (dir: string) => {
  for (const entry of readdirSync(dir)) {
    const full = path.join(dir, entry);
    if (statSync(full).isDirectory()) {
      collectHandlers(full);
      continue;
    }
    if (entry !== "route.ts" && entry !== "route.tsx") continue;
    const segments = path
      .relative(APP_DIR, path.dirname(full))
      .split(path.sep)
      .filter((segment) => !(segment.startsWith("(") && segment.endsWith(")")));
    handlerByUrl.set(`/${segments.join("/")}`, path.relative(ROOT, full));
  }
};
collectHandlers(APP_DIR);

/** Files a consumer ends up with after installing `name`: its own plus every dependency's. */
const installClosure = (name: string, seen = new Set<string>()): Set<string> => {
  const files = new Set<string>();
  if (seen.has(name)) return files;
  seen.add(name);
  const item = itemsByName.get(name);
  if (!item) return files;
  for (const file of item.files ?? []) files.add(file.path);
  for (const dependency of item.registryDependencies ?? []) {
    if (!dependency.startsWith("@shipkit/")) continue;
    for (const file of installClosure(dependency.slice("@shipkit/".length), seen)) {
      files.add(file);
    }
  }
  return files;
};

interface ApiUse {
  item: string;
  key: string;
  url: string;
  handler: string | undefined;
  callers: string[];
}

const apiUses: ApiUse[] = [];
for (const item of items) {
  const own = (item.files ?? []).map((file) => file.path);
  const closure = installClosure(item.name);
  const callersByKey = new Map<string, string[]>();

  for (const file of own) {
    if (!/\.(ts|tsx)$/.test(file)) continue;
    const full = path.join(ROOT, file);
    if (!existsSync(full)) continue;
    const source = readFileSync(full, "utf8");
    for (const key of apiUrlByKey.keys()) {
      const reference = new RegExp(`routes\\.api\\.${key.replace(/\./g, "\\.")}\\b`);
      if (!reference.test(source)) continue;
      callersByKey.set(key, [...(callersByKey.get(key) ?? []), file]);
    }
  }

  for (const [key, callers] of callersByKey) {
    const url = apiUrlByKey.get(key) as string;
    const handler = handlerByUrl.get(url);
    apiUses.push({
      item: item.name,
      key,
      url,
      handler: handler && closure.has(handler) ? handler : undefined,
      callers,
    });
  }
}

describe("every registry item ships the API routes its files fetch", () => {
  /**
   * Backstop against a vacuous pass. If `routes.api` stops flattening, the app tree stops
   * yielding handlers, or no `routes.api.*` reference is ever matched, the assertion below
   * has nothing to check and goes green having verified nothing.
   */
  it("resolved the routes table, the handlers and the call sites", () => {
    expect(items.length).toBeGreaterThan(0);
    expect(apiUrlByKey.size).toBeGreaterThan(0);
    expect(handlerByUrl.size).toBeGreaterThan(0);
    expect(apiUses.length).toBeGreaterThan(0);
  });

  it("has no item fetching a route outside its install closure", () => {
    const missing = apiUses
      .filter((use) => !use.handler)
      .map(
        (use) =>
          `@shipkit/${use.item} fetches routes.api.${use.key} (${use.url}) from ` +
          `${use.callers.join(", ")} but does not ship ${
            handlerByUrl.get(use.url) ?? "any handler for that URL"
          }`
      )
      .sort();

    expect(missing).toEqual([]);
  });
});
