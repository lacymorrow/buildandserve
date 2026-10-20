/**
 * Deployed-URL smoke test: does the live production alias actually serve the app?
 *
 * `scripts/smoke-test.ts` starts a local server and probes that. This probes the
 * real deployment over HTTPS, which is the one thing nothing else in this repo
 * checked: a green `bun run verify:pr` and a green Vercel *deployment* status
 * both report success while production is down (see
 * `docs/development/ci-local-verify.mdx`).
 *
 * Why it resolves the URL instead of taking one:
 *
 * LAC-5144 reported "production 500s on every route" against
 * `shipkit.vercel.app`. That host is not ours -- it belongs to a different
 * Vercel account, and its middleware is broken. Our production alias is
 * `shipkit-demo.vercel.app`, which was serving 200 the whole time. The URL had
 * been guessed from the project name, because it was recorded nowhere. So this
 * script refuses to guess: it asks Vercel which aliases the project actually
 * has, and exits 2 (not 1) if it cannot find out. A hostname you assumed is not
 * evidence about a deployment you own.
 *
 * Resolution order, reported on every run:
 *   1. `--url <url>` or `$PRODUCTION_URL`
 *   2. The Vercel API, using `$VERCEL_TOKEN` (or the local `vercel` CLI login)
 *      plus the project id from `.vercel/project.json` (or `$VERCEL_PROJECT_ID`
 *      and `$VERCEL_ORG_ID`).
 *   3. Give up loudly. Never a guessed hostname.
 *
 * Usage:
 *   bun run smoke:prod
 *   bun run smoke:prod -- --url https://shipkit-demo.vercel.app
 *   bun run smoke:prod -- / /pricing /nope-404=404
 *
 * Exit codes:
 *   0  every route matched
 *   1  a route did not match -- production is broken
 *   2  could not resolve the production URL -- a config problem, not an outage
 */

import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

export interface RouteSpec {
  path: string;
  want: number;
}

/** `/pricing` means expect 200, `/nope=404` means expect 404. Mirrors `scripts/verify.sh`. */
export function parseRouteSpecs(args: string[]): RouteSpec[] {
  const specs = args.filter((arg) => arg.startsWith("/"));
  if (specs.length === 0) {
    return [
      { path: "/", want: 200 },
      { path: "/nope-404-smoke", want: 404 },
    ];
  }
  return specs.map((spec) => {
    const separator = spec.indexOf("=");
    if (separator === -1) return { path: spec, want: 200 };
    const path = spec.slice(0, separator);
    const want = spec.slice(separator + 1);
    const parsed = Number(want);
    if (!Number.isInteger(parsed) || parsed < 100 || parsed > 599) {
      throw new Error(`Route spec "${spec}" has an invalid status code: ${want}`);
    }
    return { path, want: parsed };
  });
}

export interface ProductionTarget {
  alias?: string[];
  automaticAliases?: string[];
}

/**
 * The alias a person would actually type.
 *
 * Vercel hands back every production alias mixed together: custom domains, the
 * one someone assigned, and the `<project>-<team>.vercel.app` ones it generates
 * on its own. Prefer a custom domain, then an assigned alias, and only fall
 * back to a generated one, so the check follows the real front door.
 */
export function pickProductionAlias(target: ProductionTarget): string | undefined {
  const all = target.alias ?? [];
  if (all.length === 0) return undefined;
  const automatic = new Set(target.automaticAliases ?? []);
  const assigned = all.filter((alias) => !automatic.has(alias));
  const custom = assigned.filter((alias) => !alias.endsWith(".vercel.app"));
  return custom[0] ?? assigned[0] ?? all[0];
}

/** The `vercel` CLI's stored login, so a developer who ran `vercel login` needs no token. */
function readVercelCliToken(): string | undefined {
  const dataDirs = [
    process.env.XDG_DATA_HOME,
    join(homedir(), "Library", "Application Support"),
    join(homedir(), ".local", "share"),
  ].filter((dir): dir is string => !!dir);

  for (const dir of dataDirs) {
    try {
      const raw = readFileSync(join(dir, "com.vercel.cli", "auth.json"), "utf8");
      const token = (JSON.parse(raw) as { token?: string }).token;
      if (token) return token;
    } catch {
      // Next candidate. A missing or unreadable file just means "not this one".
    }
  }
  return undefined;
}

function readLinkedProject(): { projectId?: string; orgId?: string } {
  if (process.env.VERCEL_PROJECT_ID) {
    return { projectId: process.env.VERCEL_PROJECT_ID, orgId: process.env.VERCEL_ORG_ID };
  }
  try {
    const raw = readFileSync(join(process.cwd(), ".vercel", "project.json"), "utf8");
    return JSON.parse(raw) as { projectId?: string; orgId?: string };
  } catch {
    return {};
  }
}

export interface ResolveResult {
  url: string;
  /** How it was found, printed so the reader knows what was trusted. */
  source: string;
  /** Other production aliases, so a mismatch report can name the real ones. */
  siblings: string[];
}

