/**
 * Wire-path coverage for LAC-2362 — webhook idempotency through the real
 * route handler (HMAC verify, JSON parse, event routing, payments insert).
 *
 * Two things are pinned here.
 *
 * 1. A redelivered order_created must leave exactly one payment row. Lemon
 *    Squeezy retries on any non-2xx and will also redeliver on its own, so
 *    this is the ordinary case, not an edge case.
 *
 * 2. order_refunded and the subscription status events must actually run.
 *    The route used to gate every event behind an `isEventProcessed()`
 *    check that asked "does a payment row exist with this order_id?" — true
 *    for every legitimate refund and every subscription update, since those
 *    events carry the id of a payment we already stored. Both were silently
 *    dropped with a 200. The guard is gone; these tests stop it coming back.
 *
 * 3. Security review of #428 (two required fixes). A subscription status event
 *    must find its row by order_id, never by a substring of the metadata blob,
 *    which embeds attacker-supplied custom_data. And an order_id collision
 *    that is not a redelivery of the same payment must be reported at error
 *    instead of logged as "already recorded".
 */
import crypto from "node:crypto";
import { eq } from "drizzle-orm";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";

// Must match tests/setup-env.ts — env is captured at @/env load time.
const WEBHOOK_SECRET = "test-only-lemonsqueezy-webhook-secret";

// See lemonsqueezy-route-idor.test.ts: the default next/server shim gives a
// plain object, but the route calls `new NextResponse(...)`.
vi.mock("next/server", () => {
  class NextResponse extends Response {}
  return { NextResponse, NextRequest: Request };
});

import { logger } from "@/lib/logger";
import { customers, payments, users } from "@/server/db/schema";
import { getTestDb, truncateAllTables } from "../../../helpers/test-db";

let POST: (req: Request) => Promise<Response>;

beforeAll(async () => {
  ({ POST } = await import("@/app/(app)/webhooks/lemonsqueezy/route"));
});

const BUYER_ID = "buyer-idem-user";
const BUYER_EMAIL = "buyer-idem@example.com";

function signedRequest(body: object): Request {
  const raw = JSON.stringify(body);
  return new Request("http://localhost/webhooks/lemonsqueezy", {
    method: "POST",
    headers: {
      "content-type": "application/json",
      "x-signature": crypto.createHmac("sha256", WEBHOOK_SECRET).update(raw, "utf8").digest("hex"),
    },
    body: raw,
  });
}

interface Identity {
  email?: string;
  name?: string;
  customData?: Record<string, unknown>;
}

function orderCreatedPayload(orderId: string, who: Identity = {}): object {
  return {
    meta: { event_name: "order_created", test_mode: true, custom_data: who.customData },
    data: {
      type: "orders",
      id: orderId,
      attributes: {
        user_email: who.email ?? BUYER_EMAIL,
        user_name: who.name ?? "Buyer",
        status: "paid",
        total: 24900,
        total_usd: 24900,
        currency: "USD",
        identifier: `ord-${orderId}`,
        order_number: 1,
        customer_id: 9999,
        first_order_item: {
          product_id: 1,
          variant_id: 1,
          product_name: "Test Plan",
          variant_name: "Default",
        },
      },
    },
  };
}

function orderRefundedPayload(orderId: string): object {
  return {
    meta: { event_name: "order_refunded", test_mode: true },
    data: {
      type: "orders",
      id: orderId,
      attributes: {
        user_email: BUYER_EMAIL,
        status: "refunded",
        customer_id: 9999,
        refunded: true,
        refunded_at: new Date().toISOString(),
        total: 24900,
        total_usd: 24900,
      },
    },
  };
}

function subscriptionCreatedPayload(
  subscriptionId: string,
  who: Identity = {},
  updatedAt?: string
): object {
  return {
    meta: { event_name: "subscription_created", test_mode: true },
    data: {
      type: "subscriptions",
      id: subscriptionId,
      attributes: {
        user_email: who.email ?? BUYER_EMAIL,
        user_name: who.name ?? "Buyer",
        status: "active",
        product_name: "Test Plan",
        variant_name: "Monthly",
        customer_id: 9999,
        order_id: 1,
        order_item_id: 1,
        product_id: 1,
        variant_id: 1,
        // undefined is dropped by JSON.stringify: the field is simply absent.
        updated_at: updatedAt,
      },
    },
  };
}

