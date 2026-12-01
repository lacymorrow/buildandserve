import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-4805 entitlement guards, in the tier that runs on every PR.
 *
 * The matching integration tests cover the same ground against real Postgres,
 * but that tier only fires on a push to main or a `ci:full` label. The gate
 * between a free account and paid content should not be verified only behind a
 * label, so the in-memory half is pinned here too.
 *
 * The fake db below deliberately IGNORES the `where` clause and hands back
 * every seeded row. That is the adversarial case: it proves the per-row
 * `grantsEntitlement` guard holds on its own, independent of the SQL status
 * filter. If someone later edits the query and drops the `inArray` filter,
 * these tests still fail closed.
 *
 * Both entitlement functions probe for the user first. The fake db answers
 * that probe from the same seeded rows, so any seeded row makes the user look
 * present; with no rows seeded the probe short-circuits to false, which is
 * also correct.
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
  // Hand the callback a db whose select().from().where() resolves to every
  // seeded row, whatever was asked for. `where()` returns a Promise that also
  // carries `limit()`, since these functions run a `.limit(1)` user-existence
  // probe before the query under test.
  safeDbExecute: async <T>(callback: (db: unknown) => Promise<T>, fallback: T): Promise<T> => {
    // A real Promise with `limit` hung off it: awaitable, chainable, and no
    // hand-rolled `then` property for the linter to object to.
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

// No provider is configured in the unit tier, so the provider fallbacks after
// the DB branch return false and the DB branch is what is under test.
vi.mock("@/server/providers", () => ({
  getEnabledProviders: () => [],
  getProvider: () => null,
  hasProvider: () => false,
  isProviderEnabled: () => false,
}));

const { PaymentService } = await import("@/server/services/payment-service");

const PREMIUM_VARIANT = "411883";
const USER = "user-1";

beforeEach(() => {
  rows = [];
});

describe("hasUserPurchasedVariant ignores status-blind and blob matches (LAC-4805)", () => {
  it("grants on a completed row whose trusted variant key matches", async () => {
    rows = [
      { userId: USER, status: "completed", metadata: JSON.stringify({ variant_id: 411883 }) },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(true);
  });

  it("does not grant when the variant appears only in attacker-supplied custom_data", async () => {
    rows = [
      {
        userId: USER,
        status: "completed",
        metadata: JSON.stringify({
          variant_id: "100",
          custom_data: { anything: PREMIUM_VARIANT },
        }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });

  it("does not grant when the variant appears only in a forged searchParams blob", async () => {
    // Exactly the shape the old checkout/success page wrote.
    rows = [
      {
        userId: USER,
        status: "completed",
        metadata: JSON.stringify({
          searchParams: { order_id: "x", variant_id: PREMIUM_VARIANT },
        }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });

  it.each(["refunded", "cancelled", "pending", "expired", "unpaid", "past_due", ""])(
    "does not grant on status %s even when the trusted key matches",
    async (status) => {
      rows = [{ userId: USER, status, metadata: JSON.stringify({ variant_id: PREMIUM_VARIANT }) }];

      await expect(
        PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
      ).resolves.toBe(false);
    }
  );

  it("does not grant on malformed metadata", async () => {
    rows = [{ userId: USER, status: "completed", metadata: "not-json" }];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });

  it("does not grant on an empty variant id, even against a row full of empty keys", async () => {
    rows = [{ userId: USER, status: "completed", metadata: JSON.stringify({ variant_id: "" }) }];

    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: "" })
    ).resolves.toBe(false);
  });
});

describe("hasUserPurchasedProduct is status-aware (LAC-4805)", () => {
  it("grants on a completed row whose trusted product key matches", async () => {
    rows = [{ userId: USER, status: "completed", metadata: JSON.stringify({ product_id: 55 }) }];

    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "55" })
    ).resolves.toBe(true);
  });

  it("does not grant on a refunded row", async () => {
    rows = [{ userId: USER, status: "refunded", metadata: JSON.stringify({ product_id: 55 }) }];

    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "55" })
    ).resolves.toBe(false);
  });

  it("does not match a substring of a product name", async () => {
    rows = [
      {
        userId: USER,
        status: "completed",
        metadata: JSON.stringify({ productName: "Shipkit Pro Bundle" }),
      },
    ];

    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "Pro Bundle" })
    ).resolves.toBe(false);
  });
});

describe("subscription invoice rows never grant entitlement (LAC-8761)", () => {
  // Shape written by handleSubscriptionPayment in the Lemon Squeezy webhook:
  // one `completed` row per invoice, keyed `<sub>-<invoice>`, with no
  // variant_id or product_id. The subscription row (`sub-<id>`) is the only
  // one that carries them, and cancel/expire flips that row. If an invoice row
  // ever gained a trusted id, a cancelled subscriber would keep access through
  // old invoices, so this pins the current shape.
  const invoiceRow: FakeRow = {
    userId: USER,
    orderId: "9001-5001",
    status: "completed",
    metadata: JSON.stringify({
      productName: "Subscription Payment",
      product_name: "Subscription Payment",
      subscription_id: 9001,
      invoice_id: "5001",
      webhook_event: "subscription_payment_success",
    }),
  };

  it("does not grant a variant from a completed invoice row", async () => {
    rows = [invoiceRow];
    // Probe values the row actually carries. A variant the row never mentions
    // (e.g. PREMIUM_VARIANT) would stay false even if the invoice keys were
    // trusted, so it could not catch the regression this test is named for.
    for (const variantId of ["9001", "5001", "Subscription Payment"]) {
      await expect(
        PaymentService.hasUserPurchasedVariant({ userId: USER, variantId })
      ).resolves.toBe(false);
    }
    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });

  it("does not grant a product from a completed invoice row, even by subscription id", async () => {
    rows = [invoiceRow];
    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "9001" })
    ).resolves.toBe(false);
    await expect(
      PaymentService.hasUserPurchasedProduct({ userId: USER, productId: "Subscription Payment" })
    ).resolves.toBe(false);
  });

  it("grants only via the cancelled-aware subscription row", async () => {
    const subVariant = JSON.stringify({ variant_id: 411883 });
    rows = [
      invoiceRow,
      { userId: USER, orderId: "sub-9001", status: "cancelled", metadata: subVariant },
    ];
    await expect(
      PaymentService.hasUserPurchasedVariant({ userId: USER, variantId: PREMIUM_VARIANT })
    ).resolves.toBe(false);
  });
});
