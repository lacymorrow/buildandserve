/**
 * @fileoverview Payment service for handling multi-provider payment operations
 * @module server/services/payment-service
 *
 * This service provides a unified interface for payment processing across multiple providers
 * (Stripe, Polar; Lemon Squeezy rows written before its 31 March 2027 shutdown stay readable). It handles payment verification, order synchronization,
 * and user purchase tracking.
 *
 * Key responsibilities:
 * - Verify user purchases against payment provider APIs
 * - Synchronize payment data between providers and local database
 * - Check user purchase history and eligibility
 * - Import payment data from external providers
 * - Manage payment-related user permissions
 *
 * Dependencies:
 * - Payment providers: Stripe, Polar (feature-flagged)
 * - Database: Drizzle ORM for payment records
 * - Logger: Structured logging for payment operations
 *
 * @security All payment verification uses provider APIs with proper authentication
 * @performance Caches payment data to reduce API calls
 */

import { and, eq, inArray, sql } from "drizzle-orm";
import { siteConfig } from "@/config/site-config";
import { logger } from "@/lib/logger";
import {
  PAID_PAYMENT_STATUSES,
  parsePaymentMetadata,
  rowGrantsEntitlement,
} from "@/lib/payments/entitlement";
import { safeDbExecute } from "@/server/db";
import { publicUserSelect } from "@/server/db/public-user-columns";
import { type Customer, customers, type Payment, payments, users } from "@/server/db/schema";
import {
  getEnabledProviders,
  getProvider,
  hasProvider,
  isProviderEnabled,
  type OrderData,
  type ProductData,
} from "@/server/providers";

/*
 * How many users to resolve provider status for at once in
 * getUsersWithPayments. Each user costs 2 provider calls per enabled provider,
 * so this caps in-flight requests at USER_PAYMENT_CONCURRENCY x providers x 2
 * rather than scaling with the size of the user table.
 */
const USER_PAYMENT_CONCURRENCY = 10;

/**
 * The users columns `getUsersWithPayments` maps into {@link UserData}.
 *
 * `publicUserSelect` covers id/name/email/image; `role` and `createdAt` are
 * returned to the admin table and `metadata` is parsed for `hadSubscription`.
 * Nothing here reads `password`, so nothing here selects it (LAC-5138).
 *
 * `metadata` carries a live GitHub access token for GitHub users
 * (`auth.config.ts`), so the raw string must not leave this service.
 * `buildUserData` parses it and returns the `hadSubscription` boolean only;
 * `UserData` has no metadata field, so the compiler holds that line
 * (LAC-8882).
 */
const usersWithPaymentsSelect = {
  ...publicUserSelect,
  role: users.role,
  metadata: users.metadata,
  createdAt: users.createdAt,
};

/**
 * A user row as `getPaymentsWithUsers` reads it: the shared public allowlist
 * and nothing else.
 */
type PaymentUser = { [K in keyof typeof publicUserSelect]: (typeof users.$inferSelect)[K] };

// Define PaymentData interface for frontend use
export interface PaymentData {
  id: string;
  orderId: string;
  userEmail: string;
  userName: string | null;
  userImage: string | null;
  amount: number;
  status: "paid" | "refunded" | "pending";
  productName: string;
  variantName?: string | null;
  purchaseDate: Date;
  processor: string;
  isFreeProduct: boolean;
  isInDatabase: boolean;
}

// Define interface for Purchase (used in user data)
export interface Purchase {
  id: string;
  productName: string;
  variantName?: string | null;
  amount: number;
  status: "paid" | "refunded" | "pending";
  purchaseDate: Date;
  orderId: string;
  processor?: string; // Payment processor (lemonsqueezy, polar, etc.)
  isFreeProduct: boolean;
}

// Define UserData interface for admin dashboard
export interface UserData {
  id: string;
  email: string;
  name: string | null;
  image: string | null;
  role?: string;
  hasPaid: boolean;
  hasActiveSubscription: boolean;
  hadSubscription: boolean; // Tracks if user had a subscription in the past
  createdAt: Date;
  lastPurchaseDate: Date | null;
  totalPurchases: number;
  purchases?: Purchase[];
  providerStatuses?: Record<string, boolean>;
}

// Define ImportStats interface for payment imports
export interface ImportStats {
  total: number;
  imported: number;
  skipped: number;
  errors: number;
  usersCreated: number;
}

type ImportProvider = "polar" | "stripe" | "all";

/**
 * Metadata keys that may carry a trusted variant id.
 *
 * Only the keys that a verified write path populates. Never match an id
 * against the serialized metadata blob: metadata also carries `custom_data`,
 * which comes from the checkout query string, so a blob-wide substring match
 * turns any attacker-controlled field into an entitlement grant.
 */
const TRUSTED_VARIANT_METADATA_KEYS = ["variant_id", "variantId"] as const;

/** Processor strings the removed Lemon Squeezy write paths used for the `processor` column. */
const LEGACY_LEMONSQUEEZY_PROCESSORS = ["lemonsqueezy", "lemon-squeezy"] as const;

/** Metadata keys a verified write path used for the receipt-facing order identifier. */
const ORDER_IDENTIFIER_METADATA_KEYS = ["order_identifier", "orderIdentifier"] as const;

/** Metadata keys that may carry a trusted product id. See the variant note. */
const TRUSTED_PRODUCT_METADATA_KEYS = ["product_id", "productId"] as const;

/**
 * True when one of `keys` on this row's metadata equals `id`.
 *
 * String() on both sides because providers send variant and product ids as
 * numbers in some payloads and strings in others. Only primitives are
 * compared: metadata is parsed from a JSON text column, so a key can hold an
 * object or an array, and those stringify to "[object Object]" and to their
 * joined elements. Either could collide with an unrelated id, so a non-scalar
 * value never names an order.
 */
const metadataIdMatches = (
  metadata: Record<string, unknown>,
  keys: readonly string[],
  id: string
): boolean => {
  const target = String(id).trim();
  if (!target) {
    return false;
  }
  return keys.some((key) => {
    const value = metadata[key];
    if (typeof value === "string") {
      return value === target;
    }
    if (typeof value === "number" || typeof value === "bigint" || typeof value === "boolean") {
      return String(value) === target;
    }
    return false;
  });
};

