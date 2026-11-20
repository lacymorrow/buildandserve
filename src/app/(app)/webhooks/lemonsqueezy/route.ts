import crypto from "node:crypto";
import { and, desc, eq, inArray, sql } from "drizzle-orm";
import { NextResponse } from "next/server";
// @see https://docs.lemonsqueezy.com/api/webhooks
// @see https://raw.githubusercontent.com/lmsqueezy/nextjs-billing/refs/heads/main/src/app/api/webhook/route.ts
import { env } from "@/env";
import { logger } from "@/lib/logger";
import { isLiveEntitlementOnly, isTestModeOrder } from "@/lib/payments/test-mode";
import { db } from "@/server/db";
import { payments, users } from "@/server/db/schema";
import { PaymentService } from "@/server/services/payment-service";
import { userService } from "@/server/services/user-service";

// Types for webhook payload structure
interface WebhookMeta {
  event_name: string;
  test_mode: boolean;
  custom_data?: Record<string, any>;
}

interface OrderAttributes {
  store_id: number;
  customer_id?: number;
  identifier: string;
  order_number: number;
  user_name: string | null;
  user_email: string | null;
  currency: string;
  subtotal: number;
  discount_total: number;
  tax: number;
  total: number;
  subtotal_usd: number;
  discount_total_usd: number;
  tax_usd: number;
  total_usd: number;
  status: "pending" | "paid" | "refunded" | "cancelled";
  refunded: boolean;
  refunded_at: string | null;
  first_order_item: {
    id: number;
    order_id: number;
    product_id: number;
    variant_id: number;
    product_name: string;
    variant_name: string;
    price: number;
    created_at: string;
    updated_at: string;
  };
  created_at: string;
  updated_at: string;
  test_mode: boolean;
}

interface SubscriptionAttributes {
  store_id: number;
  customer_id: number;
  order_id: number;
  order_item_id: number;
  product_id: number;
  variant_id: number;
  product_name: string;
  variant_name: string;
  user_name: string;
  user_email: string;
  status: "on_trial" | "active" | "paused" | "past_due" | "unpaid" | "cancelled" | "expired";
  status_formatted: string;
  card_brand: string | null;
  card_last_four: string | null;
  // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- third-party webhook payload structure
  pause: any | null;
  cancelled: boolean;
  trial_ends_at: string | null;
  billing_anchor: number;
  urls: {
    update_payment_method: string;
    customer_portal: string;
    customer_portal_update_subscription: string;
  };
  renews_at: string;
  ends_at: string | null;
  created_at: string;
  updated_at: string;
  test_mode: boolean;
}

interface WebhookPayload {
  meta: WebhookMeta;
  data: {
    type: "orders" | "subscriptions" | "subscription_invoices" | "license_keys";
    id: string;
    // eslint-disable-next-line @typescript-eslint/no-redundant-type-constituents -- attributes union includes loose payload variants from third-party webhook
    attributes: OrderAttributes | SubscriptionAttributes | any;
  };
}

/**
 * Verify webhook signature using timing-safe comparison
 * @see https://docs.lemonsqueezy.com/guides/developer-guide/webhooks#signing-and-validating-webhook-requests
 */
function verifyWebhookSignature(rawBody: string, signature: string): boolean {
  if (!env.LEMONSQUEEZY_WEBHOOK_SECRET) {
    logger.error("LEMONSQUEEZY_WEBHOOK_SECRET environment variable is not set");
    return false;
  }

  try {
    const hmac = crypto.createHmac("sha256", env.LEMONSQUEEZY_WEBHOOK_SECRET);
    const digest = Buffer.from(hmac.update(rawBody, "utf8").digest("hex"), "hex");
    const signatureBuffer = Buffer.from(signature, "hex");

    if (digest.length !== signatureBuffer.length) {
      logger.warn("Webhook signature length mismatch", {
        expectedLength: digest.length,
        receivedLength: signatureBuffer.length,
      });
      return false;
    }

    const isValid = crypto.timingSafeEqual(digest, signatureBuffer);

    if (!isValid) {
      // Never log either signature. `expectedSignature` was the correct HMAC
      // for the body the caller just submitted, so anyone with log read access
      // could mint a valid signature for a body of their choosing.
      logger.warn("Invalid webhook signature");
    }

    return isValid;
  } catch (error) {
    logger.error("Error verifying webhook signature", { error });
    return false;
  }
}

