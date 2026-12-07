import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * `upsertCustomer` pushes its whole idempotency contract into one Postgres
 * statement: `ON CONFLICT (provider, provider_customer_id) DO UPDATE` with
 * LEAST / GREATEST / COALESCE in the SET list. There is no branching in
 * TypeScript to test, so the fake db below *interprets* that statement instead
 * of merely recording it: it keeps rows in a Map keyed the way the unique index
 * keys them, and applies the conflict resolution the way Postgres would.
 *
 * That is what makes "repeat event updates rather than duplicates" a real
 * assertion here. The SQL expressions themselves are re-verified against a live
 * Postgres in the webhook replay recorded on LAC-5988.
 *
 * tests/setup.ts globally stubs safeDbExecute to return its default value, so a
 * file-level vi.mock of "@/server/db" is required for the write path to run at
 * all.
 */
const mocks = vi.hoisted(() => ({
  rows: new Map<string, any>(),
  nextId: { value: 1 },
  dbAvailable: { value: true },
  insertThrows: { value: null as Error | null },
}));

const keyOf = (row: any) => `${row.provider}::${row.providerCustomerId}`;

/** Postgres LEAST/GREATEST ignore NULL arguments; only all-NULL yields NULL. */
const least = (a: Date | null, b: Date | null) => (a && b ? (a <= b ? a : b) : (a ?? b ?? null));
const greatest = (a: Date | null, b: Date | null) => (a && b ? (a >= b ? a : b) : (a ?? b ?? null));

vi.mock("@/server/db", () => {
  const insert = () => ({
    values: (incoming: any) => {
      if (mocks.insertThrows.value) throw mocks.insertThrows.value;
      const chain = {
        onConflictDoUpdate: () => chain,
        returning: () => {
          const key = keyOf(incoming);
          const stored = mocks.rows.get(key);

          if (!stored) {
            const created = {
              id: mocks.nextId.value++,
              ...incoming,
              createdAt: new Date("2026-01-01T00:00:00Z"),
              updatedAt: null,
            };
            mocks.rows.set(key, created);
            return Promise.resolve([created]);
          }

          // Mirrors the SET list in upsertCustomer, expression for expression.
          const merged = {
            ...stored,
            firstPaidAt: least(stored.firstPaidAt ?? null, incoming.firstPaidAt ?? null),
            lastPaidAt: greatest(stored.lastPaidAt ?? null, incoming.lastPaidAt ?? null),
            email: incoming.email ?? stored.email,
            product: incoming.product ?? stored.product,
            plan: incoming.plan ?? stored.plan,
            status: incoming.status ?? stored.status,
            // Reversed on purpose: stored value wins.
            sourceApp: stored.sourceApp ?? incoming.sourceApp,
            updatedAt: new Date(),
          };
          mocks.rows.set(key, merged);
          return Promise.resolve([merged]);
        },
      };
      return chain;
    },
  });

  return {
    db: undefined,
    isDatabaseInitialized: async () => mocks.dbAvailable.value,
    safeDbExecute: async (callback: (db: any) => any, defaultValue: any) => {
      if (!mocks.dbAvailable.value) return defaultValue;
      try {
        return await callback({ insert });
      } catch {
        // The real safeDbExecute logs and returns the default rather than
        // rethrowing. A test that let the error escape would prove nothing
        // about the handler's 200.
        return defaultValue;
      }
    },
  };
});

vi.mock("@/server/providers", () => ({
  getEnabledProviders: () => [],
  getProvider: () => undefined,
  hasProvider: () => false,
  isProviderEnabled: () => false,
}));

const { PaymentService } = await import("@/server/services/payment-service");
const { siteConfig } = await import("@/config/site-config");

beforeEach(() => {
  mocks.rows.clear();
  mocks.nextId.value = 1;
  mocks.dbAvailable.value = true;
  mocks.insertThrows.value = null;
  vi.clearAllMocks();
});