function subscriptionUpdatedPayload(
  subscriptionId: string,
  status: "active" | "cancelled",
  updatedAt: string | undefined
): object {
  return {
    meta: { event_name: "subscription_updated", test_mode: true },
    data: {
      type: "subscriptions",
      id: subscriptionId,
      attributes: {
        user_email: BUYER_EMAIL,
        status,
        cancelled: status === "cancelled",
        customer_id: 9999,
        updated_at: updatedAt,
      },
    },
  };
}

function subscriptionCancelledPayload(subscriptionId: string, who: Identity = {}): object {
  return {
    meta: { event_name: "subscription_cancelled", test_mode: true },
    data: {
      type: "subscriptions",
      id: subscriptionId,
      attributes: {
        user_email: who.email ?? BUYER_EMAIL,
        status: "cancelled",
        cancelled: true,
        ends_at: new Date().toISOString(),
      },
    },
  };
}

async function rowsForOrder(orderId: string) {
  return await getTestDb().select().from(payments).where(eq(payments.orderId, orderId));
}

// LAC-4803 item 3: subscription rows are keyed "sub-<subscription id>" so a
// subscription id cannot collide with an order id in the same unique column.
// Must track subscriptionOrderKey in the route.
const subKey = (subscriptionId: string) => `sub-${subscriptionId}`;

async function rowsForSubscription(subscriptionId: string) {
  return await rowsForOrder(subKey(subscriptionId));
}

// Count "Dropped out-of-order subscription event" warnings from the ordering guard.
const dropWarnings = (spy: { mock: { calls: unknown[][] } }) =>
  spy.mock.calls.filter(
    (call) => typeof call[0] === "string" && call[0].includes("Dropped out-of-order")
  ).length;

beforeEach(async () => {
  // Seed the buyer so every POST below takes the "found existing user"
  // branch of findOrCreateUser. That keeps these tests on their actual
  // subject -- the payment insert -- instead of also exercising concurrent
  // first-time user creation, which contends on its own transaction in
  // user-service and is covered by lemonsqueezy-find-or-create-user.test.ts.
  await getTestDb().insert(users).values({ id: BUYER_ID, email: BUYER_EMAIL });
});

afterEach(async () => {
  // A failed assertion must not leave a logger spy behind for the next test.
  vi.restoreAllMocks();
  await truncateAllTables();
});

describe("POST /webhooks/lemonsqueezy — redelivery leaves one row", () => {
  it("a redelivered order_created inserts once", async () => {
    const orderId = "ord-idem-1";

    const first = await POST(signedRequest(orderCreatedPayload(orderId)));
    const second = await POST(signedRequest(orderCreatedPayload(orderId)));

    expect(first.status).toBe(200);
    expect(second.status, "a redelivery must not be an error").toBe(200);

    const rows = await rowsForOrder(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe(BUYER_ID);
  });

  it("concurrent deliveries of the same order insert once", async () => {
    const orderId = "ord-idem-race";

    const responses = await Promise.all([
      POST(signedRequest(orderCreatedPayload(orderId))),
      POST(signedRequest(orderCreatedPayload(orderId))),
      POST(signedRequest(orderCreatedPayload(orderId))),
    ]);

    for (const res of responses) {
      expect(res.status).toBe(200);
    }
    expect(await rowsForOrder(orderId)).toHaveLength(1);
  });

  it("a redelivered subscription_created inserts once", async () => {
    const subscriptionId = "sub-idem-1";

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId)));
    const second = await POST(signedRequest(subscriptionCreatedPayload(subscriptionId)));

    expect(second.status).toBe(200);
    expect(await rowsForSubscription(subscriptionId)).toHaveLength(1);
  });
});

describe("POST /webhooks/lemonsqueezy — update events are no longer swallowed", () => {
  it("order_refunded marks the existing payment refunded", async () => {
    const orderId = "ord-refund-1";

    await POST(signedRequest(orderCreatedPayload(orderId)));
    const res = await POST(signedRequest(orderRefundedPayload(orderId)));

    expect(res.status).toBe(200);
    const [row] = await rowsForOrder(orderId);
    expect(row?.status, "the refund must reach the database").toBe("refunded");
  });

  it("subscription_cancelled updates the existing subscription payment", async () => {
    const subscriptionId = "sub-cancel-1";

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId)));
    const res = await POST(signedRequest(subscriptionCancelledPayload(subscriptionId)));

    expect(res.status).toBe(200);
    const [row] = await rowsForSubscription(subscriptionId);
    expect(row?.status, "the cancellation must reach the database").toBe("cancelled");
  });

  it("replaying order_refunded stays refunded and adds no rows", async () => {
    const orderId = "ord-refund-replay";

    await POST(signedRequest(orderCreatedPayload(orderId)));
    await POST(signedRequest(orderRefundedPayload(orderId)));
    const replay = await POST(signedRequest(orderRefundedPayload(orderId)));

    expect(replay.status).toBe(200);
    const rows = await rowsForOrder(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.status).toBe("refunded");
  });
});