/**
 * Whether this event describes a test-mode order, as one normalised boolean.
 *
 * LemonSqueezy stamps `test_mode` on both the event envelope and the order or
 * subscription attributes. Either being true is enough. The result is written
 * to the payment row's metadata so entitlement reads can exclude it; see
 * `@/lib/payments/test-mode` for the policy and LAC-4890 for why the row is
 * recorded rather than refused.
 *
 * Normalising to a real boolean matters: the raw value lands in a JSON blob,
 * and `undefined` from a malformed payload would serialise the key away
 * entirely, which the read path reads as a live order.
 */
function isTestModeEvent(payload: WebhookPayload): boolean {
  return isTestModeOrder(payload.meta) || isTestModeOrder(payload.data?.attributes);
}

/**
 * Mirror the paying customer into the `customers` table.
 *
 * Lemon Squeezy stamps `customer_id` on order and subscription attributes; it
 * is the provider's stable customer key and so the idempotency key here. Events
 * that omit it are skipped inside `upsertCustomer`.
 *
 * Only reachable after signature verification in POST, and deliberately not
 * awaited for its result: `upsertCustomer` never throws, so a customer-table
 * failure cannot turn into a 500 and a Lemon Squeezy retry of a payment that
 * already succeeded.
 */
async function recordCustomer(fields: {
  customerId?: number | string | null;
  email?: string | null;
  product?: string | null;
  plan?: string | null;
  status?: string | null;
  paidAt?: string | number | null;
}): Promise<void> {
  await PaymentService.upsertCustomer({
    provider: "lemonsqueezy",
    providerCustomerId: fields.customerId,
    email: fields.email,
    product: fields.product,
    plan: fields.plan,
    status: fields.status,
    paidAt: fields.paidAt,
  });
}

/**
 * Records that a test-mode order arrived, loudly when it should not have.
 *
 * On a production deployment a test-mode order is the interesting case: it is
 * free money if anything downstream honours it, so it gets a warning with the
 * order id, which is what you go looking for when a customer disputes access.
 */
function logTestModeEvent(eventName: string, orderId: string, userId: string): void {
  if (!isLiveEntitlementOnly()) {
    logger.info("Recording test-mode order; entitlement allowed outside production", {
      eventName,
      orderId,
      userId,
    });
    return;
  }

  logger.warn("Recorded test-mode order on a production deployment; it grants nothing", {
    eventName,
    orderId,
    userId,
  });
}

/**
 * Find or create user from webhook data using consistent userService method
 */
export async function findOrCreateUser(
  userEmail: string,
  userName?: string | null,
  customData?: any
): Promise<string> {
  try {
    // Honor custom_data.user_id ONLY when the hinted user's email matches
    // the verified webhook email. custom_data flows through from a fully
    // attacker-controlled checkout query string; trusting it without an
    // email check is an IDOR (see plan 002 / issue #223).
    if (customData?.user_id) {
      const existingUser = await db?.query.users.findFirst({
        where: eq(users.id, customData.user_id),
      });
      if (existingUser && existingUser.email?.toLowerCase() === userEmail.toLowerCase()) {
        return existingUser.id;
      }
      logger.debug("Ignoring custom_data.user_id whose email does not match webhook email", {
        suppliedUserId: customData.user_id,
        matched: !!existingUser,
      });
    }

    // Use the consistent userService method for finding or creating users
    const { user, created } = await userService.findOrCreateUserByEmail(userEmail, {
      name: userName ?? null,
    });

    if (created) {
      logger.info("Created new user from webhook", {
        userId: user.id,
        email: userEmail,
        name: userName,
      });
    } else {
      logger.debug("Found existing user from webhook", {
        userId: user.id,
        email: userEmail,
      });
    }

    return user.id;
  } catch (error) {
    logger.error("Error finding or creating user", { userEmail, userName, error });
    throw new Error(
      `Failed to find or create user: ${error instanceof Error ? error.message : String(error)}`
    );
  }
}

