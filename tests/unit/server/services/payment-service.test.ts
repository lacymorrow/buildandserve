import { beforeEach, describe, expect, it, vi } from "vitest";

/*
 * tests/setup.ts globally stubs safeDbExecute to return its default value, which
 * means every DB-backed branch is skipped. These tests need the opposite: a
 * controllable fake db so the admin-dashboard aggregation paths
 * (getPaymentsWithUsers / getUsersWithPayments) actually run over seeded rows.
 * A file-level vi.mock of "@/server/db" wins over the setup.ts one.
 */
const mocks = vi.hoisted(() => ({
  // Populated from the real schema module once imports have resolved, so the
  // fake db can match db.select().from(table) by object identity.
  tables: { users: null as unknown, payments: null as unknown },
  rows: { users: [] as any[], payments: [] as any[] },
  dbAvailable: { value: true },
  selectCount: { value: 0 },
  getEnabledProviders: vi.fn<() => any[]>(() => []),
  getProvider: vi.fn<() => any>(() => undefined),
  hasProvider: vi.fn(() => false),
  isProviderEnabled: vi.fn(() => false),
}));

vi.mock("@/server/db", () => {
  const rowsFor = (table: unknown) => {
    if (table === mocks.tables.users) return mocks.rows.users;
    if (table === mocks.tables.payments) return mocks.rows.payments;
    throw new Error("fake db: unexpected table in select().from()");
  };

  /*
   * Minimal stand-in for the Drizzle select builder: thenable so `await
   * db.select().from(t)` resolves to rows, and chainable so the
   * where/limit/then callers in the service keep working.
   */
  const builder = (table: unknown) => {
    const resolve = () => Promise.resolve(rowsFor(table));
    const chain: any = {
      where: () => chain,
      limit: () => chain,
      // biome-ignore lint/suspicious/noThenProperty: intentional thenable, mirrors Drizzle's lazy query builder
      then: (onFulfilled: any, onRejected: any) => resolve().then(onFulfilled, onRejected),
      catch: (onRejected: any) => resolve().catch(onRejected),
      finally: (onFinally: any) => resolve().finally(onFinally),
    };
    return chain;
  };

  return {
    db: undefined,
    isDatabaseInitialized: async () => mocks.dbAvailable.value,
    safeDbExecute: async (callback: (db: any) => any, defaultValue: any) => {
      if (!mocks.dbAvailable.value) return defaultValue;
      const fakeDb = {
        select: () => {
          mocks.selectCount.value += 1;
          return { from: (table: unknown) => builder(table) };
        },
      };
      return await callback(fakeDb);
    },
  };
});