/**
 * One payment event, reduced to the fields the `customers` row cares about.
 *
 * Everything except `provider` and `providerCustomerId` is optional because the
 * three providers disagree on what a webhook carries. A field left `undefined`
 * or `null` never erases a value already on the row.
 */
export interface UpsertCustomerInput {
  /** `"lemonsqueezy"`, `"stripe"`, `"polar"`. Half of the idempotency key. */
  provider: string;
  /** The provider's own customer id. Without it there is no safe key, so the write is skipped. */
  providerCustomerId: string | number | null | undefined;
  email?: string | null;
  product?: string | null;
  plan?: string | null;
  status?: string | null;
  /** When this payment happened. Advances `lastPaidAt`, and seeds `firstPaidAt` on insert. */
  paidAt?: Date | string | number | null;
  /**
   * Only for backfills replaying history out of order. A value earlier than the
   * stored `firstPaidAt` moves it back; nothing moves it forward.
   */
  firstPaidAt?: Date | string | number | null;
  /** Which deployment saw the payment. Defaults to this app's name. */
  sourceApp?: string | null;
}

/**
 * Coerce a provider timestamp to a Date, or null if it is not one.
 *
 * Providers send three shapes: an ISO string (Lemon Squeezy), unix seconds
 * (Stripe), or nothing. A malformed value has to become `null` rather than an
 * `Invalid Date`, because an Invalid Date reaches Postgres as a bind-parameter
 * error and would take the whole webhook down with it.
 */
const toDate = (value: Date | string | number | null | undefined): Date | null => {
  if (value === null || value === undefined) return null;
  if (value instanceof Date) return Number.isNaN(value.getTime()) ? null : value;
  // A number is unix *seconds*, which is what Stripe sends on every timestamp
  // field. No caller passes milliseconds; treating a number as seconds
  // unconditionally keeps this one rule instead of guessing by magnitude.
  const date = typeof value === "number" ? new Date(value * 1000) : new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
};

const normalizeEmail = (email: string | null | undefined): string | null => {
  const trimmed = email?.trim().toLowerCase();
  // Not `trimmed ?? null`: an email of "" or "   " must become null, and `??`
  // would keep the empty string, which would then occupy the join key.
  if (!trimmed) return null;
  return trimmed;
};

