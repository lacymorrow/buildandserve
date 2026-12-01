/**
 * Test-mode orders and what they are allowed to unlock.
 *
 * LemonSqueezy stamps every webhook and every order in its API with
 * `test_mode`. A test-mode order is paid with a test card: no money moved, and
 * anyone who can reach a test-mode checkout can produce one. So a test-mode
 * order must never buy real access on a production deployment.
 *
 * The policy is record-then-exclude. The webhook still writes the row, so the
 * audit trail survives and "did a test order ever arrive for this customer?"
 * stays answerable from the payments table. Every entitlement read then drops
 * those rows. The alternative -- rejecting the webhook outright in production
 * -- is fewer lines but throws away the evidence, which is exactly what you
 * want to look at when a customer disputes their access.
 *
 * Outside production a test-mode order grants normally. That is the only way
 * to exercise a paywall locally against a LemonSqueezy test store, and it is
 * the reason this is a runtime check and not a constant: the dangerous
 * direction is a production deployment honouring a free order, and this gate
 * closes in exactly that case.
 *
 * @see LAC-4890
 */

/**
 * True when test-mode orders must not grant anything.
 *
 * Read at call time, not at module load, so the value tracks the runtime
 * rather than whatever the bundler saw. `production` covers Vercel preview
 * builds too, which is intended: a preview pointed at the production database
 * should behave like production on the money path.
 */
export const isLiveEntitlementOnly = (): boolean => process.env.NODE_ENV === "production";

/**
 * Reads `test_mode` off a LemonSqueezy order or subscription attributes object.
 *
 * Only an explicitly truthy `test_mode` counts. A missing key means "not a
 * test order": Stripe, Polar, admin imports and every row written before this
 * flag was recorded carry no `test_mode`, and failing closed on absence would
 * revoke access from every one of them.
 */
export const isTestModeOrder = (attributes: unknown): boolean => {
  if (attributes === null || typeof attributes !== "object") {
    return false;
  }
  return (attributes as { test_mode?: unknown }).test_mode === true;
};

/**
 * True when an order from the provider API may grant entitlement.
 *
 * Pass the raw `attributes` object from a `listOrders`/`listSubscriptions`
 * row. Combine it with the status check the caller already does; this answers
 * only the test-mode half.
 */
export const orderGrantsEntitlement = (attributes: unknown): boolean =>
  !isLiveEntitlementOnly() || !isTestModeOrder(attributes);

/**
 * True when a `payments` row may grant entitlement, given its parsed metadata.
 *
 * The webhook writes `test_mode` as a top-level key of the metadata JSON,
 * alongside the nested `custom_data` it copies from the checkout query string.
 * Those never collide, so reading the top-level key here cannot be steered by
 * anything the buyer typed into the checkout URL.
 */
export const paymentMetadataGrantsEntitlement = (metadata: unknown): boolean =>
  !isLiveEntitlementOnly() || !isTestModeOrder(metadata);