describe("POST /webhooks/lemonsqueezy — refunds and status changes reach the customer row", () => {
  const customerStatus = async () =>
    (await getTestDb().select().from(customers).where(eq(customers.providerCustomerId, "9999")))[0]
      ?.status;

  it("a refund after a successful order lands on customers.status", async () => {
    const orderId = "ord-refund-customer";

    await POST(signedRequest(orderCreatedPayload(orderId)));
    expect(await customerStatus()).not.toBe("refunded");

    const res = await POST(signedRequest(orderRefundedPayload(orderId)));

    expect(res.status).toBe(200);
    expect(await customerStatus()).toBe("refunded");
  });

  it("drops a replayed older 'active' event after a cancellation", async () => {
    const subscriptionId = "sub-order-guard";
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId)));
    await POST(signedRequest(subscriptionUpdatedPayload(subscriptionId, "active", t(1))));
    await POST(signedRequest(subscriptionUpdatedPayload(subscriptionId, "cancelled", t(5))));

    // The attacker replays the captured t(1) body.
    const replay = await POST(
      signedRequest(subscriptionUpdatedPayload(subscriptionId, "active", t(1)))
    );

    expect(replay.status).toBe(200);
    const [row] = await rowsForSubscription(subscriptionId);
    expect(row?.status, "entitlement must not be restored").toBe("cancelled");
    expect(await customerStatus()).toBe("cancelled");

    // Redelivery of the latest event is still applied idempotently. Status is
    // cancelled whether it is applied or dropped, so assert on what only the
    // apply path does: it rewrites metadata.last_updated and logs no drop.
    const lastUpdatedBefore = JSON.parse(
      (await rowsForSubscription(subscriptionId))[0]?.metadata ?? "{}"
    ).last_updated;
    const warnSpy = vi.spyOn(logger, "warn");
    await new Promise((resolve) => setTimeout(resolve, 5));
    const again = await POST(
      signedRequest(subscriptionUpdatedPayload(subscriptionId, "cancelled", t(5)))
    );
    expect(again.status).toBe(200);
    const [after] = await rowsForSubscription(subscriptionId);
    expect(after?.status).toBe("cancelled");
    expect(JSON.parse(after?.metadata ?? "{}").last_updated).not.toBe(lastUpdatedBefore);
    expect(dropWarnings(warnSpy)).toBe(0);
    warnSpy.mockRestore();
  });

  it("drops an older event when the only stored timestamp is the one seeded at creation", async () => {
    const subscriptionId = "sub-seed-guard";
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    const warnSpy = vi.spyOn(logger, "warn");

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId, {}, t(5))));
    // No subscription_updated has landed yet, so created is the only source.
    const res = await POST(
      signedRequest(subscriptionUpdatedPayload(subscriptionId, "cancelled", t(1)))
    );

    expect(res.status).toBe(200);
    expect((await rowsForSubscription(subscriptionId))[0]?.status).toBe("completed");
    expect(dropWarnings(warnSpy)).toBe(1);
    warnSpy.mockRestore();
  });

  it("applies an event when the stored timestamp is missing", async () => {
    const subscriptionId = "sub-no-stored-ts";
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    const warnSpy = vi.spyOn(logger, "warn");

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId)));
    const res = await POST(
      signedRequest(subscriptionUpdatedPayload(subscriptionId, "cancelled", t(1)))
    );

    expect(res.status).toBe(200);
    expect((await rowsForSubscription(subscriptionId))[0]?.status).toBe("cancelled");
    expect(dropWarnings(warnSpy)).toBe(0);
    warnSpy.mockRestore();
  });

  it("applies an event when the stored timestamp is unparseable", async () => {
    const subscriptionId = "sub-bad-stored-ts";
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();

    await POST(signedRequest(subscriptionCreatedPayload(subscriptionId, {}, "not-a-date")));
    const res = await POST(
      signedRequest(subscriptionUpdatedPayload(subscriptionId, "cancelled", t(1)))
    );

    expect(res.status).toBe(200);
    expect((await rowsForSubscription(subscriptionId))[0]?.status).toBe("cancelled");
  });

  it("applies an event whose own timestamp is missing or unparseable", async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    const warnSpy = vi.spyOn(logger, "warn");

    for (const [id, incoming] of [
      ["sub-no-incoming-ts", undefined],
      ["sub-bad-incoming-ts", "not-a-date"],
    ] as const) {
      await POST(signedRequest(subscriptionCreatedPayload(id, {}, t(5))));
      const res = await POST(signedRequest(subscriptionUpdatedPayload(id, "cancelled", incoming)));
      expect(res.status).toBe(200);
      expect((await rowsForSubscription(id))[0]?.status, id).toBe("cancelled");
    }
    expect(dropWarnings(warnSpy)).toBe(0);
    warnSpy.mockRestore();
  });
});

