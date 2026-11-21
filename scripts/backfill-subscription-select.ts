/**
 * Pure row selection for backfill-subscription-updated-at.ts (LAC-8802).
 *
 * The ordering guard keys on payments.order_id: `sub-<id>`, or the bare
 * numeric id on rows from before the prefix existed (handleSubscriptionStatusChange
 * matches [sub-<id>, <id>]). Select on that, not on metadata.webhook_event:
 * invoice rows (`subscription_payment_*`, orderId `<sub>-<invoice>`) are never
 * read by the guard, and a `sub-` row can lack webhook_event.
 */

export interface SubscriptionRowRef {
  /** Subscription id taken from the order id. */
  subscriptionId: string;
  /** metadata.subscription_id when present and different from the order id. */
  metaDisagrees: string | null;
}

const SUB_ORDER_ID = /^(?:sub-)?([0-9]+)$/;

export const selectSubscriptionRow = (
  orderId: string | null,
  meta: Record<string, unknown>
): SubscriptionRowRef | null => {
  const match = orderId ? SUB_ORDER_ID.exec(orderId) : null;
  if (!match) return null;
  const subscriptionId = match[1];
  const raw = meta.subscription_id;
  const fromMeta = typeof raw === "string" || typeof raw === "number" ? String(raw) : null;
  if (!orderId?.startsWith("sub-")) {
    // Order rows (`order_created`) are bare numeric too. Without this check a
    // colliding order id would take a foreign subscription's updated_at.
    const event = typeof meta.webhook_event === "string" ? meta.webhook_event : "";
    if (event.startsWith("order_")) return null;
    const isSubEvent =
      event.startsWith("subscription_") && !event.startsWith("subscription_payment_");
    if (!isSubEvent && fromMeta !== subscriptionId) return null;
  }
  return {
    subscriptionId,
    metaDisagrees: fromMeta !== null && fromMeta !== subscriptionId ? fromMeta : null,
  };
};

export interface StatusComparison {
  stored: string | null;
  ls: string | null;
  cancelled: boolean | null;
  mismatch: boolean;
}

/** A mismatch means a webhook was lost. Missing on either side counts. */
export const compareStatus = (
  meta: Record<string, unknown>,
  ls: { status: string | null; cancelled: boolean | null }
): StatusComparison => {
  const stored = typeof meta.subscription_status === "string" ? meta.subscription_status : null;
  return {
    stored,
    ls: ls.status,
    cancelled: ls.cancelled,
    mismatch: stored === null || ls.status === null || stored !== ls.status,
  };
};