/**
 * The processor string this route writes.
 */
const LEMONSQUEEZY_PROCESSOR = "lemonsqueezy";

/**
 * The payment.order_id key for a subscription.
 *
 * Order ids and subscription ids are two independent Lemon Squeezy sequences,
 * and both used to be written bare into one column with a unique index over
 * it. A subscription id that equals an existing order id made the insert lose
 * the ON CONFLICT race and get logged as a duplicate delivery, so the
 * subscription was never recorded and the log line said it already was.
 *
 * Low probability -- platform-wide order ids outrun subscription ids, so a
 * store's subscription ids stay below its order ids -- but the failure is
 * silent, which is the part worth removing. A composite (processor, order_id)
 * key would not have helped: both writes use the same processor string.
 *
 * Note this is not the subscription *payment* key. handleSubscriptionPayment
 * already writes `<subscription id>-<invoice id>`, which was never ambiguous.
 */
const subscriptionOrderKey = (subscriptionId: string): string => `sub-${subscriptionId}`;

/**
 * Processor strings the Lemon Squeezy write paths use.
 *
 * The importer writes "lemonsqueezy", the checkout success page writes
 * "lemon-squeezy". Both appear in `payment.processor` for the same store, so
 * any lookup that scopes by processor has to accept either.
 */
const LEMONSQUEEZY_PROCESSORS = ["lemonsqueezy", "lemon-squeezy"] as const;

/**
 * A webhook event that names state this database is never going to have.
 *
 * Lemon Squeezy retries every non-2xx delivery on a schedule. A refund for an
 * order we never recorded, or a status change for a subscription we never
 * recorded, does not become true on the second attempt -- the row is not
 * coming. Answering 500 burns the whole retry schedule, leaves the endpoint
 * looking broken in the provider dashboard, and buries the transient failures
 * that retries actually do fix.
 *
 * So the two failure classes are separated at the throw site rather than in
 * the catch. This one is reported at error for a human to chase and answered
 * 200 to stop the retries. Everything else -- database down, driver error,
 * bug -- still answers 500 and still gets retried.
 *
 * Deliberately not thrown for a missing database handle: an unconfigured or
 * unreachable database is the transient class, and swallowing a refund
 * because `db` was null would lose money quietly.
 */
class UnresolvableWebhookState extends Error {
  readonly context: Record<string, unknown>;

  constructor(message: string, context: Record<string, unknown>) {
    super(message);
    this.name = "UnresolvableWebhookState";
    this.context = context;
  }
}

/**
 * Resolve an ON CONFLICT DO NOTHING collision on payment.order_id.
 *
 * An ON CONFLICT that inserts nothing used to be logged as a duplicate
 * delivery without anyone looking at the row that won. The index is unique
 * over one column across every processor, and order ids share that column with
 * subscription ids, so a collision is not always this order arriving twice. If
 * the winning row belongs to someone else, the buyer in front of us was never
 * credited and nobody finds out: Lemon Squeezy reads our 200 as a successful
 * delivery and stops retrying, and the only trace was an info line.
 *
 * So read the row back and check the owner. Same user is the redelivery we
 * mean to swallow. A different user, or no row at all, is reported at error
 * with both user ids and the existing payment id.
 *
 * Owner, not processor: the webhook writes "lemonsqueezy" and the checkout
 * success page writes "lemon-squeezy" for the same sale, which is exactly the
 * duplicate this index exists to collapse. Treating that as a collision would
 * fire on ordinary traffic. The processor strings are logged either way so a
 * dual write stays visible.
 */
async function resolveInsertConflict(
  orderId: string,
  intendedUserId: string,
  context: Record<string, unknown>
): Promise<void> {
  const existing = await db?.query.payments.findFirst({
    where: eq(payments.orderId, orderId),
    columns: { id: true, userId: true, processor: true },
  });

  if (existing?.userId === intendedUserId) {
    logger.info("Already recorded, skipping duplicate delivery", {
      orderId,
      userId: intendedUserId,
      paymentId: existing.id,
      existingProcessor: existing.processor,
      processor: LEMONSQUEEZY_PROCESSOR,
      ...context,
    });
    return;
  }

  logger.error("Payment NOT recorded: order id already held by another user's payment", {
    orderId,
    intendedUserId,
    existingPaymentId: existing?.id ?? null,
    existingUserId: existing?.userId ?? null,
    existingProcessor: existing?.processor ?? null,
    ...context,
  });
}

