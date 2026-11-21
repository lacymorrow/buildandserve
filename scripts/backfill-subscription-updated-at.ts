/**
 * Arm the subscription ordering guard on rows written before it shipped (LAC-8754).
 *
 * handleSubscriptionStatusChange drops an event whose attributes.updated_at is
 * older than metadata.updated_at on the stored row. A row with no
 * metadata.updated_at is fail-open: the guard has nothing to compare against,
 * so a replayed "active" event can still undo a cancellation. This seeds the
 * missing value.
 *
 * WHICH VALUE, AND WHY NOT A LOCAL ONE. The guard compares Lemon Squeezy's
 * clock (attributes.updated_at) with the stored value. payments.updated_at and
 * metadata.last_updated are OUR clock, stamped when we processed the event.
 * They land later than the LS timestamp of the event they record, and a
 * delayed or retried delivery means the next real LS event can carry a
 * timestamp earlier than our stamp. Seed that and the guard drops a legitimate
 * event, forever: a fail-open row becomes a frozen one, which is worse than
 * the gap this closes. So this script never writes a local timestamp. It asks
 * Lemon Squeezy for the subscription's own attributes.updated_at and stores
 * that, the same value the next webhook will be compared against. A row whose
 * subscription cannot be fetched (404, test-mode subscription under a
 * live-mode key, no id) is reported and left fail-open.
 *
 * Rows are selected on order_id (`sub-<id>` or bare `<id>`), the key the guard
 * reads. Invoice rows (`<sub>-<invoice>`) are excluded. The report also shows
 * stored status vs Lemon Squeezy status and lists mismatches (lost webhooks).
 *
 * Dry run by default. Nothing is written without --apply. The dry run still
 * calls the Lemon Squeezy API (read only) and reads the database (read only).
 *
 *   bun run db:backfill-subscription-updated-at            # report
 *   bun run db:backfill-subscription-updated-at --apply    # write
 *
 * Check what you are pointed at before --apply. The npm script runs under
 * `dotenv -e .env`, so the target is whatever DATABASE_URL that file holds,
 * not what you exported in the shell.
 *
 * Writes touch one key, metadata.updated_at, inside a transaction that locks
 * the row and re-checks it is still unset, so a webhook that arrives between
 * the read and the write wins and the script skips that row. Status, other
 * metadata keys and every other column are left as they are.
 *
 * The report ends with a census of Lemon Squeezy order rows that read
 * "completed" while Lemon Squeezy says the order was refunded (the bug behind
 * LAC-5993 meant order_refunded may never have run). Report only; this script
 * never changes a status.
 */
import { eq, inArray } from "drizzle-orm";
import { db } from "@/server/db";
import { payments } from "@/server/db/schema";
import {
  compareStatus,
  selectSubscriptionRow,
  type StatusComparison,
} from "./backfill-subscription-select";

const APPLY = process.argv.includes("--apply");

const PROCESSORS = ["lemonsqueezy", "lemon-squeezy"];
const API = "https://api.lemonsqueezy.com/v1";

interface Lookup {
  /** ISO timestamp from Lemon Squeezy, or null with a reason. */
  value: string | null;
  reason?: string;
  status?: string | null;
  cancelled?: boolean | null;
}

const apiKey = process.env.LEMONSQUEEZY_API_KEY;

const lsGet = async (path: string): Promise<{ status: number; body: any }> => {
  const response = await fetch(`${API}${path}`, {
    headers: {
      Accept: "application/vnd.api+json",
      Authorization: `Bearer ${apiKey}`,
    },
  });
  const body = response.ok ? await response.json() : null;
  return { status: response.status, body };
};

