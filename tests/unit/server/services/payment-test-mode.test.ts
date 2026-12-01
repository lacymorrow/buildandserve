import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-4890: a test-mode LemonSqueezy order must not buy real access.
 *
 * Policy is record-then-exclude, so these tests prove the exclusion half on
 * the database read path: the row exists, its status grants, its product ids
 * match, and it still hands out nothing on a production deployment.
 *
 * NODE_ENV is stubbed per test rather than for the file. Both directions are
 * load-bearing -- denying in production is the fix, and granting in
 * development is the only way a template buyer can test a paywall against a
 * LemonSqueezy test store.
 *
 * The fake db ignores `where` and returns every seeded row, the same
 * adversarial setup as payment-entitlement.test.ts: it proves the per-row
 * guard holds without help from the SQL filter.
 */

interface FakeRow {
  userId: string;
  orderId?: string | null;
  processorOrderId?: string | null;
  status: string;
  metadata?: string | null;
}

let rows: FakeRow[] = [];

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

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/server/providers", () => ({
  getEnabledProviders: () => [],
  getProvider: () => null,
  hasProvider: () => false,
  isProviderEnabled: () => false,
}));

const { PaymentService } = await import("@/server/services/payment-service");

const PREMIUM_VARIANT = "411883";
const USER = "user-1";

const testModeRow = (extra: Record<string, unknown> = {}): FakeRow => ({
  userId: USER,
  orderId: "12345",
  status: "completed",
  metadata: JSON.stringify({
    variant_id: PREMIUM_VARIANT,
    product_id: "55",
    order_identifier: "abc-def",
    test_mode: true,
    ...extra,
  }),
});

beforeEach(() => {
  rows = [];
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("a test-mode row grants nothing in production (LAC-4890)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
    rows = [testModeRow()];
  });

  it("hasUserPurchasedVariant refuses it", async () => {
    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });

  it("hasUserPurchasedProduct refuses it", async () => {
    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "55" })
    ).resolves.toBe(false);
  });

  // The buyer controls custom_data. Nesting a false flag in there must not
  // override the flag the signature-verified webhook recorded.
  it("ignores a forged test_mode inside custom_data", async () => {
    rows = [testModeRow({ custom_data: { test_mode: false } })];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });
});

describe("a test-mode row still grants outside production (LAC-4890)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "development");
    rows = [testModeRow()];
  });

  it("hasUserPurchasedVariant allows it", async () => {
    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(true);
  });
});

describe("rows with no recorded test_mode are unaffected in production (LAC-4890)", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
  });

  // Stripe, Polar, admin imports and every row written before LAC-4890 carry
  // no test_mode. Failing closed on absence would revoke access from all of
  // them, so absence has to mean "live".
  it("grants on a legacy row with no test_mode key", async () => {
    rows = [
      {
        userId: USER,
        status: "completed",
        metadata: JSON.stringify({ variant_id: PREMIUM_VARIANT }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(true);
  });

  it("grants on a row that records test_mode false", async () => {
    rows = [
      {
        userId: USER,
        status: "completed",
        metadata: JSON.stringify({ variant_id: PREMIUM_VARIANT, test_mode: false }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(true);
  });

  // A test-mode row must not poison a live one sitting next to it.
  it("grants when a live row sits alongside a test-mode row", async () => {
    rows = [
      testModeRow(),
      {
        userId: USER,
        orderId: "67890",
        status: "completed",
        metadata: JSON.stringify({ variant_id: PREMIUM_VARIANT }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(true);
  });
});

describe("legacy Lemon Squeezy rows keep granting without a provider", () => {
  beforeEach(() => {
    vi.stubEnv("NODE_ENV", "production");
  });

  const liveRow = (extra: Partial<FakeRow> = {}): FakeRow => ({
    userId: USER,
    orderId: "12345",
    status: "completed",
    metadata: JSON.stringify({ variant_id: PREMIUM_VARIANT, order_identifier: "abc-def" }),
    ...extra,
  });

  it("getUserPaymentStatus is true for a live row with no provider enabled", async () => {
    rows = [liveRow()];

    await expect(PaymentService.getUserPaymentStatus(USER)).resolves.toBe(true);
  });

  it("getUserPaymentStatus refuses a test-mode row in production", async () => {
    rows = [testModeRow()];

    await expect(PaymentService.getUserPaymentStatus(USER)).resolves.toBe(false);
  });

  it("getUserPaymentStatus refuses a refunded row", async () => {
    rows = [liveRow({ status: "refunded" })];

    await expect(PaymentService.getUserPaymentStatus(USER)).resolves.toBe(false);
  });

  it("findUserPaymentByOrderReference matches the canonical id and the receipt identifier", async () => {
    rows = [liveRow()];

    for (const orderReference of ["12345", "abc-def"]) {
      await expect(
        PaymentService.findUserPaymentByOrderReference({ userId: USER, orderReference })
      ).resolves.toMatchObject({ orderId: "12345" });
    }
    await expect(
      PaymentService.findUserPaymentByOrderReference({ userId: USER, orderReference: "nope" })
    ).resolves.toBeNull();
  });

  it("findUserPaymentByOrderReference refuses a test-mode row in production", async () => {
    rows = [testModeRow()];

    await expect(
      PaymentService.findUserPaymentByOrderReference({ userId: USER, orderReference: "abc-def" })
    ).resolves.toBeNull();
  });
});