/**
 * Handle order_created webhook event
 */
async function handleOrderCreated(payload: WebhookPayload): Promise<void> {
  const { data, meta } = payload;
  const attributes = data.attributes as OrderAttributes;

  logger.info("Processing order_created webhook", {
    orderId: data.id,
    userEmail: attributes.user_email,
    status: attributes.status,
    amount: attributes.total_usd,
    testMode: meta.test_mode,
  });

  // Only process paid orders
  if (attributes.status !== "paid") {
    logger.info("Skipping non-paid order", {
      orderId: data.id,
      status: attributes.status,
    });
    return;
  }

  if (!attributes.user_email) {
    throw new Error("Order missing user email");
  }

  // Find or create user
  const userId = await findOrCreateUser(
    attributes.user_email,
    attributes.user_name,
    meta.custom_data
  );

  // Recorded on the row so every entitlement read can exclude it. The order
  // is still credited; the read path is what refuses it. See LAC-4890.
  const testMode = isTestModeEvent(payload);
  if (testMode) {
    logTestModeEvent("order_created", data.id, userId);
  }

  // ON CONFLICT DO NOTHING is the idempotency guard: a redelivery of this
  // same order loses the race at the database and inserts nothing.
  const inserted = await db
    ?.insert(payments)
    .values({
      userId,
      orderId: data.id,
      amount: attributes.total_usd || attributes.total,
      status: "completed",
      processor: LEMONSQUEEZY_PROCESSOR,
      metadata: JSON.stringify({
        // Store product information at top level for easy access
        productName: attributes.first_order_item?.product_name || "Unknown Product",
        variantName: attributes.first_order_item?.variant_name || null,
        product_name: attributes.first_order_item?.product_name || "Unknown Product",
        variant_name: attributes.first_order_item?.variant_name || null,
        productId: attributes.first_order_item?.product_id || null,
        variantId: attributes.first_order_item?.variant_id || null,
        product_id: attributes.first_order_item?.product_id || null,
        variant_id: attributes.first_order_item?.variant_id || null,

        // Store order details
        order_identifier: attributes.identifier,
        order_number: attributes.order_number,
        customer_id: attributes.customer_id,
        currency: attributes.currency,
        test_mode: testMode,
        custom_data: meta.custom_data,
        webhook_event: "order_created",
      }),
    })
    .onConflictDoNothing({ target: payments.orderId })
    .returning({ id: payments.id });

  if (inserted?.length === 0) {
    await resolveInsertConflict(data.id, userId, { webhookEvent: "order_created" });
    return;
  }

  await recordCustomer({
    customerId: attributes.customer_id,
    email: attributes.user_email,
    product: attributes.first_order_item?.product_name,
    plan: attributes.first_order_item?.variant_name,
    status: "paid",
    paidAt: attributes.created_at,
  });

  logger.info("Order processed successfully", {
    orderId: data.id,
    userId,
    amount: attributes.total_usd || attributes.total,
  });
}

/**
 * Handle order_refunded webhook event
 */