const parseMetadata = (raw: string | null): Record<string, unknown> | null => {
  try {
    const parsed = JSON.parse(raw ?? "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
};

const fetchSubscriptionUpdatedAt = async (id: string): Promise<Lookup> => {
  const { status, body } = await lsGet(`/subscriptions/${id}`);
  if (status !== 200) return { value: null, reason: `LS returned ${status}` };
  const at: unknown = body?.data?.attributes?.updated_at;
  if (typeof at !== "string" || Number.isNaN(Date.parse(at))) {
    return { value: null, reason: "LS body has no parseable updated_at" };
  }
  const attrs = body?.data?.attributes;
  return {
    value: at,
    status: typeof attrs?.status === "string" ? attrs.status : null,
    cancelled: typeof attrs?.cancelled === "boolean" ? attrs.cancelled : null,
  };
};

async function main() {
  if (!db) {
    console.error("No database handle. Set DATABASE_URL and retry.");
    process.exit(1);
  }
  if (!apiKey) {
    console.error("LEMONSQUEEZY_API_KEY is not set. It is the only safe source for updated_at.");
    process.exit(1);
  }

  const rows = await db
    .select({
      id: payments.id,
      orderId: payments.orderId,
      status: payments.status,
      metadata: payments.metadata,
    })
    .from(payments)
    .where(inArray(payments.processor, PROCESSORS))
    .orderBy(payments.id);

  console.info(`${rows.length} Lemon Squeezy payment row(s) in total.`);

  const candidates: {
    id: number;
    orderId: string | null;
    meta: Record<string, unknown>;
    subscriptionId: string;
    metaDisagrees: string | null;
  }[] = [];
  const armed: number[] = [];
  const unreadable: number[] = [];

  for (const row of rows) {
    const meta = parseMetadata(row.metadata);
    if (!meta) {
      unreadable.push(row.id);
      continue;
    }
    // Select on the key the guard reads (order_id), not webhook_event.
    const ref = selectSubscriptionRow(row.orderId, meta);
    if (!ref) continue;
    if (typeof meta.updated_at === "string" && !Number.isNaN(Date.parse(meta.updated_at))) {
      armed.push(row.id);
      continue;
    }
    candidates.push({ id: row.id, orderId: row.orderId, meta, ...ref });
  }

  console.info(`  ${armed.length} subscription row(s) already carry metadata.updated_at.`);
  console.info(`  ${candidates.length} subscription row(s) are fail-open.`);
  if (unreadable.length > 0) {
    console.info(
      `  ${unreadable.length} row(s) have unparseable metadata (ids ${unreadable.join(", ")}).`
    );
  }

  const resolved: { id: number; orderId: string | null; value: string }[] = [];
  const statusRows: { id: number; orderId: string | null; cmp: StatusComparison }[] = [];
  const idDisagree: { id: number; orderId: string | null; meta: string }[] = [];
  const skipped: { id: number; orderId: string | null; reason: string }[] = [];

  for (const candidate of candidates) {
    const { subscriptionId } = candidate;
    if (candidate.metaDisagrees) {
      idDisagree.push({
        id: candidate.id,
        orderId: candidate.orderId,
        meta: candidate.metaDisagrees,
      });
    }
    const lookup = await fetchSubscriptionUpdatedAt(subscriptionId);
    if (lookup.value) {
      resolved.push({ id: candidate.id, orderId: candidate.orderId, value: lookup.value });
      statusRows.push({
        id: candidate.id,
        orderId: candidate.orderId,
        cmp: compareStatus(candidate.meta, {
          status: lookup.status ?? null,
          cancelled: lookup.cancelled ?? null,
        }),
      });
    } else {
      skipped.push({
        id: candidate.id,
        orderId: candidate.orderId,
        reason: `${lookup.reason} (subscription ${subscriptionId})`,
      });
    }
  }

  if (statusRows.length > 0) {
    console.info(
      "\nStored status vs Lemon Squeezy (stored metadata.subscription_status | LS status | LS cancelled):"
    );
    for (const row of statusRows) {
      const { stored, ls, cancelled, mismatch } = row.cmp;
      console.info(
        `  payment ${row.id} (${row.orderId ?? "null"}): ${stored ?? "unset"} | ${ls ?? "unknown"} | ${cancelled ?? "unknown"}${mismatch ? "  MISMATCH" : ""}`
      );
    }
    const bad = statusRows.filter((row) => row.cmp.mismatch);
    console.info(
      `  ${bad.length} mismatch(es): a webhook was lost for these rows. Arming does not fix their status.`
    );
    for (const row of bad) console.info(`    payment ${row.id} (${row.orderId ?? "null"})`);
  }
  if (idDisagree.length > 0) {
    console.info("\nmetadata.subscription_id disagrees with order_id (order_id used):");
    for (const row of idDisagree)
      console.info(`  payment ${row.id} (${row.orderId ?? "null"}): metadata says ${row.meta}`);
  }

  if (resolved.length > 0) {
    console.info("\nWould set metadata.updated_at:");
    for (const row of resolved) {
      console.info(`  payment ${row.id} (${row.orderId ?? "null"}): ${row.value}`);
    }
  }
  if (skipped.length > 0) {
    console.info("\nLeft fail-open, could not source a Lemon Squeezy timestamp:");
    for (const row of skipped) {
      console.info(`  payment ${row.id} (${row.orderId ?? "null"}): ${row.reason}`);
    }
  }

  if (!APPLY) {
    console.info(`\nDry run. Re-run with --apply to write ${resolved.length} row(s).`);
  } else if (resolved.length > 0) {
    let written = 0;
    const lost: number[] = [];
    for (const row of resolved) {
      await db.transaction(async (tx) => {
        const [locked] = await tx
          .select({ metadata: payments.metadata })
          .from(payments)
          .where(eq(payments.id, row.id))
          .for("update");
        const meta = parseMetadata(locked?.metadata ?? null);
        // A webhook armed the row since we read it. It wins.
        if (!meta || typeof meta.updated_at === "string") {
          lost.push(row.id);
          return;
        }
        await tx
          .update(payments)
          .set({ metadata: JSON.stringify({ ...meta, updated_at: row.value }) })
          .where(eq(payments.id, row.id));
        written += 1;
      });
    }
    console.info(`\nWrote metadata.updated_at on ${written} row(s).`);
    if (lost.length > 0) {
      console.info(`Skipped ${lost.length} row(s) a webhook changed first: ${lost.join(", ")}.`);
    }
  }

  // Census: order rows still "completed" that Lemon Squeezy has refunded.
  const orderRows = rows.filter(
    (row) => row.status === "completed" && row.orderId && /^[0-9]+$/.test(row.orderId)
  );
  const stuck: { id: number; orderId: string }[] = [];
  const unchecked: { id: number; reason: string }[] = [];
  for (const row of orderRows) {
    const { status, body } = await lsGet(`/orders/${row.orderId}`);
    if (status !== 200) {
      unchecked.push({ id: row.id, reason: `LS returned ${status}` });
    } else if (
      body?.data?.attributes?.refunded === true ||
      body?.data?.attributes?.status === "refunded"
    ) {
      stuck.push({ id: row.id, orderId: row.orderId as string });
    }
  }
  console.info(
    `\nRefund census: ${orderRows.length} completed order row(s) checked, ${stuck.length} refunded at Lemon Squeezy but still "completed".`
  );
  for (const row of stuck) console.info(`  payment ${row.id} (order ${row.orderId})`);
  if (unchecked.length > 0) {
    console.info(`  ${unchecked.length} could not be checked:`);
    for (const row of unchecked) console.info(`    payment ${row.id}: ${row.reason}`);
  }

  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