export async function resolveProductionUrl(
  argv: string[],
  deps: { fetch?: typeof globalThis.fetch } = {}
): Promise<ResolveResult> {
  const doFetch = deps.fetch ?? globalThis.fetch;

  const flagIndex = argv.indexOf("--url");
  const explicit = flagIndex >= 0 ? argv[flagIndex + 1] : process.env.PRODUCTION_URL;
  if (explicit) {
    const source = flagIndex >= 0 ? "--url" : "$PRODUCTION_URL";
    return { url: explicit.replace(/\/$/, ""), source, siblings: [] };
  }

  const { projectId, orgId } = readLinkedProject();
  if (!projectId) {
    throw new Error(
      "No Vercel project is linked, so the production URL is unknown.\n" +
        "Fix with one of:\n" +
        "  - PRODUCTION_URL=https://your-app.example.com bun run smoke:prod\n" +
        "  - bun run smoke:prod -- --url https://your-app.example.com\n" +
        "  - vercel link   (writes .vercel/project.json)"
    );
  }

  const token = process.env.VERCEL_TOKEN ?? readVercelCliToken();
  if (!token) {
    throw new Error(
      "No Vercel credentials, so the production alias cannot be read.\n" +
        "Fix with `vercel login`, or set VERCEL_TOKEN, or pass PRODUCTION_URL."
    );
  }

  const query = orgId ? `?teamId=${encodeURIComponent(orgId)}` : "";
  const response = await doFetch(
    `https://api.vercel.com/v9/projects/${encodeURIComponent(projectId)}${query}`,
    { headers: { Authorization: `Bearer ${token}` } }
  );
  if (!response.ok) {
    throw new Error(
      `Vercel API returned ${response.status} for project ${projectId}. ` +
        "The token may be expired or scoped to another team."
    );
  }

  const project = (await response.json()) as {
    name?: string;
    targets?: { production?: ProductionTarget };
  };
  const target = project.targets?.production ?? {};
  const alias = pickProductionAlias(target);
  if (!alias) {
    throw new Error(
      `Vercel project "${project.name ?? projectId}" has no production alias yet. ` +
        "Deploy to production first, or pass PRODUCTION_URL."
    );
  }

  return {
    url: `https://${alias}`,
    source: `Vercel API (project "${project.name ?? projectId}")`,
    siblings: (target.alias ?? []).filter((other) => other !== alias),
  };
}

interface Probe extends RouteSpec {
  got: number | string;
  vercelError?: string;
  ok: boolean;
}

async function probe(baseUrl: string, spec: RouteSpec): Promise<Probe> {
  try {
    // `redirect: "manual"` on purpose: a production route that started
    // redirecting is a change worth failing on, not one to follow silently.
    const response = await fetch(`${baseUrl}${spec.path}`, {
      redirect: "manual",
      signal: AbortSignal.timeout(30_000),
      headers: { "user-agent": "shipkit-smoke-prod" },
    });
    return {
      ...spec,
      got: response.status,
      // The header that makes a platform-layer failure diagnosable at all.
      vercelError: response.headers.get("x-vercel-error") ?? undefined,
      ok: response.status === spec.want,
    };
  } catch (error) {
    return {
      ...spec,
      got: error instanceof Error ? error.message : "request failed",
      ok: false,
    };
  }
}

async function main(): Promise<number> {
  const argv = process.argv.slice(2);

  let resolved: ResolveResult;
  try {
    resolved = await resolveProductionUrl(argv);
  } catch (error) {
    console.error("## Production smoke INCOMPLETE: production URL unresolved\n");
    console.error(error instanceof Error ? error.message : String(error));
    console.error("\nNot a verdict on production. Nothing was checked.");
    return 2;
  }

  const specs = parseRouteSpecs(argv);
  console.log(`## Production smoke: ${resolved.url}`);
  console.log(`\nResolved from: ${resolved.source}`);
  if (resolved.siblings.length > 0) {
    console.log(`Other production aliases: ${resolved.siblings.join(", ")}`);
  }

  const probes = await Promise.all(specs.map((spec) => probe(resolved.url, spec)));

  console.log("\n| Route | Status | Result |");
  console.log("|---|---|---|");
  for (const result of probes) {
    const status = result.ok ? `${result.got}` : `${result.got} (want ${result.want})`;
    const note = result.vercelError ? ` \`x-vercel-error: ${result.vercelError}\`` : "";
    console.log(`| \`${result.path}\` | ${status}${note} | ${result.ok ? "pass" : "**FAIL**"} |`);
  }

  if (probes.every((result) => result.ok)) {
    console.log("\nResult: PASS. Production serves every route checked.");
    return 0;
  }

  console.log(`\nResult: FAIL. Production at ${resolved.url} is not serving correctly.`);
  if (probes.some((result) => result.vercelError)) {
    console.log(
      "An `x-vercel-error` means the platform failed before the app ran. " +
        "Check the Vercel runtime logs for this deployment, not the build log."
    );
  }
  return 1;
}

// Only run when invoked directly, so the tests can import the pure helpers.
if (process.argv[1]?.includes("smoke-prod")) {
  main().then(
    (code) => process.exit(code),
    (error) => {
      console.error(error);
      process.exit(1);
    }
  );
}