// Convert class to object with functions to satisfy linter
const PaymentService = {
  /**
   * True when the user holds a row written by the removed Lemon Squeezy
   * integration that still grants access (paid status, and not a test-mode
   * order on production). Reads the database only; Lemon Squeezy stops
   * processing on 31 March 2027 and nothing here may call its API.
   */
  async hasLegacyLemonSqueezyPurchase(userId: string): Promise<boolean> {
    try {
      return await safeDbExecute(async (db) => {
        const rows = await db
          .select()
          .from(payments)
          .where(
            and(
              eq(payments.userId, userId),
              inArray(payments.status, [...PAID_PAYMENT_STATUSES]),
              inArray(payments.processor, [...LEGACY_LEMONSQUEEZY_PROCESSORS])
            )
          );
        return rows.some((payment: any) =>
          rowGrantsEntitlement(payment.status, parsePaymentMetadata(payment.metadata))
        );
      }, false);
    } catch (error) {
      logger.error("Error checking legacy Lemon Squeezy purchases", { userId, error });
      return false;
    }
  },

  /**
   * The user's payment row that an order reference names, or null.
   *
   * The reference is whatever a buyer's receipt carries: the canonical order
   * id, the processor order id, or the order `identifier` UUID that old Lemon
   * Squeezy receipt links used (stored as `order_identifier` in metadata).
   * Only rows that grant access are returned: paid status, and not a
   * test-mode order on production. A row owned by another user never matches.
   */
  async findUserPaymentByOrderReference({
    userId,
    orderReference,
  }: {
    userId: string;
    orderReference: string;
  }): Promise<Payment | null> {
    const reference = orderReference.trim();
    if (!userId || !reference) {
      return null;
    }
    try {
      return await safeDbExecute(async (db) => {
        const rows: Payment[] = await db
          .select()
          .from(payments)
          .where(
            and(eq(payments.userId, userId), inArray(payments.status, [...PAID_PAYMENT_STATUSES]))
          );
        return (
          rows.find((payment) => {
            const metadata = parsePaymentMetadata(payment.metadata);
            if (!rowGrantsEntitlement(payment.status, metadata)) {
              return false;
            }
            return (
              payment.orderId === reference ||
              payment.processorOrderId === reference ||
              metadataIdMatches(metadata, ORDER_IDENTIFIER_METADATA_KEYS, reference)
            );
          }) ?? null
        );
      }, null);
    } catch (error) {
      logger.error("Error finding payment by order reference", { userId, error });
      return null;
    }
  },

  /**
   * Gets the payment status for a user across all enabled providers
   * @param userId - The ID of the user
   * @returns Whether the user has paid
   */
  async getUserPaymentStatus(userId: string): Promise<boolean> {
    logger.debug("Checking payment status", { userId });

    // Lemon Squeezy has no provider any more, but its buyers keep their rows.
    if (await PaymentService.hasLegacyLemonSqueezyPurchase(userId)) {
      return true;
    }

    // Aggregate status across all enabled providers
    let status = false;
    const providers = getEnabledProviders();
    const providerStatuses: Record<string, boolean> = {};

    if (providers.length === 0) {
      logger.warn("No payment providers are enabled");
      return false;
    }

    // Check each provider in parallel
    const statusPromises = providers.map(async (provider) => {
      try {
        const providerStatus = await provider.getPaymentStatus(userId);
        providerStatuses[provider.id] = providerStatus;

        // If any provider returns true, the overall status is true
        if (providerStatus) {
          status = true;
        }

        return { provider: provider.id, status: providerStatus };
      } catch (error) {
        logger.error(`Error checking payment status with provider ${provider.id}`, {
          userId,
          error,
          provider: provider.id,
        });
        return { provider: provider.id, status: false, error };
      }
    });

    const results = await Promise.all(statusPromises);

    logger.debug("Payment status results", {
      userId,
      status,
      providerStatuses: results,
    });

    return status;
  },

  /**
   * Checks if a user has purchased a specific variant (legacy Lemon Squeezy rows carry `variant_id`)
   * @param userId The user ID
   * @param variantId The variant ID/UUID
   * @param provider Optional payment provider to check
   * @returns True if the user has purchased the variant
   */
  async hasUserPurchasedVariant({
    userId,
    variantId,
    provider,
  }: {
    userId: string;
    variantId: string;
    provider?: string;
  }): Promise<boolean> {
    try {
      // Use safeDbExecute to handle database unavailability
      const hasDbPurchase = await safeDbExecute(async (db) => {
        // Check if the user exists
        const user = await db
          // Existence check only -- nothing below reads a column off `user`.
          // `select()` with no argument would read the whole row, password
          // hash included, to answer a question `id` answers (LAC-5138).
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .then((rows: any[]) => rows[0] ?? null);

        if (!user) {
          return false;
        }

        // Only rows in a status that actually grants access. Filtering in SQL
        // keeps refunded and cancelled orders out of the result set entirely
        // rather than relying on every caller downstream to re-check.
        const userPayments = await db
          .select()
          .from(payments)
          .where(
            and(eq(payments.userId, userId), inArray(payments.status, [...PAID_PAYMENT_STATUSES]))
          );

        // Exact match on the trusted variant keys only. The previous
        // implementation also ran JSON.stringify(metadata).includes(variantId)
        // over the whole blob, which matched attacker-supplied custom_data and
        // handed out premium entitlement for the price of the cheapest variant.
        return userPayments.some((payment: any) => {
          const metadata = parsePaymentMetadata(payment.metadata);
          return (
            rowGrantsEntitlement(payment.status, metadata) &&
            metadataIdMatches(metadata, TRUSTED_VARIANT_METADATA_KEYS, variantId)
          );
        });
      }, false);

      if (hasDbPurchase) {
        return true;
      }

      // If provider is specified, only check that provider
      if (provider && hasProvider(provider)) {
        const paymentProvider = getProvider(provider);
        if (paymentProvider && isProviderEnabled(provider)) {
          logger.debug(`Checking variant purchase with specific provider: ${provider}`);
          // Check if the provider has a specific method for variants
          if (typeof (paymentProvider as any).hasUserPurchasedVariant === "function") {
            return await (paymentProvider as any).hasUserPurchasedVariant(userId, variantId);
          }
          // Fall back to product check
          return await paymentProvider.hasUserPurchasedProduct(userId, variantId);
        }
        return false;
      }

      // Otherwise, check all enabled providers
      const providers = getEnabledProviders();
      for (const provider of providers) {
        logger.debug(`Checking variant purchase with provider: ${provider.id}`);

        // Check if the provider has a specific method for variants
        if (typeof (provider as any).hasUserPurchasedVariant === "function") {
          const purchased = await (provider as any).hasUserPurchasedVariant(userId, variantId);
          if (purchased) {
            logger.debug(`User ${userId} has purchased variant ${variantId} via ${provider.id}`);
            return true;
          }
        } else {
          // Fall back to product check
          const purchased = await provider.hasUserPurchasedProduct(userId, variantId);
          if (purchased) {
            logger.debug(`User ${userId} has purchased variant ${variantId} via ${provider.id}`);
            return true;
          }
        }
      }

      logger.debug(`User ${userId} has NOT purchased variant ${variantId} via any provider`);
      return false;
    } catch (error) {
      logger.error("Error checking if user purchased variant:", error);
      return false;
    }
  },

  /**
   * Checks if a user has purchased a specific product
   * @param userId The user ID
   * @param productId The product ID
   * @param provider Optional payment provider to check
   * @returns True if the user has purchased the product
   */
  async hasUserPurchasedProduct({
    userId,
    productId,
    provider,
  }: {
    userId: string;
    productId: string;
    provider?: string;
  }): Promise<boolean> {
    try {
      // Use safeDbExecute to handle database unavailability
      const hasDbPurchase = await safeDbExecute(async (db) => {
        // Check if the user exists
        const user = await db
          // Existence check only -- nothing below reads a column off `user`.
          // `select()` with no argument would read the whole row, password
          // hash included, to answer a question `id` answers (LAC-5138).
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .then((rows: any[]) => rows[0] ?? null);

        if (!user) {
          return false;
        }

        // Status-filtered in SQL for the same reason as the variant check: a
        // refunded or cancelled order must not grant anything.
        const userPayments = await db
          .select()
          .from(payments)
          .where(
            and(eq(payments.userId, userId), inArray(payments.status, [...PAID_PAYMENT_STATUSES]))
          );

        // Callers pass either a product id or a variant id here, so both key
        // sets are in play. Exact match on trusted keys only -- no substring
        // matching against product or variant names, which let a short id
        // match the middle of an unrelated product name.
        return userPayments.some((payment: any) => {
          const metadata = parsePaymentMetadata(payment.metadata);
          if (!rowGrantsEntitlement(payment.status, metadata)) {
            return false;
          }
          return (
            metadataIdMatches(metadata, TRUSTED_PRODUCT_METADATA_KEYS, productId) ||
            metadataIdMatches(metadata, TRUSTED_VARIANT_METADATA_KEYS, productId)
          );
        });
      }, false);

      if (hasDbPurchase) {
        return true;
      }

      // If provider is specified, only check that provider
      if (provider && hasProvider(provider)) {
        const paymentProvider = getProvider(provider);
        if (paymentProvider && isProviderEnabled(provider)) {
          logger.debug(`Checking purchase with specific provider: ${provider}`);
          return await paymentProvider.hasUserPurchasedProduct(userId, productId);
        }
        return false;
      }

      // Otherwise, check all enabled providers
      const providers = getEnabledProviders();
      for (const provider of providers) {
        logger.debug(`Checking purchase with provider: ${provider.id}`);
        const purchased = await provider.hasUserPurchasedProduct(userId, productId);
        if (purchased) {
          logger.debug(`User ${userId} has purchased product ${productId} via ${provider.id}`);
          return true;
        }
      }

      logger.debug(`User ${userId} has NOT purchased product ${productId} via any provider`);
      return false;
    } catch (error) {
      logger.error("Error checking if user purchased product:", error);
      return false;
    }
  },

  /**
   * Checks if a user has an active subscription
   * @param userId The user ID
   * @param provider Optional payment provider to check
   * @returns True if the user has an active subscription
   */
  async hasUserActiveSubscription({
    userId,
    provider,
  }: {
    userId: string;
    provider?: string;
  }): Promise<boolean> {
    try {
      // Use safeDbExecute to handle database unavailability
      const hasDbSubscription = await safeDbExecute(async (db) => {
        // Check if the user exists
        const user = await db
          // Existence check only -- nothing below reads a column off `user`.
          // `select()` with no argument would read the whole row, password
          // hash included, to answer a question `id` answers (LAC-5138).
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .then((rows: any[]) => rows[0] ?? null);

        if (!user) {
          return false;
        }

        // For subscriptions, we rely more on the payment provider APIs
        // since subscription status can change frequently
        return false;
      }, false);

      // If provider is specified, only check that provider
      if (provider && hasProvider(provider)) {
        const paymentProvider = getProvider(provider);
        if (paymentProvider && isProviderEnabled(provider)) {
          return await paymentProvider.hasUserActiveSubscription(userId);
        }
        return false;
      }

      // Otherwise, check all enabled providers
      const providers = getEnabledProviders();
      for (const provider of providers) {
        const hasActiveSubscription = await provider.hasUserActiveSubscription(userId);
        if (hasActiveSubscription) {
          return true;
        }
      }

      return hasDbSubscription;
    } catch (error) {
      logger.error("Error checking if user has active subscription:", error);
      return false;
    }
  },

  /**
   * Gets all products a user has purchased
   * @param userId The user ID
   * @param provider Optional payment provider to check
   * @returns Array of purchased products
   */
  async getUserPurchasedProducts(userId: string, provider?: string): Promise<ProductData[]> {
    try {
      // Use safeDbExecute to handle database unavailability
      const dbProducts = await safeDbExecute(async (db) => {
        // Check if the user exists
        const user = await db
          // Existence check only -- nothing below reads a column off `user`.
          // `select()` with no argument would read the whole row, password
          // hash included, to answer a question `id` answers (LAC-5138).
          .select({ id: users.id })
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .then((rows: any[]) => rows[0] ?? null);

        if (!user) {
          return [];
        }

        // Get user payments to extract product information
        const userPayments = await db.select().from(payments).where(eq(payments.userId, userId));

        // Extract unique products from payment metadata
        const dbProductsMap = new Map<string, ProductData>();

        for (const payment of userPayments) {
          try {
            const metadata = JSON.parse(payment.metadata ?? "{}");
            const productId =
              metadata.productId ?? metadata.variant_id ?? metadata.product_id ?? payment.orderId;

            // Enhanced product name extraction from multiple possible fields
            const productName =
              metadata.productName ??
              metadata.variant_name ??
              metadata.product_name ??
              "Unknown Product";

            if (productId && !dbProductsMap.has(productId)) {
              dbProductsMap.set(productId, {
                id: productId,
                name: productName,
                price: (payment.amount ?? 0) / 100,
                description: metadata.description ?? "",
                provider: payment.processor ?? "unknown",
                // Add other fields as needed
              });
            }
          } catch {
            // Skip invalid metadata
          }
        }

        return Array.from(dbProductsMap.values());
      }, []);

      // If provider is specified, only check that provider
      if (provider && hasProvider(provider)) {
        const paymentProvider = getProvider(provider);
        if (paymentProvider && isProviderEnabled(provider)) {
          const providerProducts = await paymentProvider.getUserPurchasedProducts(userId);
          // Merge with database products
          return [...dbProducts, ...providerProducts];
        }
        return dbProducts;
      }

      // Otherwise, get products from all enabled providers
      const providers = getEnabledProviders();
      const productPromises = providers.map((provider) =>
        provider.getUserPurchasedProducts(userId).catch((error) => {
          logger.error(`Error getting products from provider ${provider.id}:`, error);
          return [];
        })
      );

      const providerProducts = await Promise.all(productPromises);

      // Merge products from all sources
      const allProducts = [...dbProducts, ...providerProducts.flat()];

      return allProducts;
    } catch (error) {
      logger.error("Error getting user purchased products:", error);
      return [];
    }
  },

  /**
   * Gets all payments for a user
   * @param userId - The ID of the user
   * @returns Array of payments
   */
  async getUserPayments(userId: string): Promise<Payment[]> {
    logger.debug("Fetching user payments", { userId });

    return safeDbExecute(async (db) => {
      const userPayments = await db
        .select()
        .from(payments)
        .where(eq(payments.userId, userId))
        .orderBy(payments.createdAt);

      logger.debug("User payments fetched", {
        userId,
        count: userPayments.length,
        totalAmount: userPayments.reduce((sum: number, p: Payment) => sum + (p.amount ?? 0), 0),
      });

      return userPayments;
    }, []);
  },

  /**
   * Creates a new payment in the database
   * @param data Payment data to create
   * @returns The created payment or null if database unavailable
   */
  async createPayment(data: {
    userId: string;
    orderId: string;
    amount: number;
    status: string;
    processor?: string;
    isFreeProduct?: boolean;
    metadata?: Record<string, unknown>;
  }): Promise<Payment | null> {
    try {
      return await safeDbExecute(async (db) => {
        // Single atomic insert. The unique index on payment.order_id is the
        // arbiter, so two concurrent webhook deliveries for the same order
        // cannot both land -- the loser inserts nothing. The old
        // check-then-insert left a race window wide enough for a provider
        // retry to double-credit a customer.
        const newPayment = await db
          .insert(payments)
          .values({
            userId: data.userId,
            orderId: data.orderId,
            processorOrderId: data.orderId, // Store same value for consistency
            amount: data.amount,
            status: data.status,
            processor: data.processor ?? "unknown",
            isFreeProduct: data.isFreeProduct ?? false,
            metadata: JSON.stringify(data.metadata ?? {}),
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .onConflictDoNothing({ target: payments.orderId })
          .returning()
          .then((rows: any[]) => rows[0] ?? null);

        if (!newPayment) {
          // Lost the race, or this order was already recorded. Read back the
          // row that won so callers still get a payment -- several of them
          // treat a null return as a hard failure and throw.
          const existingPayment = await db
            .select()
            .from(payments)
            .where(eq(payments.orderId, data.orderId))
            .limit(1)
            .then((rows: any[]) => rows[0] ?? null);

          // Check who owns the row that won. Same user is the redelivery
          // this guard exists to swallow, including the known dual write
          // where the webhook and the checkout success page both record one
          // sale under different processor strings. A different user means
          // this caller's payment was never recorded and the row we are
          // about to hand back is somebody else's, which is worth an error
          // rather than a debug line about a payment that already exists.
          if (existingPayment?.userId === data.userId) {
            logger.debug("Payment already exists", {
              orderId: data.orderId,
              paymentId: existingPayment.id,
              existingProcessor: existingPayment.processor,
            });
          } else {
            logger.error("Payment NOT recorded: order id already held by another user's payment", {
              orderId: data.orderId,
              intendedUserId: data.userId,
              intendedProcessor: data.processor ?? "unknown",
              existingPaymentId: existingPayment?.id ?? null,
              existingUserId: existingPayment?.userId ?? null,
              existingProcessor: existingPayment?.processor ?? null,
            });
          }

          return existingPayment;
        }

        logger.info("Payment created", {
          paymentId: newPayment?.id,
          orderId: data.orderId,
          userId: data.userId,
          amount: data.amount,
          status: data.status,
          processor: data.processor,
        });

        return newPayment;
      }, null);
    } catch (error) {
      logger.error("Error creating payment", { error, orderId: data.orderId });
      throw error;
    }
  },

  /**
   * Records or refreshes the customer behind a payment event.
   *
   * Idempotent on (`provider`, `providerCustomerId`): the same webhook replayed,
   * or four events from one checkout, produce one row. `firstPaidAt` is written
   * on insert and only ever moves earlier; `lastPaidAt` only ever moves later.
   * Every other provider field overwrites only when the event actually supplies
   * one, so a sparse Stripe event cannot blank a product name a Lemon Squeezy
   * order already recorded.
   *
   * **This function never throws.** It is called from webhook handlers, where a
   * thrown error becomes a 500, and a 500 makes the provider retry a payment
   * that already succeeded. A customer row is worth less than that, so every
   * failure path logs and returns null.
   *
   * @returns The stored row, or null when there was no usable key, no database,
   *   or the write failed.
   */
  async upsertCustomer(input: UpsertCustomerInput): Promise<Customer | null> {
    try {
      const providerCustomerId =
        input.providerCustomerId === null || input.providerCustomerId === undefined
          ? null
          : String(input.providerCustomerId).trim() || null;

      if (!providerCustomerId) {
        // Not an error. Several provider events legitimately carry no customer
        // id (a guest Lemon Squeezy order, a payment intent with no customer),
        // and there is no key to make the write idempotent on.
        logger.debug("Skipping customer upsert: provider sent no customer id", {
          provider: input.provider,
          email: normalizeEmail(input.email),
        });
        return null;
      }

      if (!input.provider) {
        logger.warn("Skipping customer upsert: no provider", { providerCustomerId });
        return null;
      }

      const paidAt = toDate(input.paidAt);
      const firstPaidAt = toDate(input.firstPaidAt) ?? paidAt;
      const email = normalizeEmail(input.email);
      const sourceApp = input.sourceApp ?? siteConfig.name;

      return await safeDbExecute(async (db) => {
        const [row] = await db
          .insert(customers)
          .values({
            provider: input.provider,
            providerCustomerId,
            email,
            product: input.product ?? null,
            plan: input.plan ?? null,
            status: input.status ?? null,
            firstPaidAt,
            lastPaidAt: paidAt,
            sourceApp,
          })
          .onConflictDoUpdate({
            target: [customers.provider, customers.providerCustomerId],
            set: {
              /*
               * LEAST and GREATEST ignore NULL arguments in Postgres (they
               * return NULL only when every argument is NULL), which is exactly
               * the semantics wanted here: an event with no timestamp leaves
               * both columns alone, and the first event to carry one sets them.
               */
              firstPaidAt: sql`LEAST(${customers.firstPaidAt}, excluded.first_paid_at)`,
              lastPaidAt: sql`GREATEST(${customers.lastPaidAt}, excluded.last_paid_at)`,
              // COALESCE(excluded, stored): the newest non-null value wins, and
              // an event that omits a field cannot blank it.
              email: sql`COALESCE(excluded.email, ${customers.email})`,
              product: sql`COALESCE(excluded.product, ${customers.product})`,
              plan: sql`COALESCE(excluded.plan, ${customers.plan})`,
              status: sql`COALESCE(excluded.status, ${customers.status})`,
              // Reversed on purpose: `sourceApp` records where the customer was
              // acquired, so the first deployment to see them keeps the credit.
              sourceApp: sql`COALESCE(${customers.sourceApp}, excluded.source_app)`,
              // `$onUpdate` only fires for a Drizzle .update(), not for the
              // update half of an upsert, so this one is set by hand.
              updatedAt: new Date(),
            },
          })
          .returning();

        logger.debug("Customer upserted", {
          customerId: row?.id,
          provider: input.provider,
          providerCustomerId,
        });

        return row ?? null;
      }, null);
    } catch (error) {
      // safeDbExecute already absorbs database errors; this catches everything
      // else so no shape of bad provider payload can reach the handler.
      logger.error("Error upserting customer", {
        error,
        provider: input.provider,
      });
      return null;
    }
  },

  /**
   * Moves every Stripe row that belongs to one subscription to `status`.
   *
   * A subscription can own several rows: the one keyed on the subscription id
   * (`customer.subscription.*`) and the checkout-session row, which carries the
   * id as `metadata.subscriptionId`. Rows are matched in code, not SQL, because
   * `metadata` is a text column that may hold anything. Scoped to `userId` and
   * `processor = "stripe"` so one subscription id can never touch another
   * user's or another processor's row.
   *
   * @returns the number of rows whose status actually changed
   */
  async setStripeSubscriptionStatus(
    userId: string,
    subscriptionId: string,
    status: string
  ): Promise<number> {
    return safeDbExecute(async (db) => {
      const rows = await db
        .select({
          id: payments.id,
          orderId: payments.orderId,
          status: payments.status,
          metadata: payments.metadata,
        })
        .from(payments)
        .where(and(eq(payments.userId, userId), eq(payments.processor, "stripe")));

      const ids = rows
        .filter(
          (row) =>
            row.status !== status &&
            (row.orderId === subscriptionId ||
              parsePaymentMetadata(row.metadata).subscriptionId === subscriptionId)
        )
        .map((row) => row.id);

      if (ids.length === 0) return 0;

      await db
        .update(payments)
        .set({ status, updatedAt: new Date() })
        .where(inArray(payments.id, ids));

      logger.info("Stripe subscription payment status updated", {
        subscriptionId,
        status,
        rows: ids.length,
      });
      return ids.length;
    }, 0);
  },

  /**
   * Updates a payment's status
   * @param orderId - The order ID
   * @param status - The new status
   * @returns The updated payment or null if not found or database unavailable
   */
  async updatePaymentStatus(orderId: string, status: string): Promise<Payment | null> {
    logger.debug("Updating payment status", { orderId, status });

    return safeDbExecute(async (db) => {
      const [payment] = await db
        .update(payments)
        .set({ status, updatedAt: new Date() })
        .where(eq(payments.orderId, orderId))
        .returning();

      if (!payment) {
        logger.error("Payment not found for status update", { orderId, status });
        return null;
      }

      logger.debug("Payment status updated", {
        paymentId: payment.id,
        orderId,
        oldStatus: payment.status,
        newStatus: status,
        processor: payment.processor,
      });

      return payment;
    }, null);
  },

  /**
   * Gets a payment by order ID
   * @param orderId - The order ID
   * @returns The payment if found
   */
  async getPaymentByOrderId(orderId: string): Promise<Payment | null> {
    logger.debug("Fetching payment by order ID", { orderId });

    return safeDbExecute(async (db) => {
      return await db
        .select()
        .from(payments)
        .where(eq(payments.orderId, orderId))
        .limit(1)
        .then((rows) => rows[0] ?? null);
    }, null);
  },

  /**
   * Gets all payments with user information for admin dashboard
   * This fetches from the database AND all configured payment providers,
   * merging the results and indicating which records exist in the database.
   * @returns Array of payment data with user information
   */
  async getPaymentsWithUsers(): Promise<PaymentData[]> {
    const combinedPayments = new Map<string, PaymentData>();
    /*
     * Users are looked up twice below: by id for DB payments, and by email for
     * provider orders. Index both ways up front so each lookup is O(1) instead
     * of a linear scan per payment/order (the N+1 this method used to have).
     */
    let usersById = new Map<string, PaymentUser>();
    let usersByEmail = new Map<string, PaymentUser>();

    try {
      // Use safeDbExecute to handle database unavailability
      const dbPaymentsData = await safeDbExecute(async (db) => {
        // Get all users from the database. Explicit projection: this is an
        // unfiltered read of every row, so `select()` would pull every
        // password hash in the table into process memory to render four
        // display fields (LAC-5138).
        const allUsers = await db.select(publicUserSelect).from(users);
        usersById = new Map(allUsers.map((u) => [u.id, u]));
        usersByEmail = new Map();
        for (const user of allUsers) {
          if (!user.email) continue;
          const key = user.email.toLowerCase();
          // First writer wins, matching the Array.find() this replaced.
          if (!usersByEmail.has(key)) usersByEmail.set(key, user);
        }

        // Get all payments from the database
        const dbPayments = await db.select().from(payments);
        logger.debug(`Fetched ${dbPayments.length} payments from database.`);

        // Process database payments
        const dbPaymentsMap = new Map<string, PaymentData>();

        for (const payment of dbPayments) {
          const user = payment.userId ? usersById.get(payment.userId) : undefined;
          let productName = "Unknown Product";
          let variantName: string | null = null;
          let isFreeProduct = payment.isFreeProduct ?? false;

          // First check if productName is stored directly in the database
          if (payment.productName) {
            productName = payment.productName;
          } else {
            // Fallback to metadata extraction for legacy payments
            try {
              if (payment.metadata) {
                const metadata = JSON.parse(payment.metadata);

                // Enhanced product name extraction from multiple possible fields
                productName =
                  metadata.productName ??
                  metadata.product_name ??
                  metadata.variant_name ??
                  "Unknown Product";

                // Extract variant name separately
                variantName = metadata.variantName ?? metadata.variant_name ?? null;

                if (metadata.isFreeProduct !== undefined) {
                  isFreeProduct = metadata.isFreeProduct;
                }
              }
            } catch (error) {
              const errorMessage = error instanceof Error ? error.message : String(error);
              logger.warn(`Failed to parse metadata for DB payment ID: ${payment.id}`, {
                error: errorMessage,
              });
            }
          }

          const processorOrderId = payment.processorOrderId ?? payment.orderId;
          if (!processorOrderId) {
            logger.warn(`Skipping DB payment ID ${payment.id} due to missing order identifier.`);
            continue;
          }

          const compositeKey = `${payment.processor ?? "unknown"}:${processorOrderId}`;

          dbPaymentsMap.set(compositeKey, {
            id: payment.id.toString(),
            orderId: processorOrderId,
            userEmail: user?.email ?? "unknown@example.com",
            userName: user?.name ?? null,
            userImage: user?.image ?? null,
            amount: (payment.amount ?? 0) / 100,
            status: payment.status as "paid" | "refunded" | "pending",
            productName,
            variantName,
            purchaseDate: payment.purchasedAt ?? new Date(payment.createdAt),
            processor: payment.processor ?? "unknown",
            isFreeProduct,
            isInDatabase: true,
          });
        }

        return dbPaymentsMap;
      }, new Map<string, PaymentData>());

      // Copy database payments to the combined map
      for (const [key, value] of dbPaymentsData) {
        combinedPayments.set(key, value);
      }

      // Get payments from all enabled providers
      const providers = getEnabledProviders();
      logger.debug(`Fetching payments from ${providers.length} enabled providers.`);

      for (const provider of providers) {
        try {
          const apiOrders: OrderData[] = await provider.getAllOrders();
          logger.debug(`Fetched ${apiOrders.length} orders from provider: ${provider.id}`);

          for (const order of apiOrders) {
            if (!order.orderId) {
              logger.warn(
                `Skipping API order from ${provider.id} with internal ID ${order.id} due to missing order identifier.`
              );
              continue;
            }

            const compositeKey = `${provider.id}:${order.orderId}`;
            const existingEntry = combinedPayments.get(compositeKey);

            if (existingEntry) {
              // Update existing DB entry with potentially fresher API data
              if (existingEntry.isInDatabase) {
                existingEntry.status = order.status;
                existingEntry.amount = order.amount;
                existingEntry.productName = order.productName || existingEntry.productName;
                // Try to extract variant name from order attributes if available
                if ((order as any).attributes) {
                  const orderAttributes = (order as any).attributes;
                  const variantName =
                    orderAttributes.first_order_item?.variant_name ??
                    orderAttributes.variant_name ??
                    null;
                  if (variantName && !existingEntry.variantName) {
                    existingEntry.variantName = variantName;
                  }
                }
                /*
                 * Handle free vs discounted products correctly:
                 * - Free products: Never went through payment processing
                 * - Discounted products: Went through payment processing with 100% discount
                 *
                 * Users with 100% discounts should be treated as paid customers since they
                 * completed the checkout process, even if the final amount was $0.
                 */
                existingEntry.isFreeProduct =
                  (order as any).isFreeProduct !== undefined
                    ? (order as any).isFreeProduct
                    : order.status !== "paid" && order.amount === 0;
              }
            } else {
              // Add new entry from API (not found in DB)
              const user = order.userEmail
                ? usersByEmail.get(order.userEmail.toLowerCase())
                : undefined;
              /*
               * Handle free vs discounted products correctly:
               * - Free products: Never went through payment processing
               * - Discounted products: Went through payment processing with 100% discount
               *
               * Users with 100% discounts should be treated as paid customers since they
               * completed the checkout process, even if the final amount was $0.
               */
              const isFreeProduct =
                (order as any).isFreeProduct !== undefined
                  ? (order as any).isFreeProduct
                  : order.status !== "paid" && order.amount === 0;

              // Try to extract variant name from order attributes if available
              let variantName: string | null = null;
              if ((order as any).attributes) {
                const orderAttributes = (order as any).attributes;
                variantName =
                  orderAttributes.first_order_item?.variant_name ??
                  orderAttributes.variant_name ??
                  null;
              }

              combinedPayments.set(compositeKey, {
                id: order.id,
                orderId: order.orderId,
                userEmail: order.userEmail || "unknown@example.com",
                userName: order.userName ?? user?.name ?? null,
                userImage: user?.image ?? null,
                amount: order.amount,
                status: order.status,
                productName: order.productName || "Unknown Product",
                variantName,
                purchaseDate: order.purchaseDate,
                processor: provider.id,
                isFreeProduct,
                isInDatabase: false,
              });
            }
          }
        } catch (error) {
          const errorMessage = error instanceof Error ? error.message : String(error);
          logger.error(`Error fetching or processing orders from provider ${provider.id}`, {
            error: errorMessage,
          });
        }
      }

      // Convert map values to array and sort
      const finalPaymentData = Array.from(combinedPayments.values()).sort((a, b) => {
        const dateA = a.purchaseDate instanceof Date ? a.purchaseDate.getTime() : 0;
        const dateB = b.purchaseDate instanceof Date ? b.purchaseDate.getTime() : 0;
        return dateB - dateA;
      });

      logger.info(`Returning ${finalPaymentData.length} combined payments.`);
      return finalPaymentData;
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Error getting combined payments with users:", { error: errorMessage });

      const partialData = Array.from(combinedPayments.values()).sort((a, b) => {
        const dateA = a.purchaseDate instanceof Date ? a.purchaseDate.getTime() : 0;
        const dateB = b.purchaseDate instanceof Date ? b.purchaseDate.getTime() : 0;
        return dateB - dateA;
      });
      logger.warn(`Returning ${partialData.length} partial payments due to error.`);
      return partialData.length > 0 ? partialData : [];
    }
  },

  /**
   * Fetches all users with their payment status from all payment providers
   * This is used in the admin dashboard to display user payment information
   * @returns Array of users with payment information
   */
  async getUsersWithPayments(): Promise<UserData[]> {
    try {
      return await safeDbExecute(async (db) => {
        // Get all users. Same unfiltered read as `getPaymentsWithUsers`, with
        // the three extra columns `buildUserData` maps into `UserData`. The
        // password hash is not one of them (LAC-5138).
        const allUsers = await db.select(usersWithPaymentsSelect).from(users);

        // Get all payments
        const allPayments = await db.select().from(payments);

        /*
         * Bucket payments by owner in one pass. The previous version ran
         * allPayments.filter() once per user, which is O(users x payments) and
         * was the dominant cost on this admin route.
         */
        const paymentsByUserId = new Map<string, (typeof allPayments)[number][]>();
        for (const payment of allPayments) {
          if (!payment.userId) continue;
          const bucket = paymentsByUserId.get(payment.userId);
          if (bucket) {
            bucket.push(payment);
          } else {
            paymentsByUserId.set(payment.userId, [payment]);
          }
        }
        for (const bucket of paymentsByUserId.values()) {
          // Newest first.
          bucket.sort(
            (a: any, b: any) => new Date(b.createdAt).getTime() - new Date(a.createdAt).getTime()
          );
        }

        /*
         * Provider lookups are network-bound and were previously awaited one
         * user at a time. Run a bounded number of users concurrently instead:
         * unbounded Promise.all over every user would open
         * users x providers x 2 requests at once and trip provider rate limits.
         */
        const providers = getEnabledProviders();

        const buildUserData = async (user: (typeof allUsers)[number]): Promise<UserData> => {
          const userPayments = paymentsByUserId.get(user.id) ?? [];

          // Map payments to Purchase format
          const purchases: Purchase[] = userPayments.map((payment: any) => {
            let productName = "Unknown Product";
            let variantName: string | null = null;

            // First check if productName is stored directly in the database
            if (payment.productName) {
              productName = payment.productName;
            } else {
              // Fallback to metadata extraction for legacy payments
              try {
                if (payment.metadata) {
                  const metadata = JSON.parse(payment.metadata as string);

                  // Enhanced product name extraction from multiple possible fields
                  productName =
                    metadata.productName ??
                    metadata.product_name ??
                    metadata.variant_name ??
                    "Unknown Product";

                  // Extract variant name separately
                  variantName = metadata.variantName ?? metadata.variant_name ?? null;
                }
              } catch (_error) {
                // Ignore parsing errors
              }
            }

            return {
              id: String(payment.id),
              productName,
              variantName,
              amount: (payment.amount ?? 0) / 100,
              status: payment.status as "paid" | "refunded" | "pending",
              purchaseDate: new Date(payment.createdAt),
              orderId: payment.orderId ?? payment.processorOrderId ?? "",
              processor: payment.processor ?? "unknown",
              isFreeProduct: payment.isFreeProduct ?? false,
            };
          });

          // Check payment status from all payment providers, in parallel per user
          const statusResults = await Promise.all(
            providers.map(async (provider) => {
              try {
                const [paymentStatus, subscriptionStatus] = await Promise.all([
                  provider.getPaymentStatus(user.id),
                  provider.hasUserActiveSubscription(user.id),
                ]);
                return { provider: provider.id, paymentStatus, subscriptionStatus };
              } catch (error) {
                const errorMessage = error instanceof Error ? error.message : String(error);
                logger.error(`Error checking ${provider.name} payment status:`, {
                  userId: user.id,
                  error: errorMessage,
                });
                return { provider: provider.id, paymentStatus: false, subscriptionStatus: false };
              }
            })
          );

          const providerStatuses: Record<string, boolean> = {};
          let hasPaid = false;
          let hasActiveSubscription = false;

          for (const result of statusResults) {
            providerStatuses[result.provider] = result.paymentStatus;
            if (result.paymentStatus) hasPaid = true;
            if (result.subscriptionStatus) hasActiveSubscription = true;
          }

          const hadSubscription = user.metadata
            ? (JSON.parse(user.metadata)?.hadSubscription ?? false)
            : false;

          // Get the last purchase date
          const lastPurchaseDate =
            userPayments.length > 0 && userPayments[0]?.createdAt
              ? new Date(userPayments[0].createdAt)
              : null;

          return {
            id: user.id,
            email: user.email || "",
            name: user.name,
            image: user.image,
            role: user.role,
            hasPaid,
            hasActiveSubscription,
            hadSubscription,
            createdAt: new Date(user.createdAt),
            lastPurchaseDate,
            totalPurchases: userPayments.length,
            purchases,
            providerStatuses,
          };
        };

        const userData: UserData[] = [];
        for (let i = 0; i < allUsers.length; i += USER_PAYMENT_CONCURRENCY) {
          const batch = allUsers.slice(i, i + USER_PAYMENT_CONCURRENCY);
          userData.push(...(await Promise.all(batch.map(buildUserData))));
        }

        return userData;
      }, []);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error("Error getting users with payments:", { error: errorMessage });
      return [];
    }
  },

  /**
   * Imports payments from all providers into the database
   * @returns Stats about the import process for each provider
   */
  async importAllPayments(): Promise<Record<string, any>> {
    logger.info("Starting import of all payments");

    const providers = getEnabledProviders();
    const results: Record<string, any> = {};

    if (providers.length === 0) {
      logger.warn("No payment providers are enabled");
      return results;
    }

    // Import payments from each provider with timeout and error handling
    const importPromises = providers.map(async (provider) => {
      const providerResult = {
        provider: provider.id,
        stats: null as any,
        error: null as string | null,
        duration: 0,
      };

      const startTime = Date.now();

      try {
        logger.info(`Starting payment import for ${provider.name}`);

        // Add timeout to prevent hanging
        const importPromise = provider.importPayments();
        const timeoutPromise = new Promise<never>((_, reject) => {
          setTimeout(
            () => {
              reject(new Error(`Import timeout after 5 minutes for ${provider.name}`));
            },
            5 * 60 * 1000
          ); // 5 minutes timeout
        });

        const stats = await Promise.race([importPromise, timeoutPromise]);
        providerResult.stats = stats;
        providerResult.duration = Date.now() - startTime;

        logger.info(`Completed payment import for ${provider.name}`, {
          stats,
          duration: providerResult.duration,
        });

        return providerResult;
      } catch (error) {
        const errorMessage = error instanceof Error ? error.message : String(error);
        providerResult.error = errorMessage;
        providerResult.duration = Date.now() - startTime;

        logger.error(`Error during ${provider.name} import`, {
          error: errorMessage,
          duration: providerResult.duration,
        });

        return providerResult;
      }
    });

    // Wait for all imports to complete (or timeout)
    const allResults = await Promise.all(importPromises);

    // Format results for response
    for (const result of allResults) {
      if (result.error) {
        results[result.provider] = {
          error: result.error,
          duration: result.duration,
        };
      } else {
        results[result.provider] = {
          ...result.stats,
          duration: result.duration,
        };
      }
    }

    logger.info("All payment imports complete", { results });
    return results;
  },

  /**
   * Creates a checkout URL for a product
   * @param options Checkout options
   * @param providerId The ID of the provider to use
   * @returns The checkout URL
   */
  async createCheckoutUrl(
    options: {
      productId: string;
      email?: string;
      userId?: string;
      metadata?: Record<string, any>;
      successUrl?: string;
      cancelUrl?: string;
    },
    providerId: string
  ): Promise<string | null> {
    try {
      const provider = getProvider(providerId);

      if (!provider || !isProviderEnabled(providerId)) {
        logger.error(`Provider ${providerId} not found or not enabled`);
        return null;
      }

      return await provider.createCheckoutUrl(options);
    } catch (error) {
      const errorMessage = error instanceof Error ? error.message : String(error);
      logger.error(`Error creating checkout URL with provider ${providerId}:`, {
        error: errorMessage,
      });
      return null;
    }
  },

  /**
   * Gets all available providers
   * @returns Array of provider information
   */
  getProviders(): { id: string; name: string; enabled: boolean }[] {
    const allProviderData = getEnabledProviders().map((provider) => ({
      id: provider.id,
      name: provider.name,
      enabled: provider.isEnabled,
    }));
    return allProviderData;
  },
};

export { PaymentService };