describe("POST /webhooks/lemonsqueezy — overlapping subscription deliveries", () => {
  it("a newer cancel and an older 'active' landing together always end cancelled", async () => {
    const t = (m: number) => new Date(Date.UTC(2026, 0, 1, 0, m)).toISOString();
    // Many pairs so a lost race (both read the same stored value, last writer
    // wins) shows up reliably instead of once in a blue moon.
    const ids = Array.from({ length: 12 }, (_, i) => `sub-race-${i}`);

    for (const id of ids) {
      await POST(signedRequest(subscriptionCreatedPayload(id)));
      await POST(signedRequest(subscriptionUpdatedPayload(id, "active", t(1))));
    }

    const responses = await Promise.all(
      ids.flatMap((id) => [
        POST(signedRequest(subscriptionUpdatedPayload(id, "cancelled", t(5)))),
        POST(signedRequest(subscriptionUpdatedPayload(id, "active", t(3)))),
      ])
    );
    for (const res of responses) expect(res.status).toBe(200);

    for (const id of ids) {
      const [row] = await rowsForSubscription(id);
      expect(row?.status, `${id} must not be restored to active`).toBe("cancelled");
    }
  });
});

describe("POST /webhooks/lemonsqueezy — unrelated users are untouched", () => {
  it("a redelivery does not credit a second row to another user", async () => {
    await getTestDb().insert(users).values({ id: "other-user", email: "other@example.com" });
    const orderId = "ord-idem-other";

    await POST(signedRequest(orderCreatedPayload(orderId)));
    await POST(signedRequest(orderCreatedPayload(orderId)));

    const other = await getTestDb().query.payments.findFirst({
      where: eq(payments.userId, "other-user"),
    });
    expect(other).toBeUndefined();
  });
});

describe("POST /webhooks/lemonsqueezy — subscription events key on order_id, not metadata", () => {
  const ATTACKER_EMAIL = "attacker-sub@example.com";
  const VICTIM_EMAIL = "victim-sub@example.com";

  it("a planted custom_data.subscription_id does not capture another user's cancellation", async () => {
    const victimSubscriptionId = "sub-victim-1";

    // The attacker buys anything and plants the victim's subscription id in
    // custom_data, which comes straight off the checkout query string and is
    // stored verbatim inside the metadata blob. Insert it first so it holds
    // the lower id: findFirst with no ORDER BY returns the earlier row, so a
    // metadata LIKE lookup would pick this one over the real subscription.
    await POST(
      signedRequest(
        orderCreatedPayload("ord-attacker-plant", {
          email: ATTACKER_EMAIL,
          name: "Attacker",
          customData: { subscription_id: victimSubscriptionId },
        })
      )
    );

    await POST(
      signedRequest(
        subscriptionCreatedPayload(victimSubscriptionId, {
          email: VICTIM_EMAIL,
          name: "Victim",
        })
      )
    );

    const res = await POST(
      signedRequest(subscriptionCancelledPayload(victimSubscriptionId, { email: VICTIM_EMAIL }))
    );
    expect(res.status).toBe(200);

    const [victimRow] = await rowsForSubscription(victimSubscriptionId);
    expect(victimRow?.status, "the cancellation must land on the victim's row").toBe("cancelled");

    const [attackerRow] = await rowsForOrder("ord-attacker-plant");
    expect(attackerRow?.status, "the attacker's row must not be rewritten").toBe("completed");
    const attackerMetadata = JSON.parse(String(attackerRow?.metadata ?? "{}"));
    expect(attackerMetadata.webhook_event).toBe("order_created");
    expect(attackerMetadata.subscription_status).toBeUndefined();
  });

  it("a plant with no real subscription row still cannot be updated", async () => {
    // Same plant, but the victim's subscription was never created. The
    // handler must report the row as missing rather than fall through to the
    // attacker's order row.
    await POST(
      signedRequest(
        orderCreatedPayload("ord-attacker-plant-2", {
          email: ATTACKER_EMAIL,
          name: "Attacker",
          customData: { subscription_id: "sub-never-created" },
        })
      )
    );

    const res = await POST(
      signedRequest(subscriptionCancelledPayload("sub-never-created", { email: VICTIM_EMAIL }))
    );
    // 200, not 500: see the unresolvable-state suite below. What matters here
    // is that the attacker's row is untouched either way.
    expect(res.status).toBe(200);

    const [attackerRow] = await rowsForOrder("ord-attacker-plant-2");
    expect(attackerRow?.status).toBe("completed");
  });
});

