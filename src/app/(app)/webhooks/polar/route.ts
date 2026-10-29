import type { NextRequest } from "next/server";
import { env } from "@/env";
import { logger } from "@/lib/logger";

/**
 * Polar webhook handler
 *
 * @security This endpoint refuses every request, by design.
 *
 * Polar signs webhooks with Standard Webhooks (`webhook-id`,
 * `webhook-timestamp`, `webhook-signature`). None of that was verified here:
 * the handler parsed the body, pulled a product name out of it and called
 * `processPolarWebhook`, behind a comment reading "Polar webhook verification
 * implementation would go here". Nothing checked that the request came from
 * Polar.
 *
 * It cost nothing yet, because `processPolarWebhook` in `src/lib/polar.ts` is
 * a stub with every database write commented out. That is exactly why this
 * refuses now rather than later: the next person to uncomment those writes
 * would otherwise inherit an unauthenticated endpoint that mints payment rows,
 * and `getPolarPaymentStatus` answers `true` off a local `completed` Polar row
 * before it ever calls the provider (LAC-5209).
 *
 * To turn this on: add `POLAR_WEBHOOK_SECRET` to `src/env.ts` and port
 * `src/server/payments/polar-webhook-event.ts` from shipkit-www
 * (`lacymorrow/shipkit-www`, PR #159, commit 25f82ff6) instead of hand-rolling
 * the signature check. That file verifies the Standard Webhooks headers over
 * the *raw* body through `standardwebhooks`, which does the HMAC compare in
 * constant time and enforces the timestamp tolerance that makes a captured
 * delivery unreplayable, then parses the payload against the provider's own
 * schema.
 *
 * @security Do not verify with `validateEvent` from `@polar-sh/sdk` 0.43, and
 * do not assume one signing key. Polar derives the HMAC key from the endpoint
 * secret in one of two ways: on a legacy endpoint it is the UTF-8 bytes of the
 * secret string, and on an endpoint Polar reports as
 * `uses_standard_webhook_signature` the secret is `whsec_<base64>` and the key
 * is the base64-decoded remainder, per https://www.standardwebhooks.com.
 * `validateEvent` in 0.43 only ever tries the legacy key, so on a `whsec_`
 * endpoint every authentic delivery fails with `No matching signature found`.
 * That is not hypothetical: shipkit-www production answered 401 to consecutive
 * deliveries of a real paid order and wrote no payment row (LAC-6217).
 * Verification has to try both keys, which is what `@polar-sh/sdk` 1.0 does.
 * Sign test fixtures with the `whsec_` derivation as well, or the suite will
 * mirror the bug the way shipkit-www's did.
 *
 * `standardwebhooks` is in the tree only as the SDK's own dependency, so
 * declare it in `package.json` once this code imports it directly.
 * `src/app/(app)/webhooks/lemonsqueezy/route.ts` is still a fair model for the
 * write side (user lookup, payment row, test-mode guard) but not for the
 * signature check: Lemon Squeezy is a plain HMAC-SHA256 provider and Polar is
 * not. The product-name extraction this file used to do belongs in the handler
 * you add, and turning the route on is a money-path change that needs its own
 * issue and a security review.
 */
// eslint-disable-next-line @typescript-eslint/require-await -- Next.js Route Handler signature requires async
export async function POST(request: NextRequest) {
  if (!env.NEXT_PUBLIC_FEATURE_POLAR_ENABLED) {
    logger.debug("Polar feature is disabled. Webhook ignored.");
    return new Response("Polar feature disabled", { status: 200 });
  }

  // Fail closed: an unverified payment webhook is not a payment webhook.
  logger.error("Polar webhook refused: signature verification is not implemented", {
    hasSignatureHeader: request.headers.has("webhook-signature"),
  });

  return new Response("Webhook signature verification not configured", { status: 501 });
}

/**
 * GET handler for webhook endpoint verification
 */
// eslint-disable-next-line @typescript-eslint/require-await -- Next.js Route Handler signature requires async
export async function GET() {
  if (!env.NEXT_PUBLIC_FEATURE_POLAR_ENABLED) {
    return new Response("Polar feature disabled", { status: 404 });
  }

  return new Response("Polar webhook endpoint", { status: 200 });
}
