import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-4890: the provider half of the test-mode policy.
 *
 * `LemonSqueezyProvider.getPaymentStatus` answers "has this user paid?" from
 * the live LemonSqueezy API, not from our database, so the database-side guard
 * in payment-service cannot help here. It called `listOrders({})` with no
 * test-mode filter and returned true for any order with `status === "paid"`,
 * which is a free entitlement for anyone who can reach a test-mode checkout.
 *
 * `listOrders` is stubbed with one order per test. The provider matches orders
 * by email, so every fixture carries the seeded user's email.
 */

const USER = "user-1";
const EMAIL = "buyer@example.com";

const listOrders = vi.fn();

vi.mock("@lemonsqueezy/lemonsqueezy.js", () => ({
  lemonSqueezySetup: vi.fn(() => ({})),
  listOrders: (...args: unknown[]) => listOrders(...args),
  listProducts: vi.fn(),
}));

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_FEATURE_LEMONSQUEEZY_ENABLED: true,
    LEMONSQUEEZY_API_KEY: "test-key",
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

// getUserEmail runs select().from().where().limit().then() against this.
vi.mock("@/server/db", () => {
  const chain: Record<string, unknown> = {
    select: () => chain,
    from: () => chain,
    where: () => chain,
    limit: () => Promise.resolve([{ email: EMAIL }]),
  };
  return { db: chain };
});

vi.mock("@/server/services/user-service", () => ({ userService: {} }));

const { LemonSqueezyProvider } = await import("@/server/providers/lemonsqueezy-provider");

const order = (attributes: Record<string, unknown>) => ({
  id: "1",
  attributes: { user_email: EMAIL, status: "paid", ...attributes },
});

let provider: InstanceType<typeof LemonSqueezyProvider>;

beforeEach(() => {
  listOrders.mockReset();
  provider = new LemonSqueezyProvider();
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("LemonSqueezyProvider.getPaymentStatus and test mode (LAC-4890)", () => {
  it("refuses a paid test-mode order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({ data: { data: [order({ test_mode: true })] } });

    await expect(provider.getPaymentStatus(USER)).resolves.toBe(false);
  });

  it("allows a paid test-mode order outside production", async () => {
    vi.stubEnv("NODE_ENV", "development");
    listOrders.mockResolvedValue({ data: { data: [order({ test_mode: true })] } });

    await expect(provider.getPaymentStatus(USER)).resolves.toBe(true);
  });

  it("allows a paid live order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({ data: { data: [order({ test_mode: false })] } });

    await expect(provider.getPaymentStatus(USER)).resolves.toBe(true);
  });

  // The API always stamps test_mode, but a shape change upstream must not
  // revoke access from every paying customer at once.
  it("allows a paid order with no test_mode field in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({ data: { data: [order({})] } });

    await expect(provider.getPaymentStatus(USER)).resolves.toBe(true);
  });

  it("allows the live order when a test-mode order sits alongside it", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({
      data: { data: [order({ test_mode: true }), order({ test_mode: false })] },
    });

    await expect(provider.getPaymentStatus(USER)).resolves.toBe(true);
  });
});

describe("LemonSqueezyProvider.hasUserPurchasedVariant and test mode (LAC-4890)", () => {
  const VARIANT = "411883";

  it("refuses a test-mode order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({
      data: {
        data: [order({ test_mode: true, first_order_item: { variant_id: Number(VARIANT) } })],
      },
    });

    await expect(provider.hasUserPurchasedVariant(USER, VARIANT)).resolves.toBe(false);
  });

  it("allows a live order in production", async () => {
    vi.stubEnv("NODE_ENV", "production");
    listOrders.mockResolvedValue({
      data: {
        data: [order({ test_mode: false, first_order_item: { variant_id: Number(VARIANT) } })],
      },
    });

    await expect(provider.hasUserPurchasedVariant(USER, VARIANT)).resolves.toBe(true);
  });
});
