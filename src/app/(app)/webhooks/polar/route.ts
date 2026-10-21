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
 * To turn this on: add `POLAR_WEBHOOK_SECRET` to `src/env.ts`, verify the
 * Standard Webhooks signature over the *raw* body with
 * `crypto.timingSafeEqual`, reject stale timestamps, and only then write.
 * `src/app/(app)/webhooks/lemonsqueezy/route.ts` is the shape to copy, and the
 * product-name extraction this file used to do belongs in the handler you add.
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
