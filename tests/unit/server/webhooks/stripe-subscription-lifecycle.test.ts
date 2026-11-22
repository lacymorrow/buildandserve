import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * LAC-8782: the Stripe webhook wrote a `completed` row on subscription
 * creation and never changed it, so a cancelled subscriber kept paid access.
 * It also wrote a standalone row per renewal payment intent, which no cancel
 * handler could find.
 */

const setStatus = vi.fn();
const createPayment = vi.fn();
const getPaymentByOrderId = vi.fn();
const upsertCustomer = vi.fn();
const customersRetrieve = vi.fn();

vi.mock("next/server", () => ({
  NextResponse: class {
    status: number;
    constructor(
      readonly body: string,
      init?: { status?: number }
    ) {
      this.status = init?.status ?? 200;
    }
  },
}));
vi.mock("next/headers", () => ({
  headers: async () => new Headers({ "stripe-signature": "sig" }),
}));
vi.mock("@/env", () => ({
  env: { NEXT_PUBLIC_FEATURE_STRIPE_ENABLED: true, STRIPE_SECRET_KEY: "sk_test_x" },
}));
vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));
vi.mock("@/lib/stripe", () => ({
  verifyStripeWebhookSignature: () => true,
}));
vi.mock("stripe", () => ({
  default: class {
    customers = { retrieve: (...a: unknown[]) => customersRetrieve(...a) };
  },
}));
vi.mock("@/server/services/user-service", () => ({
  userService: {
    findOrCreateUserByEmail: async () => ({ user: { id: "user-1" } }),
  },
}));
vi.mock("@/server/services/payment-service", () => ({
  PaymentService: {
    setStripeSubscriptionStatus: (...a: unknown[]) => setStatus(...a),
    createPayment: (...a: unknown[]) => createPayment(...a),
    getPaymentByOrderId: (...a: unknown[]) => getPaymentByOrderId(...a),
    upsertCustomer: (...a: unknown[]) => upsertCustomer(...a),
  },
}));

// The route reads the body through Stripe's verified-event path.
vi.mock("@/types/stripe", () => ({}));

const { POST } = await import("@/app/(app)/webhooks/stripe/route");

const send = async (event: Record<string, unknown>) => {
  const res = await POST(
    new Request("http://localhost/webhooks/stripe", {
      method: "POST",
      body: JSON.stringify(event),
    })
  );
  expect(res.status).toBe(200);
};

const subscription = (status: string, extra: Record<string, unknown> = {}) => ({
  id: "sub_1",
  status,
  customer: "cus_1",
  start_date: 1,
  items: { data: [{ price: { unit_amount: 1000, product: "prod_1", nickname: "Pro" } }] },
  ...extra,
});

beforeEach(() => {
  vi.clearAllMocks();
  customersRetrieve.mockResolvedValue({ id: "cus_1", email: "buyer@example.com", name: "B" });
  getPaymentByOrderId.mockResolvedValue(null);
});

describe("stripe webhook subscription lifecycle", () => {
  it("customer.subscription.updated with status canceled revokes the rows", async () => {
    await send({
      id: "evt_1",
      type: "customer.subscription.updated",
      created: 100,
      data: { object: subscription("canceled") },
    });
    expect(setStatus).toHaveBeenCalledWith("user-1", "sub_1", "cancelled");
  });

  it("customer.subscription.deleted revokes the rows", async () => {
    await send({
      id: "evt_2",
      type: "customer.subscription.deleted",
      created: 100,
      data: { object: subscription("canceled") },
    });
    expect(setStatus).toHaveBeenCalledWith("user-1", "sub_1", "cancelled");
  });

  it("a past_due subscription stops granting too", async () => {
    await send({
      id: "evt_3",
      type: "customer.subscription.updated",
      created: 100,
      data: { object: subscription("past_due") },
    });
    expect(setStatus).toHaveBeenCalledWith("user-1", "sub_1", "past_due");
  });

  it.each(["incomplete", "trialing"])("a %s event never revokes", async (status) => {
    await send({
      id: "evt_5",
      type: "customer.subscription.created",
      created: 100,
      data: { object: subscription(status) },
    });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it.each(["unpaid", "incomplete_expired", "paused"])(
    "a %s subscription revokes",
    async (status) => {
      await send({
        id: "evt_6",
        type: "customer.subscription.updated",
        created: 100,
        data: { object: subscription(status) },
      });
      expect(setStatus).toHaveBeenCalledWith("user-1", "sub_1", status);
    }
  );

  it("an active subscription never revokes", async () => {
    await send({
      id: "evt_4",
      type: "customer.subscription.created",
      created: 100,
      data: { object: subscription("active") },
    });
    expect(setStatus).not.toHaveBeenCalled();
    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: "sub_1", status: "completed" })
    );
  });

  it("resubscribing restores a cancelled row", async () => {
    getPaymentByOrderId.mockResolvedValue({
      id: 1,
      status: "cancelled",
      updatedAt: new Date(50_000),
    });
    await send({
      id: "evt_5",
      type: "customer.subscription.updated",
      created: 100,
      data: { object: subscription("active") },
    });
    expect(setStatus).toHaveBeenCalledWith("user-1", "sub_1", "completed");
  });

  it("a replayed older active event cannot undo a later cancellation", async () => {
    getPaymentByOrderId.mockResolvedValue({
      id: 1,
      status: "cancelled",
      updatedAt: new Date(500_000),
    });
    await send({
      id: "evt_6",
      type: "customer.subscription.updated",
      created: 100,
      data: { object: subscription("active") },
    });
    expect(setStatus).not.toHaveBeenCalled();
  });

  it("a renewal payment intent (has an invoice) writes no payments row", async () => {
    await send({
      id: "evt_7",
      type: "payment_intent.succeeded",
      created: 100,
      data: {
        object: {
          id: "pi_1",
          customer: "cus_1",
          amount: 1000,
          status: "succeeded",
          invoice: "in_1",
          created: 1,
        },
      },
    });
    expect(createPayment).not.toHaveBeenCalled();
  });

  it("a one-time payment intent still writes its row", async () => {
    await send({
      id: "evt_8",
      type: "payment_intent.succeeded",
      created: 100,
      data: {
        object: {
          id: "pi_2",
          customer: "cus_1",
          amount: 1000,
          status: "succeeded",
          invoice: null,
          created: 1,
        },
      },
    });
    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({ orderId: "pi_2", status: "completed" })
    );
  });

  it("a subscription checkout session records its subscription id", async () => {
    await send({
      id: "evt_9",
      type: "checkout.session.completed",
      created: 100,
      data: {
        object: {
          id: "cs_1",
          payment_status: "paid",
          customer: "cus_1",
          amount_total: 1000,
          mode: "subscription",
          subscription: "sub_1",
          created: 1,
        },
      },
    });
    expect(createPayment).toHaveBeenCalledWith(
      expect.objectContaining({
        orderId: "cs_1",
        metadata: expect.objectContaining({ subscriptionId: "sub_1" }),
      })
    );
  });
});