async function handleOrderRefunded(payload: WebhookPayload): Promise<void> {
  const { data } = payload;
  const attributes = data.attributes as OrderAttributes;

  logger.info("Processing order_refunded webhook", {
    orderId: data.id,
    refundedAt: attributes.refunded_at,
  });

  // Ahead of the payment update on purpose: that update throws when no payment
  // row matches, and the customer's status should flip to refunded either way.
  await recordCustomer({
    customerId: attributes.customer_id,
    email: attributes.user_email,
    status: "refunded",
  });

  // No transaction: this is a single statement, so it is already atomic, and
  // the not-found throw below has to escape uncaught to reach the POST catch.
  if (!db) {
    throw new Error("Database is not initialized");
  }

  const refunded = {
    status: "refunded",
    updatedAt: new Date(),
  } as const;

  const updatedPayments = await db
    .update(payments)
    .set(refunded)
    .where(eq(payments.orderId, data.id))
    .returning({ id: payments.id });

  // Transitional fallback, same shape as the importer existence check and the
  // subscription lookup. A sale imported before LAC-4803 is keyed on
  // attributes.identifier, so the canonical numeric id misses it even though
  // the row exists -- and the backfill is not automatic, so it may not have
  // run yet. The pre-fix importer wrote the numeric id into
  // processor_order_id, so retrying there resolves exactly those rows.
  //
  // Not limited to one row: a sale that ended up with both a legacy row and a
  // canonical one is refunded in both places, which is what we want.
  //
  // Only reached on a miss, so it costs nothing once the backfill has run.
  // Drop it together with the identifier half at lemonsqueezy-provider.ts.
  if (updatedPayments.length === 0) {
    const legacyKeyed = await db
      .update(payments)
      .set(refunded)
      .where(
        and(
          eq(payments.processorOrderId, data.id),
          inArray(payments.processor, [...LEMONSQUEEZY_PROCESSORS])
        )
      )
      .returning({ id: payments.id });

    if (legacyKeyed.length === 0) {
      throw new UnresolvableWebhookState(`Payment not found for order ${data.id}`, {
        webhookEvent: "order_refunded",
        orderId: data.id,
        refundedAt: attributes.refunded_at,
      });
    }

    logger.warn("Refunded a payment still keyed on the legacy order identifier", {
      orderId: data.id,
      paymentIds: legacyKeyed.map((row) => row.id),
      hint: "run bun run db:backfill-order-ids --apply",
    });
  }

  logger.info("Order refund processed successfully", {
    orderId: data.id,
  });
}

/**
 * Handle subscription_created webhook event
 */
async function handleSubscriptionCreated(payload: WebhookPayload): Promise<void> {
  const { data, meta } = payload;
  const attributes = data.attributes as SubscriptionAttributes;

  logger.info("Processing subscription_created webhook", {
    subscriptionId: data.id,
    userEmail: attributes.user_email,
    status: attributes.status,
    productName: attributes.product_name,
  });

  // Find or create user
  const userId = await findOrCreateUser(
    attributes.user_email,
    attributes.user_name,
    meta.custom_data
  );

  // See the note in handleOrderCreated: recorded here, excluded on read.
  const testMode = isTestModeEvent(payload);
  if (testMode) {
    logTestModeEvent("subscription_created", data.id, userId);
  }

  const inserted = await db
    ?.insert(payments)
    .values({
      userId,
      orderId: subscriptionOrderKey(data.id),
      amount: 0, // Subscriptions don't have an upfront amount
      status: attributes.status === "active" ? "completed" : "pending",
      processor: LEMONSQUEEZY_PROCESSOR,
      metadata: JSON.stringify({
        subscription_id: data.id,
        customer_id: attributes.customer_id,
        order_id: attributes.order_id,
        order_item_id: attributes.order_item_id,
        product_id: attributes.product_id,
        variant_id: attributes.variant_id,
        product_name: attributes.product_name,
        variant_name: attributes.variant_name,
        subscription_status: attributes.status,
        renews_at: attributes.renews_at,
        ends_at: attributes.ends_at,
        trial_ends_at: attributes.trial_ends_at,
        billing_anchor: attributes.billing_anchor,
        test_mode: testMode,
        custom_data: meta.custom_data,
        webhook_event: "subscription_created",
        // Seeds the ordering guard in handleSubscriptionStatusChange.
        updated_at: attributes.updated_at,
        urls: attributes.urls,
      }),
    })
    .onConflictDoNothing({ target: payments.orderId })
    .returning({ id: payments.id });

  if (inserted?.length === 0) {
    await resolveInsertConflict(subscriptionOrderKey(data.id), userId, {
      webhookEvent: "subscription_created",
      subscriptionId: data.id,
    });
    return;
  }

  await recordCustomer({
    customerId: attributes.customer_id,
    email: attributes.user_email,
    product: attributes.product_name,
    plan: attributes.variant_name,
    status: attributes.status,
    paidAt: attributes.created_at,
  });

  logger.info("Subscription created successfully", {
    subscriptionId: data.id,
    userId,
    status: attributes.status,
  });
}