/**
 * LAC-4803 item 2. Lemon Squeezy retries every non-2xx delivery. An event
 * naming a row we do not have cannot be fixed by a retry, so it used to burn
 * the whole retry schedule and leave the endpoint looking broken, which buried
 * the transient failures retries do fix.
 *
 * These pin the split: unresolvable state is answered 200 and reported at
 * error, and a transient failure still answers 500 so it still gets retried.
 */
/**
 * LAC-4803 item 3. Order ids and subscription ids are two independent Lemon
 * Squeezy sequences that both used to be written bare into payment.order_id,
 * which has a unique index over it. A subscription id equal to an existing
 * order id lost the ON CONFLICT race and was logged as a duplicate delivery,
 * so the subscription went unrecorded while the log said it already was.
 */
describe("POST /webhooks/lemonsqueezy — a subscription id cannot collide with an order id", () => {
  it("records a subscription whose id equals an existing order id", async () => {
    const collidingId = "900100";
    const errorSpy = vi.spyOn(logger, "error");

    await POST(signedRequest(orderCreatedPayload(collidingId)));
    const res = await POST(signedRequest(subscriptionCreatedPayload(collidingId)));

    expect(res.status).toBe(200);

    const [orderRow] = await rowsForOrder(collidingId);
    expect(JSON.parse(String(orderRow?.metadata ?? "{}")).webhook_event).toBe("order_created");

    const subRows = await rowsForSubscription(collidingId);
    expect(subRows, "the subscription must get its own row, not vanish").toHaveLength(1);
    expect(JSON.parse(String(subRows[0]?.metadata ?? "{}")).webhook_event).toBe(
      "subscription_created"
    );

    expect(
      errorSpy.mock.calls.some(([message]) => String(message).includes("NOT recorded")),
      "nothing collided, so nothing should be reported as unrecorded"
    ).toBe(false);
  });

  it("applies a status change to the subscription row, not the same-id order row", async () => {
    const collidingId = "900200";

    await POST(signedRequest(orderCreatedPayload(collidingId)));
    await POST(signedRequest(subscriptionCreatedPayload(collidingId)));
    const res = await POST(signedRequest(subscriptionCancelledPayload(collidingId)));

    expect(res.status).toBe(200);

    const [subRow] = await rowsForSubscription(collidingId);
    expect(subRow?.status, "the cancellation belongs to the subscription").toBe("cancelled");

    const [orderRow] = await rowsForOrder(collidingId);
    expect(orderRow?.status, "the order must not be cancelled by it").toBe("completed");
  });
});

