import { afterEach, describe, expect, it } from "vitest";
import {
  parseRouteSpecs,
  pickProductionAlias,
  resolveProductionUrl,
} from "../../../scripts/smoke-prod";

/**
 * LAC-5144: production was reported down for a day because the alias was
 * guessed from the project name (`shipkit.vercel.app`, which belongs to a
 * different Vercel account) instead of read from Vercel (`shipkit-demo
 * .vercel.app`, which was serving 200 throughout).
 *
 * These lock in the two behaviours that keep that from recurring: the resolver
 * picks the alias a person would actually type, and it fails rather than
 * inventing a hostname.
 */

const savedEnv = { ...process.env };

afterEach(() => {
  process.env = { ...savedEnv };
});

function jsonResponse(body: unknown, status = 200) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response;
}

describe("pickProductionAlias", () => {
  it("prefers the assigned alias over Vercel's generated ones", () => {
    // Exactly what the API returns for lacymorrow/shipkit.
    expect(
      pickProductionAlias({
        alias: [
          "shipkit-demo.vercel.app",
          "shipkit-lacymorrows-projects.vercel.app",
          "shipkit-git-main-lacymorrows-projects.vercel.app",
        ],
        automaticAliases: [
          "shipkit-lacymorrows-projects.vercel.app",
          "shipkit-git-main-lacymorrows-projects.vercel.app",
        ],
      })
    ).toBe("shipkit-demo.vercel.app");
  });

  it("prefers a custom domain over any vercel.app alias", () => {
    expect(
      pickProductionAlias({
        alias: ["shipkit-www-lacymorrows-projects.vercel.app", "shipkit.io"],
        automaticAliases: ["shipkit-www-lacymorrows-projects.vercel.app"],
      })
    ).toBe("shipkit.io");
  });

  it("falls back to a generated alias when nothing was assigned", () => {
    expect(
      pickProductionAlias({
        alias: ["app-team.vercel.app"],
        automaticAliases: ["app-team.vercel.app"],
      })
    ).toBe("app-team.vercel.app");
  });

  it("returns undefined when there is no production alias", () => {
    expect(pickProductionAlias({})).toBeUndefined();
    expect(pickProductionAlias({ alias: [] })).toBeUndefined();
  });
});

describe("parseRouteSpecs", () => {
  it("defaults to the root route plus a 404 probe", () => {
    expect(parseRouteSpecs([])).toEqual([
      { path: "/", want: 200 },
      { path: "/nope-404-smoke", want: 404 },
    ]);
  });

  it("reads the `path=status` form and defaults a bare path to 200", () => {
    expect(parseRouteSpecs(["/", "/nope=404"])).toEqual([
      { path: "/", want: 200 },
      { path: "/nope", want: 404 },
    ]);
  });

  it("ignores flags and their values", () => {
    expect(parseRouteSpecs(["--url", "https://example.com", "/pricing"])).toEqual([
      { path: "/pricing", want: 200 },
    ]);
  });

  it("rejects a status code that is not one", () => {
    expect(() => parseRouteSpecs(["/x=abc"])).toThrow(/invalid status code/);
    expect(() => parseRouteSpecs(["/x=99"])).toThrow(/invalid status code/);
  });
});

describe("resolveProductionUrl", () => {
  it("takes --url ahead of everything else", async () => {
    process.env.PRODUCTION_URL = "https://ignored.example.com";
    const resolved = await resolveProductionUrl(["--url", "https://flag.example.com/"]);
    expect(resolved.url).toBe("https://flag.example.com");
    expect(resolved.source).toBe("--url");
  });

  it("takes PRODUCTION_URL when no flag is passed", async () => {
    process.env.PRODUCTION_URL = "https://env.example.com";
    const resolved = await resolveProductionUrl([]);
    expect(resolved.url).toBe("https://env.example.com");
    expect(resolved.source).toBe("$PRODUCTION_URL");
  });

  it("reads the alias from the Vercel API and reports the siblings", async () => {
    process.env.PRODUCTION_URL = undefined;
    delete process.env.PRODUCTION_URL;
    process.env.VERCEL_PROJECT_ID = "prj_test";
    process.env.VERCEL_ORG_ID = "team_test";
    process.env.VERCEL_TOKEN = "tok_test";

    const resolved = await resolveProductionUrl([], {
      fetch: async (input) => {
        expect(String(input)).toContain("prj_test");
        expect(String(input)).toContain("teamId=team_test");
        return jsonResponse({
          name: "shipkit",
          targets: {
            production: {
              alias: ["shipkit-demo.vercel.app", "shipkit-team.vercel.app"],
              automaticAliases: ["shipkit-team.vercel.app"],
            },
          },
        });
      },
    });

    expect(resolved.url).toBe("https://shipkit-demo.vercel.app");
    // The guessed host that started LAC-5144 must never come back from here.
    expect(resolved.url).not.toContain("//shipkit.vercel.app");
    expect(resolved.siblings).toEqual(["shipkit-team.vercel.app"]);
  });

  it("fails instead of guessing a hostname when the API rejects the token", async () => {
    delete process.env.PRODUCTION_URL;
    process.env.VERCEL_PROJECT_ID = "prj_test";
    process.env.VERCEL_TOKEN = "tok_bad";

    await expect(
      resolveProductionUrl([], { fetch: async () => jsonResponse({}, 403) })
    ).rejects.toThrow(/returned 403/);
  });

  it("fails instead of guessing when the project has no production alias", async () => {
    delete process.env.PRODUCTION_URL;
    process.env.VERCEL_PROJECT_ID = "prj_test";
    process.env.VERCEL_TOKEN = "tok_test";

    await expect(
      resolveProductionUrl([], {
        fetch: async () => jsonResponse({ name: "fresh", targets: {} }),
      })
    ).rejects.toThrow(/no production alias/);
  });

  it("names the three ways to supply a URL when no project is linked", async () => {
    delete process.env.PRODUCTION_URL;
    delete process.env.VERCEL_PROJECT_ID;
    // cwd has a .vercel/project.json in this repo, so point the lookup elsewhere.
    const cwd = process.cwd();
    try {
      process.chdir("/");
      await expect(resolveProductionUrl([])).rejects.toThrow(/PRODUCTION_URL/);
    } finally {
      process.chdir(cwd);
    }
  });
});
