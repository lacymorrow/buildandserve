import { siteConfig } from "@/config/site-config";
import { parsePaymentMetadata } from "@/lib/payments/entitlement";
import { PaymentService } from "@/server/services/payment-service";
import { findUsersByEmail } from "@/server/services/user-identity";

/**
 * Who owns ShipKit, answered from our own payment rows.
 *
 * Lemon Squeezy stops processing on 31 March 2027 and its API goes with it, so
 * nothing here may call it. Its buyers live on as `payment` rows written by the
 * old webhook, and `PaymentService` reads them with the paid-status allowlist
 * and the test-mode guard applied per row.
 */

/** True when the user holds a paid ShipKit order, matched by the configured variant id. */
export const hasPurchasedShipkit = async (userId: string): Promise<boolean> => {
  if (!userId) {
    return false;
  }
  const variantId = siteConfig.store.products.shipkit ?? "";
  if (!variantId) {
    return false;
  }
  return PaymentService.hasUserPurchasedVariant({ userId, variantId });
};

/**
 * True when `email` owns the paid ShipKit order `orderReference`.
 *
 * Backs the session-less `/api/download?email=...&orderId=...` link that went
 * out in Lemon Squeezy receipts. The email and order reference are the whole
 * proof, so the row must belong to an account with that email, be paid, live,
 * and carry the ShipKit variant.
 */
export const orderGrantsShipkit = async (
  email: string,
  orderReference: string
): Promise<boolean> => {
  const normalizedEmail = email.trim().toLowerCase();
  if (!normalizedEmail || !orderReference.trim()) {
    return false;
  }
  const variantId = siteConfig.store.products.shipkit ?? "";
  if (!variantId) {
    return false;
  }
  const owners = await findUsersByEmail(normalizedEmail);
  for (const owner of owners) {
    const payment = await PaymentService.findUserPaymentByOrderReference({
      userId: owner.id,
      orderReference,
    });
    if (!payment) {
      continue;
    }
    const metadata = parsePaymentMetadata(payment.metadata);
    // Receipts carried the random order identifier. The numeric processor
    // order id is sequential, so email + a guessed number must not unlock.
    const identifier = metadata.order_identifier ?? metadata.orderIdentifier;
    const reference = orderReference.trim();
    if (payment.orderId !== reference && identifier !== reference) {
      continue;
    }
    const rowVariant = metadata.variant_id ?? metadata.variantId;
    if (
      (typeof rowVariant === "string" || typeof rowVariant === "number") &&
      String(rowVariant).trim() === variantId
    ) {
      return true;
    }
  }
  return false;
};
