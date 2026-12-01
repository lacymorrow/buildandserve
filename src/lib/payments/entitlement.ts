import { paymentMetadataGrantsEntitlement } from "@/lib/payments/test-mode";

/**
 * Payment statuses that grant entitlement.
 *
 * This is an allowlist on purpose. A status no code here recognises must not
 * hand out access, so new or misspelled values fail closed. `completed` is
 * what the verified webhook and the provider imports write, `paid` is what
 * historical rows carry, and `active` is what the Stripe provider writes for a
 * live subscription. `refunded`, `cancelled`, `pending`, `expired`, `unpaid`
 * and `past_due` are absent deliberately -- a refunded order used to keep
 * granting access forever because nothing on the read path looked at status.
 */
export const PAID_PAYMENT_STATUSES: readonly string[] = ["completed", "paid", "active"];

/**
 * True when this payment status grants access.
 *
 * Applied per row on top of the `inArray(payments.status, ...)` filter the
 * queries below already use. The redundancy is deliberate: this is the gate
 * between a free account and paid content, so it does not rest on one `where`
 * clause surviving every future edit to these queries. It is also the only
 * layer that can be tested without a real Postgres.
 */
export const grantsEntitlement = (status: string | null | undefined): boolean =>
  PAID_PAYMENT_STATUSES.includes(status ?? "");

export const parsePaymentMetadata = (raw: unknown): Record<string, unknown> => {
  if (typeof raw !== "string" || raw.length === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    return parsed !== null && typeof parsed === "object" ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
};

/**
 * True when a `payments` row may grant access: right status, and not a
 * test-mode order on a production deployment.
 *
 * Both halves live here so a read path cannot pick up one guard and miss the
 * other. Callers parse metadata anyway to match product and order ids, so
 * passing the parsed object costs nothing.
 *
 * @see `@/lib/payments/test-mode` for why test-mode rows are recorded and then
 * excluded rather than rejected at the webhook (LAC-4890)
 */
export const rowGrantsEntitlement = (
  status: string | null | undefined,
  metadata: Record<string, unknown>
): boolean => grantsEntitlement(status) && paymentMetadataGrantsEntitlement(metadata);
