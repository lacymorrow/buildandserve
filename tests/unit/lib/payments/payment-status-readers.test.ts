import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-8782: `getStripePaymentStatus` and `getPolarPaymentStatus` answered true
 * off `findFirst({ where: userId })`, an arbitrary row of any processor, with
 * no status allowlist, no metadata and no subscription awareness.
 *
 * `drizzle-orm`'s `and`/`eq` are replaced with tagged tuples so the test can
 * assert what the `where` clause actually contains, which is the only way to
 * see a missing `processor` filter against a mocked db.
 */

const findMany = vi.fn();
const userFindFirst = vi.fn();
const intentsList = vi.fn();
const customersList = vi.fn();
const subscriptionsList = vi.fn();

vi.mock("drizzle-orm", async (importOriginal) => ({
  ...(await importOriginal<typeof import("drizzle-orm")>()),
  and: (...parts: unknown[]) => ({ and: parts }),
  eq: (col: unknown, value: unknown) => ({ eq: [col, value] }),
}));

vi.mock("@/env", () => ({
  env: {
    NEXT_PUBLIC_FEATURE_STRIPE_ENABLED: true,
    NEXT_PUBLIC_FEATURE_POLAR_ENABLED: true,
    STRIPE_SECRET_KEY: "sk_test_x",
    POLAR_ACCESS_TOKEN: "polar_x",
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/server/db", () => ({
  db: {
    query: {
      payments: { findMany: (...a: unknown[]) => findMany(...a) },
      users: { findFirst: (...a: unknown[]) => userFindFirst(...a) },
    },
  },
}));

vi.mock("stripe", () => ({
  default: class {
    customers = { list: (...a: unknown[]) => customersList(...a) };
    paymentIntents = { list: (...a: unknown[]) => intentsList(...a) };
    subscriptions = { list: (...a: unknown[]) => subscriptionsList(...a) };
  },
}));

vi.mock("@polar-sh/sdk", () => ({
  Polar: class {
    orders = { list: vi.fn().mockResolvedValue({ result: { items: [] } }) };
  },
}));

const { getStripePaymentStatus } = await import("@/lib/stripe");
const { getPolarPaymentStatus } = await import("@/lib/polar");
const { payments } = await import("@/server/db/schema");

const row = (status: string, metadata: unknown = {}) => ({
  id: 1,
  status,
  metadata: JSON.stringify(metadata),
});

beforeEach(() => {
  findMany.mockReset().mockResolvedValue([]);
  // No email: the provider-API fallback is never reached unless a test opts in.
  userFindFirst.mockReset().mockResolvedValue(undefined);
  customersList.mockReset().mockResolvedValue({ data: [] });
  intentsList.mockReset().mockResolvedValue({ data: [] });
  subscriptionsList.mockReset().mockResolvedValue({ data: [] });
});

afterEach(() => {
  vi.unstubAllEnvs();
});

describe.each([
  ["stripe", getStripePaymentStatus],
  ["polar", getPolarPaymentStatus],
] as const)("%s payment status reader", (processor, read) => {
  it("filters the lookup to this processor as well as this user", async () => {
    await read("user-1");

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany.mock.calls[0]?.[0].where).toEqual({
      and: [{ eq: [payments.userId, "user-1"] }, { eq: [payments.processor, processor] }],
    });
  });

  it("grants on a completed row", async () => {
    findMany.mockResolvedValue([row("completed")]);
    expect(await read("user-1")).toBe(true);
  });

  it("denies a cancelled row", async () => {
    findMany.mockResolvedValue([row("cancelled")]);
    expect(await read("user-1")).toBe(false);
  });

  it("denies a refunded row", async () => {
    findMany.mockResolvedValue([row("refunded")]);
    expect(await read("user-1")).toBe(false);
  });

  it("grants when any one of several rows entitles", async () => {
    findMany.mockResolvedValue([row("cancelled"), row("completed")]);
    expect(await read("user-1")).toBe(true);
  });

  it("denies a test-mode row on a production deployment", async () => {
    vi.stubEnv("NODE_ENV", "production");
    findMany.mockResolvedValue([row("completed", { test_mode: true })]);
    expect(await read("user-1")).toBe(false);
  });
});

describe("getStripePaymentStatus provider fallback", () => {
  beforeEach(() => {
    userFindFirst.mockResolvedValue({ email: "buyer@example.com" });
    customersList.mockResolvedValue({ data: [{ id: "cus_1" }] });
  });

  it("does not count a subscription renewal intent after the subscription ended", async () => {
    intentsList.mockResolvedValue({
      data: [{ status: "succeeded", invoice: "in_1" }],
    });
    expect(await getStripePaymentStatus("user-1")).toBe(false);
  });

  it("counts a one-time intent that has no invoice", async () => {
    intentsList.mockResolvedValue({
      data: [{ status: "succeeded", invoice: null }],
    });
    expect(await getStripePaymentStatus("user-1")).toBe(true);
  });

  it("counts a live subscription", async () => {
    subscriptionsList.mockResolvedValue({ data: [{ id: "sub_1" }] });
    expect(await getStripePaymentStatus("user-1")).toBe(true);
  });
});