describe("PaymentService.upsertCustomer", () => {
  it("inserts a new customer and lowercases the email", async () => {
    const row = await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: 12345,
      email: "  Buyer@Example.COM ",
      product: "Shipkit",
      plan: "Pro Monthly",
      status: "paid",
      paidAt: "2026-10-20T10:00:00Z",
    });

    expect(row).not.toBeNull();
    expect(row?.email).toBe("buyer@example.com");
    // Numeric provider ids are stringified so the key space stays one type.
    expect(row?.providerCustomerId).toBe("12345");
    expect(row?.firstPaidAt).toEqual(new Date("2026-10-20T10:00:00Z"));
    expect(row?.lastPaidAt).toEqual(new Date("2026-10-20T10:00:00Z"));
    expect(mocks.rows.size).toBe(1);
  });

  it("defaults sourceApp to this deployment", async () => {
    const row = await PaymentService.upsertCustomer({
      provider: "stripe",
      providerCustomerId: "cus_1",
      email: "a@b.com",
    });

    expect(row?.sourceApp).toBe(siteConfig.name);
  });

  it("updates in place when the same event is replayed, rather than duplicating", async () => {
    const input = {
      provider: "stripe" as const,
      providerCustomerId: "cus_replay",
      email: "replay@example.com",
      product: "Shipkit",
      status: "paid",
      paidAt: 1761000000,
    };

    const first = await PaymentService.upsertCustomer(input);
    const second = await PaymentService.upsertCustomer(input);

    expect(mocks.rows.size).toBe(1);
    expect(second?.id).toBe(first?.id);
    expect(second?.lastPaidAt).toEqual(first?.lastPaidAt);
  });

  it("advances lastPaidAt but never firstPaidAt", async () => {
    await PaymentService.upsertCustomer({
      provider: "stripe",
      providerCustomerId: "cus_sub",
      email: "sub@example.com",
      paidAt: "2026-01-15T00:00:00Z",
    });

    const row = await PaymentService.upsertCustomer({
      provider: "stripe",
      providerCustomerId: "cus_sub",
      email: "sub@example.com",
      paidAt: "2026-02-15T00:00:00Z",
    });

    expect(row?.firstPaidAt).toEqual(new Date("2026-01-15T00:00:00Z"));
    expect(row?.lastPaidAt).toEqual(new Date("2026-02-15T00:00:00Z"));
  });

  it("moves firstPaidAt earlier when a backfill supplies an older payment", async () => {
    await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: "99",
      paidAt: "2026-05-01T00:00:00Z",
    });

    const row = await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: "99",
      firstPaidAt: "2024-03-02T00:00:00Z",
      paidAt: "2024-03-02T00:00:00Z",
    });

    expect(row?.firstPaidAt).toEqual(new Date("2024-03-02T00:00:00Z"));
    // The newer payment still holds lastPaidAt; an out-of-order replay must not
    // rewind it.
    expect(row?.lastPaidAt).toEqual(new Date("2026-05-01T00:00:00Z"));
  });

  it("keeps fields a sparser follow-up event omits", async () => {
    await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: "7",
      email: "keep@example.com",
      product: "Shipkit",
      plan: "Pro Monthly",
      status: "paid",
    });

    // A Stripe-shaped event with nothing but a status.
    const row = await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: "7",
      status: "refunded",
    });

    expect(row?.email).toBe("keep@example.com");
    expect(row?.product).toBe("Shipkit");
    expect(row?.plan).toBe("Pro Monthly");
    expect(row?.status).toBe("refunded");
  });

  it("does not write when the provider sends no customer id", async () => {
    for (const providerCustomerId of [null, undefined, "", "   "]) {
      const row = await PaymentService.upsertCustomer({
        provider: "stripe",
        providerCustomerId,
        email: "nokey@example.com",
      });
      expect(row).toBeNull();
    }

    expect(mocks.rows.size).toBe(0);
  });

  it("returns null instead of throwing when the write fails", async () => {
    mocks.insertThrows.value = new Error("duplicate key value violates unique constraint");

    await expect(
      PaymentService.upsertCustomer({
        provider: "stripe",
        providerCustomerId: "cus_boom",
        email: "boom@example.com",
      })
    ).resolves.toBeNull();
  });

  it("returns null instead of throwing when there is no database", async () => {
    mocks.dbAvailable.value = false;

    await expect(
      PaymentService.upsertCustomer({
        provider: "stripe",
        providerCustomerId: "cus_nodb",
      })
    ).resolves.toBeNull();
  });

  it("drops an unparseable provider timestamp instead of sending Invalid Date", async () => {
    const row = await PaymentService.upsertCustomer({
      provider: "lemonsqueezy",
      providerCustomerId: "garbage-date",
      paidAt: "not a date",
      firstPaidAt: new Date("nonsense"),
    });

    expect(row).not.toBeNull();
    expect(row?.paidAt).toBeUndefined();
    expect(row?.firstPaidAt).toBeNull();
    expect(row?.lastPaidAt).toBeNull();
  });
});