describe("POST /webhooks/lemonsqueezy — a retry that cannot help is not requested", () => {
  it("a refund for an order we never recorded is acknowledged, not retried", async () => {
    const errorSpy = vi.spyOn(logger, "error");

    const res = await POST(signedRequest(orderRefundedPayload("ord-never-recorded")));

    expect(res.status, "retrying cannot create the row").toBe(200);
    expect(await rowsForOrder("ord-never-recorded")).toHaveLength(0);
    expect(
      errorSpy.mock.calls.some(
        ([message, context]) =>
          String(message).includes("no matching record") &&
          (context as Record<string, unknown>)?.orderId === "ord-never-recorded"
      ),
      "the unreconciled refund must be reported at error, not silently dropped"
    ).toBe(true);
  });

  it("a status change for a subscription we never recorded is acknowledged, not retried", async () => {
    const errorSpy = vi.spyOn(logger, "error");

    const res = await POST(signedRequest(subscriptionCancelledPayload("sub-never-recorded")));

    expect(res.status).toBe(200);
    expect(
      errorSpy.mock.calls.some(
        ([message, context]) =>
          String(message).includes("no matching record") &&
          (context as Record<string, unknown>)?.subscriptionId === "sub-never-recorded"
      ),
      "the unapplied cancellation must be reported at error"
    ).toBe(true);
  });

  it("a refund that fails transiently still asks to be retried", async () => {
    const orderId = "ord-refund-transient";
    await POST(signedRequest(orderCreatedPayload(orderId)));

    // A database fault, not missing state. This one a retry can fix, so the
    // 500 has to survive the new branch in the catch.
    const db = await import("@/server/db");
    const updateSpy = vi.spyOn(db.db as never, "update").mockImplementation(() => {
      throw new Error("connection terminated unexpectedly");
    });

    try {
      const res = await POST(signedRequest(orderRefundedPayload(orderId)));
      expect(res.status, "a transient failure must still be retried").toBe(500);
    } finally {
      updateSpy.mockRestore();
    }

    const [row] = await rowsForOrder(orderId);
    expect(row?.status, "the refund must not have been applied").toBe("completed");
  });
});

describe("POST /webhooks/lemonsqueezy — a collision that is not a redelivery is reported", () => {
  it("an order id held by another user is logged at error, not as already recorded", async () => {
    const orderId = "ord-squatted";
    const errorSpy = vi.spyOn(logger, "error");
    const infoSpy = vi.spyOn(logger, "info");

    // Somebody else's row already occupies this order id -- a squat through
    // the unauthenticated create action (LAC-4805), a subscription id that
    // collided, or another processor's order id.
    await getTestDb().insert(users).values({ id: "squatter", email: "squatter@example.com" });
    await getTestDb().insert(payments).values({
      userId: "squatter",
      orderId,
      amount: 0,
      status: "completed",
      processor: "lemonsqueezy",
    });

    const res = await POST(signedRequest(orderCreatedPayload(orderId)));
    expect(res.status).toBe(200);

    // The real buyer was not credited. That has to be visible.
    const rows = await rowsForOrder(orderId);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.userId).toBe("squatter");

    const reportedNotRecorded = errorSpy.mock.calls.some(
      (call) => typeof call[0] === "string" && call[0].includes("NOT recorded")
    );
    expect(reportedNotRecorded, "a cross-user collision must log at error").toBe(true);

    const reportedAsDuplicate = infoSpy.mock.calls.some(
      (call) => typeof call[0] === "string" && call[0].includes("skipping duplicate delivery")
    );
    expect(reportedAsDuplicate, "a cross-user collision is not a duplicate delivery").toBe(false);

    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("the checkout-success dual write is a duplicate, not a collision", async () => {
    // The success page records the same sale under processor "lemon-squeezy"
    // while this route writes "lemonsqueezy". Same buyer, same order: that
    // disagreement is the duplicate the single-column index exists to
    // collapse, so it must not read as a cross-user collision.
    const orderId = "ord-dual-write";
    await getTestDb().insert(payments).values({
      userId: BUYER_ID,
      orderId,
      amount: 0,
      status: "completed",
      processor: "lemon-squeezy",
    });

    const errorSpy = vi.spyOn(logger, "error");
    const infoSpy = vi.spyOn(logger, "info");
    const res = await POST(signedRequest(orderCreatedPayload(orderId)));

    expect(res.status).toBe(200);
    expect(
      errorSpy.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("NOT recorded")
      ),
      "the same buyer under a different processor string is not a collision"
    ).toBe(false);
    expect(
      infoSpy.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("skipping duplicate delivery")
      )
    ).toBe(true);
    expect(await rowsForOrder(orderId)).toHaveLength(1);

    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });

  it("a genuine redelivery is still logged as a duplicate, not an error", async () => {
    const orderId = "ord-redelivery-logging";

    await POST(signedRequest(orderCreatedPayload(orderId)));

    const errorSpy = vi.spyOn(logger, "error");
    const infoSpy = vi.spyOn(logger, "info");
    await POST(signedRequest(orderCreatedPayload(orderId)));

    expect(
      errorSpy.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("NOT recorded")
      ),
      "the same user re-delivering the same order is not a collision"
    ).toBe(false);
    expect(
      infoSpy.mock.calls.some(
        (call) => typeof call[0] === "string" && call[0].includes("skipping duplicate delivery")
      )
    ).toBe(true);

    errorSpy.mockRestore();
    infoSpy.mockRestore();
  });
});
