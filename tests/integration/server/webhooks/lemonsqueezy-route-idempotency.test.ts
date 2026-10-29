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
import { payments, users } from "@/server/db/schema";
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
        refunded: true,
        refunded_at: new Date().toISOString(),
        total: 24900,
        total_usd: 24900,
      },
    },
  };
}

function subscriptionCreatedPayload(subscriptionId: string, who: Identity = {}): object {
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

beforeEach(async () => {
  // Seed the buyer so every POST below takes the "found existing user"
  // branch of findOrCreateUser. That keeps these tests on their actual
  // subject -- the payment insert -- instead of also exercising concurrent
  // first-time user creation, which contends on its own transaction in
  // user-service and is covered by lemonsqueezy-find-or-create-user.test.ts.
  await getTestDb().insert(users).values({ id: BUYER_ID, email: BUYER_EMAIL });
});

afterEach(async () => {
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
    expect(await rowsForOrder(subscriptionId)).toHaveLength(1);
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
    const [row] = await rowsForOrder(subscriptionId);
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

    const [victimRow] = await rowsForOrder(victimSubscriptionId);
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
    expect(res.status, "a missing subscription row is a processing error").toBe(500);

    const [attackerRow] = await rowsForOrder("ord-attacker-plant-2");
    expect(attackerRow?.status).toBe("completed");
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
