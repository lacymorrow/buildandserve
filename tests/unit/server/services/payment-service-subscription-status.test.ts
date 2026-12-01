import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-8782: `setStripeSubscriptionStatus` must reach both rows a subscription
 * owns (the subscription row and the checkout-session row that carries the id
 * in metadata), and nothing else.
 */

const setCalls: unknown[] = [];
let rows: Array<{ id: number; orderId: string | null; status: string; metadata: string | null }> =
  [];

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/server/db", () => ({
  safeDbExecute: async (fn: (db: unknown) => unknown) =>
    fn({
      select: () => ({ from: () => ({ where: async () => rows }) }),
      update: () => ({
        set: (v: unknown) => {
          setCalls.push(v);
          return { where: () => Promise.resolve() };
        },
      }),
    }),
}));

vi.mock("@/server/providers", () => ({
  getEnabledProviders: () => [],
  getProvider: () => undefined,
  hasProvider: () => false,
  isProviderEnabled: () => false,
}));

const { PaymentService } = await import("@/server/services/payment-service");

beforeEach(() => {
  setCalls.length = 0;
  rows = [];
});

describe("PaymentService.setStripeSubscriptionStatus", () => {
  it("updates the subscription row and the session row, and reports the count", async () => {
    rows = [
      { id: 1, orderId: "sub_1", status: "completed", metadata: "{}" },
      { id: 2, orderId: "cs_1", status: "completed", metadata: '{"subscriptionId":"sub_1"}' },
    ];
    expect(await PaymentService.setStripeSubscriptionStatus("u", "sub_1", "cancelled")).toBe(2);
    expect(setCalls).toHaveLength(1);
    expect(setCalls[0]).toMatchObject({ status: "cancelled" });
  });

  it("leaves rows of other subscriptions and one-time payments alone", async () => {
    rows = [
      { id: 1, orderId: "sub_2", status: "completed", metadata: "{}" },
      { id: 2, orderId: "pi_1", status: "completed", metadata: '{"paymentIntentId":"pi_1"}' },
      { id: 3, orderId: "cs_2", status: "completed", metadata: "not json" },
    ];
    expect(await PaymentService.setStripeSubscriptionStatus("u", "sub_1", "cancelled")).toBe(0);
    expect(setCalls).toHaveLength(0);
  });

  it("does not rewrite a row already at the target status", async () => {
    rows = [{ id: 1, orderId: "sub_1", status: "cancelled", metadata: "{}" }];
    expect(await PaymentService.setStripeSubscriptionStatus("u", "sub_1", "cancelled")).toBe(0);
    expect(setCalls).toHaveLength(0);
  });
});
