import { headers } from "next/headers";
import { NextResponse } from "next/server";
import Stripe from "stripe";
import { env } from "@/env";
import { logger } from "@/lib/logger";
import { verifyStripeWebhookSignature } from "@/lib/stripe";
import { PaymentService } from "@/server/services/payment-service";
import { userService } from "@/server/services/user-service";

/**
 * Stripe webhook handler
 * @see https://stripe.com/docs/webhooks
 * @see https://stripe.com/docs/webhooks/quickstart
 */

/**
 * The product id behind a subscription item.
 *
 * `price.product` is a bare id string on an unexpanded webhook payload and a
 * `Product` object when the event was configured to expand it. Calling
 * `.toString()` on it blindly would store the literal "[object Object]", so the
 * object case is unwrapped and anything else becomes null.
 */
function productIdOf(price: Stripe.Price | undefined): string | null {
  const product = price?.product;
  if (typeof product === "string") return product;
  if (product && typeof product === "object" && "id" in product) return product.id;
  return null;
}

function subscriptionIdOf(subscription: string | { id: string } | null | undefined): string | null {
  if (!subscription) return null;
  return typeof subscription === "string" ? subscription : subscription.id;
}

/**
 * Stripe statuses that mean the entitlement is gone. An allowlist on purpose:
 * `incomplete` (every new Checkout subscription, before first payment confirms)
 * and `trialing` must never revoke, and Stripe can deliver `.created` after the
 * `.updated(active)` that superseded it.
 */
const REVOKING_SUBSCRIPTION_STATUSES = new Set([
  "canceled",
  "unpaid",
  "past_due",
  "incomplete_expired",
  "paused",
]);

/**
 * Status a payments row takes when Stripe says the subscription is not active.
 * Anything outside the entitlement allowlist denies access; the spelling
 * matches what the removed Lemon Squeezy handler wrote.
 */
const inactiveRowStatus = (subscriptionStatus: string): string =>
  subscriptionStatus === "canceled" ? "cancelled" : subscriptionStatus;

/**
 * Mirror the paying customer into the `customers` table.
 *
 * Stripe's customer id is the idempotency key. Every call site below already
 * has the retrieved, non-deleted customer object, so email and name come from
 * Stripe rather than from anything the buyer typed into a checkout URL.
 *
 * Only reachable after `verifyStripeWebhookSignature` in POST.
 * `upsertCustomer` never throws, so a customer-table failure cannot become a
 * 500 and make Stripe retry a payment that already succeeded.
 */
async function recordCustomer(fields: {
  customer: Stripe.Customer;
  product?: string | null;
  plan?: string | null;
  status?: string | null;
  paidAt?: number | null;
}): Promise<void> {
  await PaymentService.upsertCustomer({
    provider: "stripe",
    providerCustomerId: fields.customer.id,
    email: fields.customer.email,
    product: fields.product,
    plan: fields.plan,
    status: fields.status,
    paidAt: fields.paidAt,
  });
}

