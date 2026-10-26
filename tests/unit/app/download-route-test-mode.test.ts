import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-4890: the download route's unauthenticated branch.
 *
 * `/api/download?email=…&orderId=…` is the link that ships in a purchase
 * email, so it takes no session: an email plus an order identifier is the
 * whole proof of purchase. That makes it the one entitlement read where a
 * test-mode order could hand out the premium zip to a stranger, because
 * anyone who can reach a test-mode checkout can mint a "paid" order.
 *
 * The session branch is covered by the payment-service guards; these tests
 * pin the email branch, where the order attributes come straight from the
 * LemonSqueezy API and never touch our database.
 */

const EMAIL = "buyer@example.com";
const ORDER_ID = "SHIPKIT-1234";

const getOrdersByEmail = vi.fn();
const getLatestReleaseFile = vi.fn();

vi.mock("next/server", () => {
  class MockNextResponse {
    constructor(
      public body: unknown,
      public init?: unknown
    ) {}
    static redirect(url: URL | string) {
      return { kind: "redirect" as const, url: String(url) };
    }
  }
  return { NextResponse: MockNextResponse, NextRequest: class {} };
});

vi.mock("@/lib/lemonsqueezy/lemonsqueezy", () => ({
  getOrdersByEmail: (...args: unknown[]) => getOrdersByEmail(...args),
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// No session: every test here exercises the email + orderId branch.
vi.mock("@/server/auth", () => ({ auth: async () => null }));

vi.mock("@/server/services/admin-service", () => ({ isAdmin: async () => false }));

vi.mock("@/server/services/github/github-download-service", () => ({
  getLatestReleaseFile: (...args: unknown[]) => getLatestReleaseFile(...args),
}));

vi.mock("@/server/services/payment-service", () => ({
  PaymentService: { hasUserPurchasedVariant: async () => false },
}));

const { GET } = await import("@/app/(app)/api/download/route");

const request = (params: Record<string, string>) =>
  ({
    nextUrl: { searchParams: new URLSearchParams(params) },
  }) as unknown as Parameters<typeof GET>[0];

const order = (attributes: Record<string, unknown>) => ({
  id: "1",
  attributes: { identifier: ORDER_ID, status: "paid", ...attributes },
});

const isDownload = (response: unknown): boolean =>
  typeof response === "object" && response !== null && !("kind" in response);

// The success path streams the file off disk, so it gets a real (tiny) one
// rather than a mocked node:fs.
const releaseFile = join(mkdtempSync(join(tmpdir(), "shipkit-download-")), "shipkit.zip");
writeFileSync(releaseFile, "zip");

beforeEach(() => {
  getOrdersByEmail.mockReset();
  getLatestReleaseFile.mockReset();
  getLatestReleaseFile.mockResolvedValue(releaseFile);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/download and test mode (LAC-4890)", () => {
  it("redirects a paid test-mode order in production instead of serving the zip", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getOrdersByEmail.mockResolvedValue([order({ test_mode: true })]);

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
    expect(getLatestReleaseFile).not.toHaveBeenCalled();
  });

  it("serves the zip for a paid live order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getOrdersByEmail.mockResolvedValue([order({ test_mode: false })]);

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
    expect(getLatestReleaseFile).toHaveBeenCalled();
  });

  // Local development against a LemonSqueezy test store has to be able to
  // download, or the paywall is untestable.
  it("serves the zip for a paid test-mode order outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    getOrdersByEmail.mockResolvedValue([order({ test_mode: true })]);

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
  });

  // Stripe, Polar and admin-imported orders carry no test_mode at all.
  it("serves the zip for a paid order with no test_mode field in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getOrdersByEmail.mockResolvedValue([order({})]);

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
  });

  it("still redirects an unpaid order", async () => {
    vi.stubEnv("NODE_ENV", "production");
    getOrdersByEmail.mockResolvedValue([order({ status: "pending", test_mode: false })]);

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
    expect(getLatestReleaseFile).not.toHaveBeenCalled();
  });
});
