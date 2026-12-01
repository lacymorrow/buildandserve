/**
 * Repoint Lemon Squeezy payment rows onto the canonical order id (LAC-4803).
 *
 * The admin importer used to write `payment.order_id = attributes.identifier`
 * while the webhook wrote the numeric order id. One sale touched by both ended
 * up as two rows under two different keys, and the unique index on order_id
 * could not see them as the same order.
 *
 * The importer also wrote the numeric id into `processor_order_id`, so the
 * correct key is already on every affected row and this needs no API calls:
 * set order_id to processor_order_id wherever the two disagree.
 *
 * Dry run by default. Nothing is written without --apply.
 *
 *   bun run db:backfill-order-ids            # report
 *   bun run db:backfill-order-ids --apply    # write
 *
 * Check what you are pointed at before --apply. The npm script runs under
 * `dotenv -e .env`, so the target is whatever DATABASE_URL that file holds,
 * not what you exported in the shell. To aim it somewhere else, run tsx
 * directly: `DATABASE_URL=... bunx tsx scripts/backfill-payment-order-ids.ts`.
 *
 * Rows whose canonical id is already held by a *different* row are left alone
 * and listed at the end. Those are the genuine import-then-webhook duplicates,
 * and collapsing them means deleting a payment row, which is not a call a
 * script should make. Reconcile those by hand.
 *
 * Rows whose processor_order_id is not shaped like a Lemon Squeezy order id
 * are skipped and listed too: the whole premise is that that column holds the
 * canonical id, and a row that breaks it would be repointed onto a wrong key.
 */
import { and, eq, inArray, isNotNull, sql } from "drizzle-orm";
import { db } from "@/server/db";
import { payments } from "@/server/db/schema";

const APPLY = process.argv.includes("--apply");

// Both strings the Lemon Squeezy write paths use for the processor column.
const PROCESSORS = ["lemonsqueezy", "lemon-squeezy"];

// Lemon Squeezy order ids are integers; attributes.identifier is a hyphenated
// hex string. Every writer in the tree today puts the numeric id in
// processor_order_id, which is why that column is the source of truth here --
// but nothing in the schema enforces it. A future writer that puts an
// identifier there would make this script overwrite correct keys with wrong
// ones, so check the shape instead of trusting the column.
const CANONICAL_ORDER_ID = /^[0-9]+$/;

