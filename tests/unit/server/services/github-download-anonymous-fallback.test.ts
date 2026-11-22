/**
 * Regression tests for LAC-5206.
 *
 * GitHub rejects a bad credential outright instead of falling back to anonymous
 * access, so attaching a dead token makes a repo unreachable that would have
 * answered fine with no header at all:
 *
 *   curl -H 'Authorization: Bearer ghp_<revoked>' .../repos/<public>  -> 401
 *   curl                                          .../repos/<public>  -> 200
 *
 * The archive download attached `GITHUB_ACCESS_TOKEN` unconditionally at both
 * of its call sites, so a stale token took the ZIP path down even where the
 * credential was not needed. These fail if the anonymous retry is dropped from
 * either call site, and if a rejected credential is ever again hidden behind
 * the anonymous attempt's own status code.
 */

import { beforeEach, describe, expect, it, vi } from "vitest";

interface RecordedRequest {
  url: string;
  hasAuth: boolean;
}

const mocks = vi.hoisted(() => ({
  env: {
    NEXT_PUBLIC_FEATURE_GITHUB_API_ENABLED: true,
    GITHUB_ACCESS_TOKEN: "ghp_revoked_token_for_tests" as string | undefined,
  },
  requests: [] as { url: string; hasAuth: boolean }[],
  /** Status returned to an anonymous caller. 200 = public repo, 404 = private. */
  anonymousStatus: 200,
  /** Status returned to an authenticated caller. 401 = credential rejected. */
  authenticatedStatus: 401,
}));

vi.mock("@/env", () => ({ env: mocks.env }));

/** A response shaped for the service's `response.on` data/end handling. */
const githubResponse = (statusCode: number, body: unknown) => ({
  statusCode,
  statusMessage: statusCode === 200 ? "OK" : statusCode === 401 ? "Unauthorized" : "Not Found",
  headers: { "x-oauth-scopes": "repo" },
  on: (event: string, handler: (chunk?: string) => void) => {
    if (event === "data") handler(JSON.stringify(body));
    if (event === "end") handler();
  },
  // The 401 branch abandons the body and retries, so the socket is drained.
  resume: () => undefined,
});

vi.mock("node:https", () => ({
  default: {
    get: (
      url: string,
      options: { headers?: Record<string, string> },
      callback: (response: unknown) => void
    ) => {
      const hasAuth = Boolean(options?.headers?.Authorization);
      mocks.requests.push({ url, hasAuth });

      const statusCode = hasAuth ? mocks.authenticatedStatus : mocks.anonymousStatus;
      const body =
        statusCode === 200
          ? { full_name: "owner/repo" }
          : { message: statusCode === 401 ? "Bad credentials" : "Not Found" };

      callback(githubResponse(statusCode, body));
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

// Keep the success path out of the real filesystem and off a real stream.
vi.mock("node:fs", () => {
  const fs = { createWriteStream: vi.fn(() => ({ on: () => undefined })) };
  return { ...fs, default: fs };
});

vi.mock("node:stream/promises", () => {
  const streams = { pipeline: vi.fn().mockResolvedValue(undefined) };
  return { ...streams, default: streams };
});

const importService = async () => await import("@/server/services/github/github-download-service");

describe("archive download survives a rejected GITHUB_ACCESS_TOKEN (LAC-5206)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.resetModules();
    mocks.requests.length = 0;
    mocks.env.GITHUB_ACCESS_TOKEN = "ghp_revoked_token_for_tests";
    mocks.anonymousStatus = 200;
    mocks.authenticatedStatus = 401;
  });

  it("retries without the credential at both call sites when the repo is readable anonymously", async () => {
    const { getLatestReleaseFile } = await importService();

    // Drop the retry and this rejects: the probe's 401 throws before the
    // zipball URL is ever built.
    await expect(getLatestReleaseFile()).resolves.toContain("shipkit-main.zip");

    const pattern = mocks.requests.map((request: RecordedRequest) => request.hasAuth);
    expect(pattern).toEqual([true, false, true, false]);

    // The probe and the zipball each tried the credential, then went without it.
    const probes = mocks.requests.filter((r: RecordedRequest) => !r.url.includes("zipball"));
    const zipballs = mocks.requests.filter((r: RecordedRequest) => r.url.includes("zipball"));
    expect(probes.map((r: RecordedRequest) => r.hasAuth)).toEqual([true, false]);
    expect(zipballs.map((r: RecordedRequest) => r.hasAuth)).toEqual([true, false]);
  });

  it("still names the rejected credential when the repo is private, instead of reporting 404", async () => {
    // Shipkit's own configured delivery repo is private, so the anonymous retry
    // answers 404. Reporting that alone would read as "repo missing" and hide
    // the dead token that is the actual cause.
    mocks.anonymousStatus = 404;
    const { getLatestReleaseFile } = await importService();

    await expect(getLatestReleaseFile()).rejects.toThrow(/GITHUB_ACCESS_TOKEN/);
  });

  it("makes no second request when no credential is configured", async () => {
    mocks.env.GITHUB_ACCESS_TOKEN = undefined;
    mocks.anonymousStatus = 200;
    const { getLatestReleaseFile } = await importService();

    await expect(getLatestReleaseFile()).resolves.toContain("shipkit-main.zip");
    expect(mocks.requests.map((r: RecordedRequest) => r.hasAuth)).toEqual([false, false]);
  });

  it("does not drop the credential on a 403, which is also how GitHub rate-limits", async () => {
    // The anonymous rate limit (60/hr) is far below the authenticated one
    // (5000/hr), so retrying a throttled call without the token is worse.
    mocks.authenticatedStatus = 403;
    const { getLatestReleaseFile } = await importService();

    await expect(getLatestReleaseFile()).rejects.toThrow();
    expect(mocks.requests).toHaveLength(1);
    expect(mocks.requests[0]?.hasAuth).toBe(true);
  });
});