/**
 * Handle subscription status change events
 */
async function handleSubscriptionStatusChange(
  payload: WebhookPayload,
  eventName: string
): Promise<void> {
  const { data } = payload;
  const attributes = data.attributes as SubscriptionAttributes;

  logger.info(`Processing ${eventName} webhook`, {
    subscriptionId: data.id,
    status: attributes.status,
    cancelled: attributes.cancelled,
  });

  if (!db) {
    throw new Error("Database is not initialized");
  }

  // The missing-row case is reported back out of the transaction rather than
  // thrown inside it, so the error class the POST catch switches on cannot be
  // wrapped or reclassified by the driver on the way out.
  const outcome = await db.transaction(async (tx): Promise<"updated" | "missing" | "stale"> => {
    // Key on order_id, the canonical column. handleSubscriptionCreated writes
    // subscriptionOrderKey(data.id), the unique index guarantees that row is
    // the only one, and the lookup is indexed instead of a sequential scan.
    //
    // Never match on the metadata blob: it embeds custom_data, which comes
    // straight from the checkout query string, so a buyer can plant
    // "subscription_id":"<someone else's id>" on a cheap order and capture
    // another user's cancellation and expiry writes.
    //
    // The bare id is a transitional fallback for subscriptions recorded
    // before the sub- prefix existed. It carries the old ambiguity with an
    // order id of the same value, which is exactly today's behaviour and no
    // worse -- a prefixed row is preferred whenever one exists, so new
    // subscriptions are unambiguous immediately and need no backfill. Drop
    // the fallback once existing subscription rows have been repointed.
    //
    // FOR UPDATE: the ordering guard below is read-compare-write. Under READ
    // COMMITTED two overlapping deliveries (Lemon Squeezy fires
    // subscription_updated and subscription_cancelled for one action, possibly
    // in parallel) would both read the same stored updated_at, both pass, and
    // the last writer would win. Locking the row makes the second transaction
    // wait, then re-read the value the first one wrote.
    const [existingPayment] = await tx
      .select()
      .from(payments)
      .where(inArray(payments.orderId, [subscriptionOrderKey(data.id), data.id]))
      .orderBy(desc(sql`${payments.orderId} = ${subscriptionOrderKey(data.id)}`))
      .limit(1)
      .for("update");

    if (!existingPayment) {
      return "missing";
    }

    const existingMetadata = JSON.parse(existingPayment.metadata ?? "{}");

    // Ordering guard. Lemon Squeezy bodies carry no delivery timestamp and the
    // HMAC never expires, so a captured subscription_updated saying "active"
    // replayed after a cancellation would otherwise restore entitlement. Every
    // subscription body carries attributes.updated_at; an event older than the
    // one already applied is dropped. Equal is let through, so a redelivery of
    // the latest event stays idempotent. A missing timestamp on either side
    // falls back to the old behaviour rather than rejecting a real event.
    const incomingAt = Date.parse(attributes.updated_at ?? "");
    const storedAt = Date.parse(existingMetadata.updated_at ?? "");
    if (!Number.isNaN(incomingAt) && !Number.isNaN(storedAt) && incomingAt < storedAt) {
      return "stale";
    }

    // Update the metadata with new subscription status
    const updatedMetadata = {
      ...existingMetadata,
      subscription_status: attributes.status,
      cancelled: attributes.cancelled,
      renews_at: attributes.renews_at,
      ends_at: attributes.ends_at,
      webhook_event: eventName,
      updated_at: attributes.updated_at ?? existingMetadata.updated_at,
      last_updated: new Date().toISOString(),
    };

    await tx
      .update(payments)
      .set({
        // `metadata` is a text column. Handing Drizzle the object stored
        // "[object Object]", which wiped every key on the row -- including the
        // recorded `test_mode`, which would then read back as a live order.
        metadata: JSON.stringify(updatedMetadata),
        status: getPaymentStatusFromSubscription(attributes.status, attributes.cancelled),
        updatedAt: new Date(),
      })
      .where(eq(payments.id, existingPayment.id));

    return "updated";
  });

  if (outcome === "stale") {
    logger.warn("Dropped out-of-order subscription event", {
      webhookEvent: eventName,
      subscriptionId: data.id,
      incomingUpdatedAt: attributes.updated_at,
    });
    return;
  }

  // After the lookup so a stale event cannot move the customer row, but before
  // the not-found throw: the status change is worth recording either way.
  await recordCustomer({
    customerId: attributes.customer_id,
    email: attributes.user_email,
    product: attributes.product_name,
    plan: attributes.variant_name,
    status: attributes.cancelled ? "cancelled" : attributes.status,
  });

  if (outcome === "missing") {
    throw new UnresolvableWebhookState(`Subscription payment not found for ${data.id}`, {
      webhookEvent: eventName,
      subscriptionId: data.id,
      subscriptionStatus: attributes.status,
    });
  }

  logger.info(`Subscription ${eventName} processed successfully`, {
    subscriptionId: data.id,
    status: attributes.status,
  });
}