vi.mock("@/server/providers", () => ({
  getEnabledProviders: mocks.getEnabledProviders,
  getProvider: mocks.getProvider,
  hasProvider: mocks.hasProvider,
  isProviderEnabled: mocks.isProviderEnabled,
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { payments, users } from "@/server/db/schema";
import { PaymentService } from "@/server/services/payment-service";

mocks.tables.users = users;
mocks.tables.payments = payments;

const seedUser = (overrides: Partial<Record<string, any>> = {}) => ({
  id: "user-1",
  email: "buyer@example.com",
  name: "Buyer One",
  image: null,
  role: "user",
  metadata: null,
  createdAt: new Date("2026-01-01T00:00:00Z"),
  ...overrides,
});

const seedPayment = (overrides: Partial<Record<string, any>> = {}) => ({
  id: 1,
  userId: "user-1",
  orderId: "order-1",
  processorOrderId: "order-1",
  processor: "lemonsqueezy",
  amount: 9900,
  status: "paid",
  productName: "ShipKit Pro",
  metadata: null,
  isFreeProduct: false,
  purchasedAt: new Date("2026-02-01T00:00:00Z"),
  createdAt: new Date("2026-02-01T00:00:00Z"),
  ...overrides,
});

/** Provider stub that records how many times each hook was called. */
const stubProvider = (id: string, overrides: Record<string, any> = {}) => ({
  id,
  name: id,
  getAllOrders: vi.fn().mockResolvedValue([]),
  getPaymentStatus: vi.fn().mockResolvedValue(false),
  hasUserActiveSubscription: vi.fn().mockResolvedValue(false),
  hasUserPurchasedProduct: vi.fn().mockResolvedValue(false),
  ...overrides,
});

describe("PaymentService", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.rows.users = [];
    mocks.rows.payments = [];
    mocks.dbAvailable.value = true;
    mocks.selectCount.value = 0;
    mocks.getEnabledProviders.mockReturnValue([]);
    mocks.getProvider.mockReturnValue(undefined);
    mocks.hasProvider.mockReturnValue(false);
    mocks.isProviderEnabled.mockReturnValue(false);
  });

  describe("hasUserPurchasedVariant", () => {
    it("returns false when the db is down and no providers are enabled", async () => {
      mocks.dbAvailable.value = false;

      await expect(
        PaymentService.hasUserPurchasedVariant({ userId: "user-1", variantId: "var-1" })
      ).resolves.toBe(false);
    });

    it("returns false for an unknown named provider", async () => {
      mocks.dbAvailable.value = false;
      mocks.hasProvider.mockReturnValue(false);

      await expect(
        PaymentService.hasUserPurchasedVariant({
          userId: "user-1",
          variantId: "var-1",
          provider: "stripe",
        })
      ).resolves.toBe(false);
    });

    it("delegates to the named provider when it is enabled", async () => {
      const provider = stubProvider("lemonsqueezy", {
        hasUserPurchasedProduct: vi.fn().mockResolvedValue(true),
      });
      mocks.hasProvider.mockReturnValue(true);
      mocks.isProviderEnabled.mockReturnValue(true);
      mocks.getProvider.mockReturnValue(provider);

      await expect(
        PaymentService.hasUserPurchasedVariant({
          userId: "user-1",
          variantId: "var-1",
          provider: "lemonsqueezy",
        })
      ).resolves.toBe(true);
      expect(provider.hasUserPurchasedProduct).toHaveBeenCalledWith("user-1", "var-1");
    });

    it("returns true when any enabled provider confirms the purchase", async () => {
      mocks.dbAvailable.value = false;
      mocks.getEnabledProviders.mockReturnValue([
        stubProvider("polar", { hasUserPurchasedProduct: vi.fn().mockResolvedValue(true) }),
      ]);

      await expect(
        PaymentService.hasUserPurchasedVariant({ userId: "user-1", variantId: "var-1" })
      ).resolves.toBe(true);
    });

    it("returns false when every enabled provider declines", async () => {
      mocks.dbAvailable.value = false;
      mocks.getEnabledProviders.mockReturnValue([stubProvider("polar")]);

      await expect(
        PaymentService.hasUserPurchasedVariant({ userId: "user-1", variantId: "var-1" })
      ).resolves.toBe(false);
    });
  });

  describe("hasUserPurchasedProduct", () => {
    it("returns false when the db is down and no providers are enabled", async () => {
      mocks.dbAvailable.value = false;

      await expect(
        PaymentService.hasUserPurchasedProduct({ userId: "user-1", productId: "prod-1" })
      ).resolves.toBe(false);
    });

    it("delegates to the named provider when it is enabled", async () => {
      const provider = stubProvider("lemonsqueezy", {
        hasUserPurchasedProduct: vi.fn().mockResolvedValue(true),
      });
      mocks.hasProvider.mockReturnValue(true);
      mocks.isProviderEnabled.mockReturnValue(true);
      mocks.getProvider.mockReturnValue(provider);

      await expect(
        PaymentService.hasUserPurchasedProduct({
          userId: "user-1",
          productId: "prod-1",
          provider: "lemonsqueezy",
        })
      ).resolves.toBe(true);
    });
  });

  describe("getPaymentsWithUsers", () => {
    it("returns an empty array when the db is down and no providers are enabled", async () => {
      mocks.dbAvailable.value = false;

      await expect(PaymentService.getPaymentsWithUsers()).resolves.toEqual([]);
    });

    it("joins db payments to their owning user", async () => {
      mocks.rows.users = [seedUser(), seedUser({ id: "user-2", email: "other@example.com" })];
      mocks.rows.payments = [seedPayment({ userId: "user-2" })];

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        orderId: "order-1",
        userEmail: "other@example.com",
        productName: "ShipKit Pro",
        amount: 99,
        processor: "lemonsqueezy",
        isInDatabase: true,
      });
    });

    it("falls back to a placeholder email when the payment has no matching user", async () => {
      mocks.rows.users = [seedUser()];
      mocks.rows.payments = [seedPayment({ userId: "ghost-user" })];

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result[0]).toMatchObject({
        userEmail: "unknown@example.com",
        userName: null,
        isInDatabase: true,
      });
    });

    it("reads each table exactly once regardless of row count", async () => {
      mocks.rows.users = Array.from({ length: 25 }, (_, i) =>
        seedUser({ id: `user-${i}`, email: `user${i}@example.com` })
      );
      mocks.rows.payments = Array.from({ length: 40 }, (_, i) =>
        seedPayment({
          id: i,
          userId: `user-${i % 25}`,
          orderId: `order-${i}`,
          processorOrderId: `order-${i}`,
        })
      );

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result).toHaveLength(40);
      // One select for users, one for payments. Never per-row.
      expect(mocks.selectCount.value).toBe(2);
    });

    it("matches a provider order to a db user by case-insensitive email", async () => {
      mocks.rows.users = [seedUser({ email: "Buyer@Example.COM", image: "https://img/1.png" })];
      const provider = stubProvider("lemonsqueezy", {
        getAllOrders: vi.fn().mockResolvedValue([
          {
            id: "internal-1",
            orderId: "order-abc",
            userEmail: "buyer@example.com",
            userName: null,
            amount: 29.99,
            status: "paid" as const,
            productName: "ShipKit Pro",
            purchaseDate: new Date("2026-01-15T00:00:00Z"),
          },
        ]),
      });
      mocks.getEnabledProviders.mockReturnValue([provider]);

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        orderId: "order-abc",
        userName: "Buyer One",
        userImage: "https://img/1.png",
        isInDatabase: false,
      });
    });

    /*
     * The email index is a hand-rolled loop purely to preserve Array.find()'s
     * first-writer-wins tie-break. A one-liner `new Map(allUsers.map(...))`
     * would flip it to last-writer-wins, so pin the order here.
     */
    it("keeps the first of two users sharing an email", async () => {
      mocks.rows.users = [
        seedUser({ id: "first", email: "dup@example.com", name: "FIRST" }),
        seedUser({ id: "second", email: "DUP@example.com", name: "SECOND" }),
      ];
      mocks.getEnabledProviders.mockReturnValue([
        stubProvider("lemonsqueezy", {
          getAllOrders: vi.fn().mockResolvedValue([
            {
              id: "internal-1",
              orderId: "order-abc",
              userEmail: "dup@example.com",
              userName: null,
              amount: 1,
              status: "paid" as const,
              productName: "ShipKit Pro",
              purchaseDate: new Date("2026-01-15T00:00:00Z"),
            },
          ]),
        }),
      ]);

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result[0]?.userName).toBe("FIRST");
    });

    /*
     * An order with no userEmail used to match a user whose email was null,
     * because `undefined === undefined` held in the old Array.find() predicate.
     * That attached an unrelated user's name and avatar to an anonymous order.
     */
    it("does not attach a null-email user to an order with no email", async () => {
      mocks.rows.users = [
        seedUser({ email: null, name: "NULL EMAIL USER", image: "https://img/x.png" }),
      ];
      mocks.getEnabledProviders.mockReturnValue([
        stubProvider("lemonsqueezy", {
          getAllOrders: vi.fn().mockResolvedValue([
            {
              id: "internal-1",
              orderId: "order-abc",
              userEmail: undefined,
              userName: null,
              amount: 1,
              status: "paid" as const,
              productName: "ShipKit Pro",
              purchaseDate: new Date("2026-01-15T00:00:00Z"),
            },
          ]),
        }),
      ]);

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result[0]?.userName).toBeNull();
      expect(result[0]?.userImage).toBeNull();
    });

    it("includes provider orders with isInDatabase false when the db has no match", async () => {
      const provider = stubProvider("lemonsqueezy", {
        getAllOrders: vi.fn().mockResolvedValue([
          {
            id: "internal-1",
            orderId: "order-abc",
            userEmail: "nobody@example.com",
            userName: "Buyer Name",
            amount: 29.99,
            status: "paid" as const,
            productName: "ShipKit Pro",
            purchaseDate: new Date("2026-01-15T00:00:00Z"),
          },
        ]),
      });
      mocks.getEnabledProviders.mockReturnValue([provider]);

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({
        orderId: "order-abc",
        userEmail: "nobody@example.com",
        userName: "Buyer Name",
        userImage: null,
        processor: "lemonsqueezy",
        isInDatabase: false,
      });
    });

    it("skips provider orders that have no order identifier", async () => {
      mocks.getEnabledProviders.mockReturnValue([
        stubProvider("polar", {
          getAllOrders: vi.fn().mockResolvedValue([
            {
              id: "internal-2",
              orderId: "",
              userEmail: "buyer@example.com",
              userName: null,
              amount: 9.99,
              status: "paid" as const,
              productName: "ShipKit",
              purchaseDate: new Date(),
            },
          ]),
        }),
      ]);

      await expect(PaymentService.getPaymentsWithUsers()).resolves.toHaveLength(0);
    });

    it("sorts newest purchase first", async () => {
      mocks.rows.users = [seedUser()];
      mocks.rows.payments = [
        seedPayment({
          id: 1,
          orderId: "old",
          processorOrderId: "old",
          purchasedAt: new Date("2026-01-01T00:00:00Z"),
        }),
        seedPayment({
          id: 2,
          orderId: "new",
          processorOrderId: "new",
          purchasedAt: new Date("2026-03-01T00:00:00Z"),
        }),
      ];

      const result = await PaymentService.getPaymentsWithUsers();

      expect(result.map((p) => p.orderId)).toEqual(["new", "old"]);
    });
  });

  describe("getUsersWithPayments", () => {
    it("returns an empty array when the db is down", async () => {
      mocks.dbAvailable.value = false;

      await expect(PaymentService.getUsersWithPayments()).resolves.toEqual([]);
    });

    it("groups each user's payments and reports totals", async () => {
      mocks.rows.users = [seedUser(), seedUser({ id: "user-2", email: "two@example.com" })];
      mocks.rows.payments = [
        seedPayment({ id: 1, userId: "user-1", createdAt: new Date("2026-02-01T00:00:00Z") }),
        seedPayment({ id: 2, userId: "user-1", createdAt: new Date("2026-04-01T00:00:00Z") }),
        seedPayment({ id: 3, userId: "user-2", createdAt: new Date("2026-03-01T00:00:00Z") }),
      ];

      const result = await PaymentService.getUsersWithPayments();

      expect(result).toHaveLength(2);
      const [one, two] = result;
      expect(one).toMatchObject({ id: "user-1", totalPurchases: 2 });
      expect(two).toMatchObject({ id: "user-2", totalPurchases: 1 });
      // Newest first, so lastPurchaseDate is the later of the two.
      expect(one?.lastPurchaseDate?.toISOString()).toBe("2026-04-01T00:00:00.000Z");
      expect(one?.purchases?.map((p) => p.id)).toEqual(["2", "1"]);
    });

    it("leaves a user with no payments at zero", async () => {
      mocks.rows.users = [seedUser()];
      mocks.rows.payments = [];

      const result = await PaymentService.getUsersWithPayments();

      expect(result[0]).toMatchObject({
        totalPurchases: 0,
        lastPurchaseDate: null,
        hasPaid: false,
        purchases: [],
      });
    });

    it("ignores payment rows with no userId", async () => {
      mocks.rows.users = [seedUser()];
      mocks.rows.payments = [seedPayment({ id: 9, userId: null })];

      const result = await PaymentService.getUsersWithPayments();

      expect(result[0]).toMatchObject({ totalPurchases: 0 });
    });

    it("reads productName from metadata for legacy rows", async () => {
      mocks.rows.users = [seedUser()];
      mocks.rows.payments = [
        seedPayment({
          productName: null,
          metadata: JSON.stringify({ product_name: "Legacy Kit", variant_name: "Team" }),
        }),
      ];

      const result = await PaymentService.getUsersWithPayments();

      expect(result[0]?.purchases?.[0]).toMatchObject({
        productName: "Legacy Kit",
        variantName: "Team",
      });
    });

    it("reads hadSubscription out of user metadata", async () => {
      mocks.rows.users = [seedUser({ metadata: JSON.stringify({ hadSubscription: true }) })];

      const result = await PaymentService.getUsersWithPayments();

      expect(result[0]).toMatchObject({ hadSubscription: true });
    });

    it("asks every provider about every user, even users who already paid locally", async () => {
      mocks.rows.users = [
        seedUser({ id: "user-1" }),
        seedUser({ id: "user-2", email: "two@example.com" }),
      ];
      // user-1 has a paid row locally; user-2 has nothing.
      mocks.rows.payments = [seedPayment({ userId: "user-1", status: "paid" })];

      const stripe = stubProvider("stripe", {
        getPaymentStatus: vi.fn().mockResolvedValue(false),
        hasUserActiveSubscription: vi.fn().mockResolvedValue(true),
      });
      mocks.getEnabledProviders.mockReturnValue([stripe]);

      const result = await PaymentService.getUsersWithPayments();

      // Provider truth is not inferred from local rows: both users get asked.
      expect(stripe.getPaymentStatus).toHaveBeenCalledTimes(2);
      expect(stripe.hasUserActiveSubscription).toHaveBeenCalledTimes(2);
      expect(result.every((u) => u.hasActiveSubscription)).toBe(true);
      expect(result.map((u) => u.providerStatuses?.stripe)).toEqual([false, false]);
    });

    it("keeps a failing provider from sinking the whole response", async () => {
      mocks.rows.users = [seedUser()];
      const broken = stubProvider("polar", {
        getPaymentStatus: vi.fn().mockRejectedValue(new Error("provider down")),
      });
      mocks.getEnabledProviders.mockReturnValue([broken]);

      const result = await PaymentService.getUsersWithPayments();

      expect(result).toHaveLength(1);
      expect(result[0]).toMatchObject({ hasPaid: false, hasActiveSubscription: false });
      /*
       * The per-provider catch always reported { paymentStatus: false }, but the
       * old code discarded that result and left the key unwritten, so the admin
       * payload showed the provider as absent. Now the fallback is recorded.
       */
      expect(result[0]?.providerStatuses?.polar).toBe(false);
    });

    it("reads each table exactly once regardless of row count", async () => {
      mocks.rows.users = Array.from({ length: 30 }, (_, i) =>
        seedUser({ id: `user-${i}`, email: `user${i}@example.com` })
      );
      mocks.rows.payments = Array.from({ length: 60 }, (_, i) =>
        seedPayment({ id: i, userId: `user-${i % 30}` })
      );

      const result = await PaymentService.getUsersWithPayments();

      expect(result).toHaveLength(30);
      expect(result.every((u) => u.totalPurchases === 2)).toBe(true);
      // One select for users, one for payments. Never per-user.
      expect(mocks.selectCount.value).toBe(2);
    });
  });

  describe("createPayment", () => {
    it("returns null when the db is down", async () => {
      mocks.dbAvailable.value = false;

      await expect(
        PaymentService.createPayment({
          userId: "user-1",
          orderId: "order-new-1",
          amount: 4999,
          status: "paid",
          processor: "stripe",
        })
      ).resolves.toBeNull();
    });
  });
});