export async function POST(request: Request) {
  const startTime = Date.now();
  logger.info("Stripe webhook request received");

  try {
    // Check if Stripe is enabled
    if (!env.NEXT_PUBLIC_FEATURE_STRIPE_ENABLED) {
      logger.warn("Stripe webhook received but Stripe is not enabled");
      return new NextResponse("Stripe not enabled", { status: 400 });
    }

    // Get the signature from the headers
    const headersList = await headers();
    const signature = headersList.get("stripe-signature");

    if (!signature) {
      logger.warn("Missing Stripe signature in webhook request", {
        headers: Object.fromEntries(headersList.entries()),
      });
      return new NextResponse("Missing signature", { status: 401 });
    }

    // Get the raw body
    const body = await request.text();

    // Verify webhook signature
    const isValid = verifyStripeWebhookSignature(body, signature);
    if (!isValid) {
      logger.error("Invalid Stripe webhook signature");
      return new NextResponse("Invalid signature", { status: 401 });
    }

    // Parse the webhook event
    const event = JSON.parse(body) as Stripe.Event;

    logger.info("Processing Stripe webhook event", {
      eventType: event.type,
      eventId: event.id,
      livemode: event.livemode,
    });

    // Handle different webhook events
    switch (event.type) {
      case "checkout.session.completed": {
        const session = event.data.object;
        logger.debug("Processing checkout session completed", { sessionId: session.id });

        if (session.payment_status === "paid" && session.customer) {
          try {
            const stripe = new Stripe(env.STRIPE_SECRET_KEY!, {
              apiVersion: (env.STRIPE_API_VERSION as Stripe.LatestApiVersion) ?? "2023-10-16",
            });

            // Get customer ID - handle both string and object cases
            const customerId =
              typeof session.customer === "string" ? session.customer : session.customer.id;
            const customer = await stripe.customers.retrieve(customerId);

            if (customer && !customer.deleted) {
              // Find or create user by email
              const { user } = await userService.findOrCreateUserByEmail(customer.email!, {
                name: customer.name ?? undefined,
              });

              // Create payment record
              await PaymentService.createPayment({
                userId: user.id,
                orderId: session.id,
                status: "completed",
                amount: (session.amount_total ?? 0) / 100, // Convert from cents
                processor: "stripe",
                metadata: {
                  sessionId: session.id,
                  customerId: customer.id,
                  customerEmail: customer.email,
                  paymentStatus: session.payment_status,
                  mode: session.mode,
                  // The cancel handler finds this row through this id; without it
                  // a cancelled subscription leaves the session row granting access.
                  ...(subscriptionIdOf(session.subscription) && {
                    subscriptionId: subscriptionIdOf(session.subscription),
                  }),
                },
              });

              await recordCustomer({
                customer,
                plan: session.mode,
                status: session.payment_status,
                paidAt: session.created,
              });

              logger.info("Checkout session payment recorded", {
                sessionId: session.id,
                userId: user.id,
                customerEmail: customer.email,
                amount: session.amount_total,
              });
            }
          } catch (error) {
            logger.error("Error processing checkout session completed", {
              sessionId: session.id,
              error,
            });
          }
        }
        break;
      }

      case "payment_intent.succeeded": {
        const paymentIntent = event.data.object;
        logger.debug("Processing payment intent succeeded", {
          paymentIntentId: paymentIntent.id,
        });

        if (paymentIntent.customer) {
          try {
            const stripe = new Stripe(env.STRIPE_SECRET_KEY!, {
              apiVersion: (env.STRIPE_API_VERSION as Stripe.LatestApiVersion) ?? "2023-10-16",
            });

            // Get customer ID - handle both string and object cases
            const customerId =
              typeof paymentIntent.customer === "string"
                ? paymentIntent.customer
                : paymentIntent.customer.id;
            const customer = await stripe.customers.retrieve(customerId);

            if (customer && !customer.deleted) {
              // Find or create user by email
              const { user } = await userService.findOrCreateUserByEmail(customer.email!, {
                name: customer.name ?? undefined,
              });

              // Check if we already have a payment record for this payment intent
              const existingPayment = await PaymentService.getPaymentByOrderId(paymentIntent.id);

              // A subscription renewal arrives as an intent with an invoice. Its
              // entitlement is the subscription row, which the cancel handler can
              // flip; a standalone row per renewal could never be revoked.
              const isSubscriptionInvoicePayment = Boolean(
                (paymentIntent as { invoice?: unknown }).invoice
              );

              if (isSubscriptionInvoicePayment) {
                logger.debug("Skipping payment row for subscription invoice payment", {
                  paymentIntentId: paymentIntent.id,
                });
              } else if (!existingPayment) {
                // Create payment record
                await PaymentService.createPayment({
                  userId: user.id,
                  orderId: paymentIntent.id,
                  status: "completed",
                  amount: paymentIntent.amount / 100, // Convert from cents
                  processor: "stripe",
                  metadata: {
                    paymentIntentId: paymentIntent.id,
                    customerId: customer.id,
                    customerEmail: customer.email,
                    paymentMethod: paymentIntent.payment_method,
                  },
                });

                logger.info("Payment intent payment recorded", {
                  paymentIntentId: paymentIntent.id,
                  userId: user.id,
                  customerEmail: customer.email,
                  amount: paymentIntent.amount,
                });
              } else {
                logger.debug("Payment intent already recorded", {
                  paymentIntentId: paymentIntent.id,
                  existingPaymentId: existingPayment.id,
                });
              }

              // Outside the branch above: a replayed intent should still refresh
              // the customer row, and the upsert is idempotent.
              await recordCustomer({
                customer,
                status: paymentIntent.status,
                paidAt: paymentIntent.created,
              });
            }
          } catch (error) {
            logger.error("Error processing payment intent succeeded", {
              paymentIntentId: paymentIntent.id,
              error,
            });
          }
        }
        break;
      }

      case "customer.subscription.created":
      case "customer.subscription.deleted":
      case "customer.subscription.updated": {
        const subscription = event.data.object;
        logger.debug("Processing subscription event", {
          subscriptionId: subscription.id,
          status: subscription.status,
          eventType: event.type,
        });

        try {
          const stripe = new Stripe(env.STRIPE_SECRET_KEY!, {
            apiVersion: (env.STRIPE_API_VERSION as Stripe.LatestApiVersion) ?? "2023-10-16",
          });

          // Get customer ID - handle both string and object cases
          const customerId =
            typeof subscription.customer === "string"
              ? subscription.customer
              : subscription.customer.id;
          const customer = await stripe.customers.retrieve(customerId);

          if (customer && !customer.deleted) {
            // Find or create user by email
            const { user } = await userService.findOrCreateUserByEmail(customer.email!, {
              name: customer.name ?? undefined,
            });

            // Ahead of the active-only branch: a cancellation or a past_due
            // subscription is exactly the status change worth recording.
            await recordCustomer({
              customer,
              product: productIdOf(subscription.items.data[0]?.price),
              plan: subscription.items.data[0]?.price.nickname ?? null,
              status: subscription.status,
              // Only an active subscription counts as paid.
              paidAt: subscription.status === "active" ? subscription.start_date : null,
            });

            // Only statuses that end the entitlement revoke. Cancellation arrives
            // as `.updated` (status canceled) or `.deleted`; both land here.
            // `incomplete` and `trialing` leave the rows untouched.
            if (REVOKING_SUBSCRIPTION_STATUSES.has(subscription.status)) {
              await PaymentService.setStripeSubscriptionStatus(
                user.id,
                subscription.id,
                inactiveRowStatus(subscription.status)
              );
            }

            // For active subscriptions, ensure we have a payment record
            if (subscription.status === "active") {
              const existingPayment = await PaymentService.getPaymentByOrderId(subscription.id);

              if (existingPayment && existingPayment.status !== "completed") {
                // Resubscribed. An event older than the row's last change is a
                // replay of history, and must not undo a later cancellation.
                const rowChangedAt = existingPayment.updatedAt?.getTime() ?? 0;
                if (event.created * 1000 >= rowChangedAt) {
                  await PaymentService.setStripeSubscriptionStatus(
                    user.id,
                    subscription.id,
                    "completed"
                  );
                }
              }

              if (!existingPayment) {
                // Get the subscription amount from the first item
                const amount = subscription.items.data[0]?.price.unit_amount ?? 0;

                const metadata: Record<string, any> = {
                  subscriptionId: subscription.id,
                  customerId: customer.id,
                  customerEmail: customer.email,
                  subscriptionStatus: subscription.status,
                };

                if (
                  Object.hasOwn(subscription, "current_period_start") &&
                  typeof (subscription as any).current_period_start === "number"
                ) {
                  metadata.currentPeriodStart = new Date(
                    (subscription as any).current_period_start * 1000
                  ).toISOString();
                }

                if (
                  Object.hasOwn(subscription, "current_period_end") &&
                  typeof (subscription as any).current_period_end === "number"
                ) {
                  metadata.currentPeriodEnd = new Date(
                    (subscription as any).current_period_end * 1000
                  ).toISOString();
                }

                await PaymentService.createPayment({
                  userId: user.id,
                  orderId: subscription.id,
                  status: "completed",
                  amount: amount / 100, // Convert from cents
                  processor: "stripe",
                  metadata,
                });

                logger.info("Subscription payment recorded", {
                  subscriptionId: subscription.id,
                  userId: user.id,
                  customerEmail: customer.email,
                  status: subscription.status,
                  eventType: event.type,
                });
              }
            }
          }
        } catch (error) {
          logger.error("Error processing subscription event", {
            subscriptionId: subscription.id,
            eventType: event.type,
            error,
          });
        }
        break;
      }

      case "invoice.payment_succeeded": {
        const invoice = event.data.object;
        logger.debug("Processing invoice payment succeeded", { invoiceId: invoice.id });

        if (invoice.customer) {
          try {
            const stripe = new Stripe(env.STRIPE_SECRET_KEY!, {
              apiVersion: (env.STRIPE_API_VERSION as Stripe.LatestApiVersion) ?? "2023-10-16",
            });

            // Get customer ID - handle both string and object cases
            const customerId =
              typeof invoice.customer === "string" ? invoice.customer : invoice.customer.id;
            const customer = await stripe.customers.retrieve(customerId);

            if (customer && !customer.deleted) {
              // Find or create user by email
              const { user } = await userService.findOrCreateUserByEmail(customer.email!, {
                name: customer.name ?? undefined,
              });

              await recordCustomer({
                customer,
                status: "paid",
                paidAt: invoice.created,
              });

              logger.info("Invoice payment succeeded", {
                invoiceId: invoice.id,
                userId: user.id,
                customerEmail: customer.email,
                amount: invoice.amount_paid,
              });
            }
          } catch (error) {
            logger.error("Error processing invoice payment succeeded", {
              invoiceId: invoice.id,
              error,
            });
          }
        }
        break;
      }

      default: {
        logger.info("Unhandled Stripe webhook event", {
          eventType: event.type,
          eventId: event.id,
        });
      }
    }

    logger.info("Stripe webhook processed successfully", {
      eventType: event.type,
      eventId: event.id,
      processingTime: Date.now() - startTime,
    });

    return new NextResponse("Webhook processed", { status: 200 });
  } catch (error) {
    logger.error("Stripe webhook processing error", {
      error,
      processingTime: Date.now() - startTime,
      ...(error instanceof Error && {
        errorName: error.name,
        errorMessage: error.message,
        errorStack: error.stack,
      }),
    });
    return new NextResponse("Webhook error", { status: 500 });
  }
}

// eslint-disable-next-line @typescript-eslint/require-await
export async function GET(request: Request) {
  const headers = Object.fromEntries(request.headers.entries());
  logger.info("GET request received on Stripe webhook endpoint:", {
    url: request.url,
    method: request.method,
    headers,
  });
  return new NextResponse("Method not allowed", { status: 405 });
}
