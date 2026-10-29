/**
 * The transitional legacy-key fallbacks (LAC-4803).
 *
 * LAC-4803 moved two write paths onto new keys. Rows written before it are
 * still on the old ones, and the backfill is a manual script, so every read
 * path that changed keeps a fallback to the old key. Each fallback is one
 * extra array element or one extra WHERE, invisible to a reader and easy to
 * drop by accident, and the cost of dropping one is a refund or a
 * cancellation that silently stops being applied.
 *
 * So each is pinned here, on the row shape that actually exists in a store
 * that imported its history before the fix:
 *
 * 1. The importer wrote `order_id = attributes.identifier` and the numeric id
 *    into `processor_order_id`. order_refunded carries the numeric id, so it
 *    misses the row on order_id and has to retry on processor_order_id.
 *
 * 2. Subscription rows were written with a bare subscription id, not
 *    "sub-<id>". A status change has to still find those.
 *
 * Both fallbacks are temporary. When the backfill has run everywhere and
 * these tests are deleted, delete the fallbacks with them.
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

const BUYER_ID = "buyer-legacy-user";
const BUYER_EMAIL = "buyer-legacy@example.com";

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

function subscriptionCancelledPayload(subscriptionId: string): object {
  return {
    meta: { event_name: "subscription_cancelled", test_mode: true },
    data: {
      type: "subscriptions",
      id: subscriptionId,
      attributes: {
        user_email: BUYER_EMAIL,
        status: "cancelled",
        cancelled: true,
        ends_at: new Date().toISOString(),
      },
    },
  };
}

/**
 * A row exactly as the pre-LAC-4803 importer wrote it: keyed on the order
 * identifier, with the numeric order id parked in processor_order_id.
 */
async function seedImporterKeyedOrder(identifier: string, numericOrderId: string) {
  await getTestDb()
    .insert(payments)
    .values({
      userId: BUYER_ID,
      orderId: identifier,
      processorOrderId: numericOrderId,
      amount: 24900,
      status: "completed",
      processor: "lemonsqueezy",
      productName: "Test Plan",
      metadata: JSON.stringify({ order_identifier: identifier }),
    });
}

async function rowsForOrder(orderId: string) {
  return await getTestDb().select().from(payments).where(eq(payments.orderId, orderId));
}

beforeEach(async () => {
  await getTestDb().insert(users).values({ id: BUYER_ID, email: BUYER_EMAIL });
});

afterEach(async () => {
  await truncateAllTables();
});

describe("POST /webhooks/lemonsqueezy — a refund finds an importer-keyed row", () => {
  it("refunds a row still keyed on the order identifier", async () => {
    const identifier = "A1B2C3D4";
    const numericOrderId = "900001";
    const errorSpy = vi.spyOn(logger, "error");

    await seedImporterKeyedOrder(identifier, numericOrderId);

    const res = await POST(signedRequest(orderRefundedPayload(numericOrderId)));

    expect(res.status).toBe(200);

    const [row] = await rowsForOrder(identifier);
    expect(row?.status, "the payment is resolvable, just under the other key").toBe("refunded");

    expect(
      errorSpy.mock.calls.some(([message]) => String(message).includes("no matching record")),
      "a row that exists must not be reported as unresolvable"
    ).toBe(false);

    errorSpy.mockRestore();
  });

  it("does not refund another processor's row holding the same id", async () => {
    const numericOrderId = "900002";

    // A Stripe row whose own id happens to equal the Lemon Squeezy order id.
    // The fallback is scoped by processor, so this must be untouched -- and
    // the Lemon Squeezy event must still read as unresolvable.
    await getTestDb()
      .insert(payments)
      .values({
        userId: BUYER_ID,
        orderId: `cs_test_${numericOrderId}`,
        processorOrderId: numericOrderId,
        amount: 1000,
        status: "completed",
        processor: "stripe",
        productName: "Other Plan",
      });

    const res = await POST(signedRequest(orderRefundedPayload(numericOrderId)));

    expect(res.status, "still nothing a retry can fix").toBe(200);

    const [row] = await rowsForOrder(`cs_test_${numericOrderId}`);
    expect(row?.status, "a Stripe sale is not refunded by a Lemon Squeezy event").toBe("completed");
  });
});

describe("POST /webhooks/lemonsqueezy — a status change finds a bare-keyed subscription", () => {
  it("cancels a subscription row written before the sub- prefix", async () => {
    const subscriptionId = "700001";
    const errorSpy = vi.spyOn(logger, "error");

    // Pre-prefix shape: the bare subscription id in order_id, no "sub-".
    await getTestDb()
      .insert(payments)
      .values({
        userId: BUYER_ID,
        orderId: subscriptionId,
        amount: 4900,
        status: "completed",
        processor: "lemonsqueezy",
        productName: "Test Plan",
        metadata: JSON.stringify({ subscription_id: subscriptionId }),
      });

    const res = await POST(signedRequest(subscriptionCancelledPayload(subscriptionId)));

    expect(res.status).toBe(200);

    const [row] = await rowsForOrder(subscriptionId);
    expect(row?.status, "a pre-prefix subscription must still get its cancellation").toBe(
      "cancelled"
    );

    expect(
      errorSpy.mock.calls.some(([message]) => String(message).includes("no matching record")),
      "the row exists under the old key"
    ).toBe(false);

    errorSpy.mockRestore();
  });
});
