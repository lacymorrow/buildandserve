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
 * pin the email branch. It answers from `payment` rows written before the
 * Lemon Squeezy integration was removed (its API goes dark on 31 March 2027),
 * and the row's recorded `test_mode` is the only thing that keeps a test-card
 * order from buying the zip.
 */

const EMAIL = "buyer@example.com";
const ORDER_ID = "SHIPKIT-1234";

const USER = "user-1";
const VARIANT = "411883";

interface FakeRow {
  userId: string;
  orderId: string;
  status: string;
  metadata: string;
  processorOrderId?: string;
}

let rows: FakeRow[] = [];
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

// The fake db ignores `where` and returns every seeded row, so the per-row
// guards are what is under test.
vi.mock("@/server/db", () => ({
  db: {},
  safeDbExecute: async <T>(callback: (db: unknown) => Promise<T>, fallback: T): Promise<T> => {
    type Query = Promise<FakeRow[]> & { limit: () => Query };
    const query = (): Query => {
      const promise = Promise.resolve(rows) as Query;
      promise.limit = () => query();
      return promise;
    };
    const chain: Record<string, unknown> = {
      select: () => chain,
      from: () => chain,
      where: () => query(),
    };
    try {
      return await callback(chain);
    } catch {
      return fallback;
    }
  },
}));

vi.mock("@/server/providers", () => ({
  getEnabledProviders: () => [],
  getProvider: () => null,
  hasProvider: () => false,
  isProviderEnabled: () => false,
}));

vi.mock("@/server/services/user-identity", () => ({
  findUsersByEmail: async (email: string) => (email === EMAIL ? [{ id: USER }] : []),
}));

vi.mock("@/config/site-config", () => ({
  siteConfig: {
    url: "https://example.test",
    title: "Shipkit",
    store: { products: { shipkit: "411883" } },
  },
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

const { GET } = await import("@/app/(app)/api/download/route");

const request = (params: Record<string, string>) =>
  ({
    nextUrl: { searchParams: new URLSearchParams(params) },
  }) as unknown as Parameters<typeof GET>[0];

const order = (
  metadata: Record<string, unknown> = {},
  status = "completed",
  orderId = "12345"
): FakeRow => ({
  userId: USER,
  orderId,
  status,
  metadata: JSON.stringify({
    variant_id: VARIANT,
    order_identifier: ORDER_ID,
    ...metadata,
  }),
});

const isDownload = (response: unknown): boolean =>
  typeof response === "object" && response !== null && !("kind" in response);

// The success path streams the file off disk, so it gets a real (tiny) one
// rather than a mocked node:fs.
const releaseFile = join(mkdtempSync(join(tmpdir(), "shipkit-download-")), "shipkit.zip");
writeFileSync(releaseFile, "zip");

beforeEach(() => {
  rows = [];
  getLatestReleaseFile.mockReset();
  getLatestReleaseFile.mockResolvedValue(releaseFile);
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("GET /api/download and test mode (LAC-4890)", () => {
  it("redirects a paid test-mode order in production instead of serving the zip", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: true })];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
    expect(getLatestReleaseFile).not.toHaveBeenCalled();
  });

  it("serves the zip for a paid live order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false })];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
    expect(getLatestReleaseFile).toHaveBeenCalled();
  });

  // Local development against a Lemon Squeezy test row has to be able to
  // download, or the paywall is untestable.
  it("serves the zip for a paid test-mode order outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    rows = [order({ test_mode: true })];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
  });

  // Stripe, Polar and admin-imported orders carry no test_mode at all.
  it("serves the zip for a paid order with no test_mode field in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({})];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(true);
  });

  it("serves the zip when the receipt carries the canonical order id", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false })];

    const response = await GET(request({ email: EMAIL, orderId: "12345" }));

    expect(isDownload(response)).toBe(true);
  });

  // The numeric processor order id is sequential. Email + a guessed number
  // must not unlock; only the random identifier on the receipt does.
  it("redirects a receipt link that names only the numeric processor order id", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [
      { ...order({ test_mode: false }, "completed", "uuid-order-id"), processorOrderId: "5909715" },
    ];

    const response = await GET(request({ email: EMAIL, orderId: "5909715" }));

    expect(isDownload(response)).toBe(false);
  });

  it("redirects an order reference that names no row", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false })];

    const response = await GET(request({ email: EMAIL, orderId: "SHIPKIT-0000" }));

    expect(isDownload(response)).toBe(false);
  });

  it("redirects a paid order for a different product", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false, variant_id: "1" })];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
  });

  it("redirects an email that owns no account", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false })];

    const response = await GET(request({ email: "stranger@example.com", orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
  });

  it("still redirects an unpaid order", async () => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [order({ test_mode: false }, "pending")];

    const response = await GET(request({ email: EMAIL, orderId: ORDER_ID }));

    expect(isDownload(response)).toBe(false);
    expect(getLatestReleaseFile).not.toHaveBeenCalled();
  });
});
