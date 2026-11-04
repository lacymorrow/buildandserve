/**
 * Spec for LAC-2362 — payment-webhook idempotency.
 *
 * The webhook handlers used to do check-then-insert with no database
 * uniqueness on `payments.orderId`, so two concurrent deliveries for the
 * same order could both pass the existence check and both insert. That is a
 * double credit: double product access and inflated revenue.
 *
 * The fix is a unique index on `payment.order_id` plus ON CONFLICT DO
 * NOTHING at every insert site. These tests pin both halves: the index has
 * to exist in the pushed schema, and `createPayment` has to stay safe to
 * call twice.
 */

import { sql } from "drizzle-orm";
import { afterEach, describe, expect, it } from "vitest";
import { payments, users } from "@/server/db/schema";
import { PaymentService } from "@/server/services/payment-service";
import { getTestDb, truncateAllTables } from "../../../helpers/test-db";

const USER_ID = "idem-user";
const ORDER_ID = "ORDER-DUPLICATED";

async function seedUser() {
  await getTestDb().insert(users).values({ id: USER_ID, email: "idem@shipkit.test" });
}

async function rowsForOrder(orderId: string) {
  return await getTestDb()
    .select()
    .from(payments)
    .where(sql`order_id = ${orderId}`);
}

function paymentValues(overrides: Record<string, unknown> = {}) {
  return {
    userId: USER_ID,
    orderId: ORDER_ID,
    processorOrderId: ORDER_ID,
    amount: 100,
    status: "paid",
    processor: "stripe",
    ...overrides,
  };
}

afterEach(async () => {
  await truncateAllTables();
});

describe("payment.order_id uniqueness", () => {
  it("a UNIQUE index exists covering order_id", async () => {
    const rows = await getTestDb().execute(sql`
      SELECT i.relname AS index_name
      FROM pg_index ix
      JOIN pg_class t ON t.oid = ix.indrelid
      JOIN pg_class i ON i.oid = ix.indexrelid
      JOIN pg_attribute a ON a.attrelid = t.oid AND a.attnum = ANY(ix.indkey)
      WHERE t.relname LIKE '%payment%'
        AND ix.indisunique
        AND a.attname = 'order_id'
    `);
    expect(rows.length).toBeGreaterThan(0);
  });

  it("a second raw INSERT of the same order_id is rejected", async () => {
    await seedUser();
    const db = getTestDb();

    await db.insert(payments).values(paymentValues());

    await expect(db.insert(payments).values(paymentValues())).rejects.toThrow(/unique|duplicate/i);
  });

  it("the index is keyed on order_id alone, so a differing processor string still conflicts", async () => {
    // The webhook writes processor "lemonsqueezy" and the checkout success
    // page writes "lemon-squeezy" for the same sale. A composite
    // (processor, order_id) key would let that pair through as two rows.
    await seedUser();
    const db = getTestDb();

    await db.insert(payments).values(paymentValues({ processor: "lemonsqueezy" }));

    await expect(
      db.insert(payments).values(paymentValues({ processor: "lemon-squeezy" }))
    ).rejects.toThrow(/unique|duplicate/i);
  });

  it("leaves rows with a NULL order_id alone", async () => {
    // Postgres treats NULLs as distinct, so legacy rows that never got an
    // order_id must not start colliding with each other.
    await seedUser();
    const db = getTestDb();

    await db.insert(payments).values(paymentValues({ orderId: null, processorOrderId: null }));
    await db.insert(payments).values(paymentValues({ orderId: null, processorOrderId: null }));

    const rows = await db
      .select()
      .from(payments)
      .where(sql`order_id IS NULL`);
    expect(rows.length).toBe(2);
  });
});

describe("PaymentService.createPayment is idempotent", () => {
  it("records one row when called twice for the same order", async () => {
    await seedUser();

    const first = await PaymentService.createPayment({
      userId: USER_ID,
      orderId: ORDER_ID,
      amount: 100,
      status: "completed",
      processor: "lemonsqueezy",
    });
    const second = await PaymentService.createPayment({
      userId: USER_ID,
      orderId: ORDER_ID,
      amount: 100,
      status: "completed",
      processor: "lemonsqueezy",
    });

    expect(await rowsForOrder(ORDER_ID)).toHaveLength(1);
    expect(first?.id).toBeDefined();
    expect(second?.id).toBe(first?.id);
  });

  it("returns the existing row rather than null on a duplicate", async () => {
    // src/server/actions/payments.ts throws "Failed to create payment" on a
    // null return, so a provider retry must not come back empty.
    await seedUser();

    await PaymentService.createPayment({
      userId: USER_ID,
      orderId: ORDER_ID,
      amount: 100,
      status: "completed",
      processor: "lemonsqueezy",
    });
    const retry = await PaymentService.createPayment({
      userId: USER_ID,
      orderId: ORDER_ID,
      amount: 100,
      status: "completed",
      processor: "lemonsqueezy",
    });

    expect(retry).not.toBeNull();
    expect(retry?.orderId).toBe(ORDER_ID);
  });

  it("records one row when two deliveries race", async () => {
    await seedUser();

    const call = () =>
      PaymentService.createPayment({
        userId: USER_ID,
        orderId: ORDER_ID,
        amount: 100,
        status: "completed",
        processor: "lemonsqueezy",
      });

    const results = await Promise.all([call(), call(), call(), call()]);

    expect(await rowsForOrder(ORDER_ID)).toHaveLength(1);
    for (const result of results) {
      expect(result, "no caller may get null back").not.toBeNull();
    }
  });
});