/**
 * Map subscription status to payment status
 */
function getPaymentStatusFromSubscription(subscriptionStatus: string, cancelled: boolean): string {
  if (cancelled) return "cancelled";

  switch (subscriptionStatus) {
    case "active":
    case "on_trial":
      return "completed";
    case "paused":
      return "pending";
    case "past_due":
    case "unpaid":
      return "failed";
    case "cancelled":
    case "expired":
      return "cancelled";
    default:
      return "pending";
  }
}

/**
 * Handle subscription payment events
 */
async function handleSubscriptionPayment(
  payload: WebhookPayload,
  eventName: string
): Promise<void> {
  const { data, meta } = payload;
  // subscription_payment_* events have subscription_invoice data type
  const attributes = data.attributes;

  logger.info(`Processing ${eventName} webhook`, {
    subscriptionId: attributes.subscription_id,
    invoiceId: data.id,
    status: attributes.status,
    total: attributes.total,
  });

  // Create a payment record for the subscription payment
  const userId = await findOrCreateUser(
    attributes.user_email,
    attributes.user_name,
    meta.custom_data
  );

  // See the note in handleOrderCreated: recorded here, excluded on read.
  const testMode = isTestModeEvent(payload);
  if (testMode) {
    logTestModeEvent(eventName, String(attributes.subscription_id ?? data.id), userId);
  }

  const inserted = await db
    ?.insert(payments)
    .values({
      userId,
      orderId: `${attributes.subscription_id}-${data.id}`, // Combine subscription and invoice ID
      amount: attributes.total ?? 0,
      status: eventName === "subscription_payment_success" ? "completed" : "failed",
      processor: LEMONSQUEEZY_PROCESSOR,
      metadata: JSON.stringify({
        // For subscriptions, we might not have product names directly
        // Use subscription info or fallback to generic names
        productName: "Subscription Payment",
        product_name: "Subscription Payment",

        subscription_id: attributes.subscription_id,
        invoice_id: data.id,
        billing_reason: attributes.billing_reason,
        card_brand: attributes.card_brand,
        card_last_four: attributes.card_last_four,
        currency: attributes.currency,
        total: attributes.total,
        test_mode: testMode,
        custom_data: meta.custom_data,
        webhook_event: eventName,
        created_at: attributes.created_at,
      }),
    })
    .onConflictDoNothing({ target: payments.orderId })
    .returning({ id: payments.id });

  if (inserted?.length === 0) {
    await resolveInsertConflict(`${attributes.subscription_id}-${data.id}`, userId, {
      webhookEvent: eventName,
      subscriptionId: attributes.subscription_id,
      invoiceId: data.id,
    });
    return;
  }

  await recordCustomer({
    customerId: attributes.customer_id,
    email: attributes.user_email,
    status: eventName === "subscription_payment_success" ? "paid" : "payment_failed",
    // Only a successful invoice may advance lastPaidAt.
    paidAt: eventName === "subscription_payment_success" ? attributes.created_at : null,
  });

  logger.info(`Subscription payment ${eventName} processed successfully`, {
    subscriptionId: attributes.subscription_id,
    invoiceId: data.id,
    amount: attributes.total,
  });
}

