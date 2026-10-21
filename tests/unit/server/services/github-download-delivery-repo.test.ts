/**
 * Regression tests for LAC-5299.
 *
 * The buyer's archive download read `siteConfig.repo`, the PUBLIC marketing
 * repo, for both its token permission probe and its zipball URL. A buyer who
 * paid got the free starter's source, or a 404.
 *
 * These assert on the URLs handed to `https.get`, so they fail if either call
 * site is pointed back at the public repo.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_token_for_tests",
  },
  get: vi.fn(),
  requestedUrls: [] as string[],
}));

vi.mock("@/env", () => ({ env: mocks.env }));

/**
 * A GitHub response with a JSON body, shaped for the service's `response.on`
 * data/end handling.
 */
const jsonResponse = (statusCode: number, body: unknown) => ({
  statusCode,
  statusMessage: statusCode === 200 ? "OK" : "Not Found",
  headers: { "x-oauth-scopes": "repo" },
  on: (event: string, handler: (chunk?: string) => void) => {
    if (event === "data") handler(JSON.stringify(body));
    if (event === "end") handler();
  },
});

vi.mock("node:https", () => ({
  default: {
    get: (url: string, _options: unknown, callback: (response: unknown) => void) => {
      mocks.requestedUrls.push(url);
      // First call is the token permission probe and must succeed, or the
      // service throws before it ever builds the zipball URL. The second is the
      // zipball itself; a 404 keeps this test out of the stream and zip paths
      // while still proving which URL was requested.
      const isProbe = mocks.requestedUrls.length === 1;
      callback(
        isProbe
          ? jsonResponse(200, { full_name: "lacymorrow/shipkit", private: true })
          : jsonResponse(404, { message: "Not Found" })
      );
      return { on: () => undefined };
    },
  },
}));

// No cached metadata and no cached archive, so the service always downloads.
vi.mock("node:fs/promises", () => {
  const fs = {
    mkdir: vi.fn().mockResolvedValue(undefined),
    readFile: vi.fn().mockRejectedValue(new Error("ENOENT")),
    stat: vi.fn().mockRejectedValue(new Error("ENOENT")),
    writeFile: vi.fn().mockResolvedValue(undefined),
  };
  return { ...fs, default: fs };
});

describe("GitHub archive download resolves to the delivery repo (LAC-5299)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.requestedUrls.length = 0;
  });

  it("probes token permissions and fetches the zipball from the delivery repo", async () => {
    const { getLatestReleaseFile } =
      await import("@/server/services/github/github-download-service");

    // The zipball is mocked as a 404, so the download rejects. The URLs it
    // asked for are the point of the test.
    await expect(getLatestReleaseFile()).rejects.toThrow();

    expect(mocks.requestedUrls[0]).toBe("https://api.github.com/repos/lacymorrow/shipkit");
    expect(mocks.requestedUrls[1]).toBe(
      "https://api.github.com/repos/lacymorrow/shipkit/zipball/main"
    );
    for (const url of mocks.requestedUrls) {
      expect(url).not.toContain("shipkit-io");
      expect(url).not.toContain("bones");
    }
  });
});