async function main() {
  if (!db) {
    console.error("No database handle. Set DATABASE_URL and retry.");
    process.exit(1);
  }

  // Rows where the two id columns disagree. IS DISTINCT FROM rather than <>
  // so a NULL order_id still counts as a mismatch worth repointing.
  const candidates = await db
    .select({
      id: payments.id,
      orderId: payments.orderId,
      processorOrderId: payments.processorOrderId,
    })
    .from(payments)
    .where(
      and(
        inArray(payments.processor, PROCESSORS),
        isNotNull(payments.processorOrderId),
        sql`${payments.orderId} IS DISTINCT FROM ${payments.processorOrderId}`
      )
    )
    .orderBy(payments.id);

  if (candidates.length === 0) {
    console.info("No Lemon Squeezy rows are keyed on the wrong order id. Nothing to do.");
    process.exit(0);
  }

  // Rows whose canonical id is not shaped like one. Reported, never written.
  const unexpected: typeof candidates = [];
  const typed: { id: number; orderId: string | null; target: string }[] = [];

  for (const row of candidates) {
    if (row.processorOrderId && CANONICAL_ORDER_ID.test(row.processorOrderId)) {
      typed.push({ id: row.id, orderId: row.orderId, target: row.processorOrderId });
    } else {
      unexpected.push(row);
    }
  }

  // Which canonical ids are already taken, and by which row. Checked up front
  // so a collision is reported rather than hit as a unique-index violation.
  const holders =
    typed.length === 0
      ? []
      : await db
          .select({ id: payments.id, orderId: payments.orderId })
          .from(payments)
          .where(
            inArray(
              payments.orderId,
              typed.map((row) => row.target)
            )
          );

  const holderByOrderId = new Map(holders.map((row) => [row.orderId, row.id]));

  const movable: typeof typed = [];
  const blocked: { row: (typeof typed)[number]; heldBy: number }[] = [];

  // Two candidates can want the same canonical id without either being a
  // holder -- a legacy row with order_id NULL alongside the importer row for
  // the same sale. They are a duplicate pair like any other, so the first
  // claims the id and the rest are reported, not written.
  const claimedInBatch = new Map<string, number>();

  for (const row of typed) {
    const heldBy = holderByOrderId.get(row.target) ?? claimedInBatch.get(row.target);
    if (heldBy === undefined || heldBy === row.id) {
      claimedInBatch.set(row.target, row.id);
      movable.push(row);
    } else {
      blocked.push({ row, heldBy });
    }
  }

  console.info(`${candidates.length} Lemon Squeezy row(s) keyed on the wrong order id.`);
  console.info(`  ${movable.length} can be repointed.`);
  console.info(`  ${blocked.length} collide with a row that already holds the canonical id.`);
  if (unexpected.length > 0) {
    console.info(
      `  ${unexpected.length} row(s) have a processor_order_id that is not a numeric order id.`
    );
  }

  if (movable.length > 0) {
    console.info("\nRepointable:");
    for (const row of movable) {
      console.info(`  payment ${row.id}: ${row.orderId ?? "(null)"} -> ${row.target}`);
    }
  }

  if (!APPLY) {
    console.info(`\nDry run. Re-run with --apply to write ${movable.length} row(s).`);
  } else if (movable.length > 0) {
    // One statement per row, each its own transaction. A single UPDATE over
    // the whole set is all-or-nothing: one unique violation -- a webhook
    // inserting the canonical id between the holder check above and the write
    // -- aborts the statement and repoints nothing, including the rows that
    // were fine. Per row, a late collision costs that row only, and it is
    // reported with the rest rather than thrown.
    let written = 0;
    const raced: { row: (typeof typed)[number]; message: string }[] = [];

    for (const row of movable) {
      try {
        await db
          .update(payments)
          .set({ orderId: row.target, updatedAt: new Date() })
          .where(eq(payments.id, row.id));
        written += 1;
      } catch (error) {
        raced.push({ row, message: error instanceof Error ? error.message : String(error) });
      }
    }

    console.info(`\nRepointed ${written} row(s).`);

    if (raced.length > 0) {
      console.info(`\n${raced.length} row(s) failed to write:`);
      for (const { row, message } of raced) {
        console.info(`  payment ${row.id} -> ${row.target}: ${message}`);
      }
      console.info("\nRe-run to pick these up, or reconcile them with the collisions below.");
    }
  } else {
    console.info("\nNothing to write.");
  }

  if (blocked.length > 0) {
    console.info("\nLeft alone, reconcile by hand:");
    for (const { row, heldBy } of blocked) {
      console.info(
        `  payment ${row.id} (order_id ${row.orderId ?? "(null)"}) wants ${row.target}, held by payment ${heldBy}`
      );
    }
    console.info(
      "\nEach pair is one sale recorded twice, once by the importer and once by\n" +
        "the webhook. Decide which row to keep (usually the one with the richer\n" +
        "metadata), delete the other, then re-run."
    );
  }

  if (unexpected.length > 0) {
    console.info("\nSkipped, processor_order_id is not a numeric Lemon Squeezy order id:");
    for (const row of unexpected) {
      console.info(
        `  payment ${row.id}: order_id ${row.orderId ?? "(null)"}, ${row.processorOrderId}`
      );
    }
    console.info(
      "\nThis script assumes processor_order_id holds the canonical numeric id.\n" +
        "These rows break that assumption, so writing them could overwrite a\n" +
        "correct key. Find the writer that produced them before touching these."
    );
  }

  process.exit(0);
}

void main().catch((error) => {
  console.error("Backfill failed", error);
  process.exit(1);
});