export async function POST(request: Request) {
  const startTime = Date.now();
  const requestId = crypto.randomUUID();

  logger.info("Webhook request received", {
    requestId,
    timestamp: new Date().toISOString(),
    userAgent: request.headers.get("user-agent"),
  });

  try {
    // Read the signature directly off the request so this handler is
    // testable without a full Next request context.
    const signature = request.headers.get("x-signature");

    if (!signature) {
      logger.warn("Missing X-Signature header", { requestId });
      return new NextResponse("Missing signature", { status: 401 });
    }

    // Get raw body for signature verification
    const rawBody = await request.text();

    if (!rawBody) {
      logger.warn("Empty request body", { requestId });
      return new NextResponse("Empty body", { status: 400 });
    }

    // Verify webhook signature - CRITICAL for security!
    if (!verifyWebhookSignature(rawBody, signature)) {
      logger.error("Invalid webhook signature", { requestId });
      return new NextResponse("Invalid signature", { status: 401 });
    }

    // Parse webhook payload
    let payload: WebhookPayload;
    try {
      payload = JSON.parse(rawBody);
    } catch (error) {
      logger.error("Invalid JSON payload", { requestId, error });
      return new NextResponse("Invalid JSON", { status: 400 });
    }

    const { meta, data } = payload;
    const eventName = meta.event_name;

    logger.info("Processing webhook event", {
      requestId,
      eventName,
      dataId: data.id,
      dataType: data.type,
      testMode: meta.test_mode,
    });

    // Idempotency is enforced by the unique index on payment.order_id: the
    // insert handlers below use ON CONFLICT DO NOTHING, so a redelivered
    // event is a no-op instead of a second credit. The update handlers
    // (refund, subscription status) are naturally idempotent -- replaying
    // them writes the same end state.

    // Route to appropriate handler based on event type
    switch (eventName) {
      case "order_created":
        await handleOrderCreated(payload);
        break;

      case "order_refunded":
        await handleOrderRefunded(payload);
        break;

      case "subscription_created":
        await handleSubscriptionCreated(payload);
        break;

      case "subscription_updated":
      case "subscription_cancelled":
      case "subscription_resumed":
      case "subscription_expired":
      case "subscription_paused":
      case "subscription_unpaused":
        await handleSubscriptionStatusChange(payload, eventName);
        break;

      case "subscription_payment_success":
      case "subscription_payment_failed":
      case "subscription_payment_recovered":
        await handleSubscriptionPayment(payload, eventName);
        break;

      default:
        logger.info("Unhandled webhook event", {
          requestId,
          eventName,
          dataId: data.id,
        });
        // Return 200 for unhandled events to prevent retries
        return new NextResponse("Event not handled", { status: 200 });
    }

    const processingTime = Date.now() - startTime;
    logger.info("Webhook processed successfully", {
      requestId,
      eventName,
      dataId: data.id,
      processingTime,
    });

    return new NextResponse("Webhook processed", { status: 200 });
  } catch (error) {
    const processingTime = Date.now() - startTime;

    // State we will never have. Retrying cannot fix it, so stop the retries
    // and leave an error line naming the event and the id that went
    // unresolved. The operator has to reconcile this one by hand.
    if (error instanceof UnresolvableWebhookState) {
      logger.error("Webhook not applied: no matching record, and a retry cannot create one", {
        requestId,
        message: error.message,
        ...error.context,
        processingTime,
      });

      return new NextResponse("Webhook acknowledged, no matching record", { status: 200 });
    }

    logger.error("Webhook processing failed", {
      requestId,
      error:
        error instanceof Error
          ? {
              name: error.name,
              message: error.message,
              stack: error.stack,
            }
          : String(error),
      processingTime,
    });

    // Return 500 for processing errors to trigger Lemon Squeezy retries
    return new NextResponse("Webhook processing failed", { status: 500 });
  }
}

// Prevent GET requests
// eslint-disable-next-line @typescript-eslint/require-await -- Next.js Route Handler signature requires async
export async function GET() {
  return new NextResponse("Method not allowed", { status: 405 });
}
