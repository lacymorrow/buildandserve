import { logger } from "@/lib/logger";

/**
 * Why the server believes a repository collaborator grant is allowed.
 *
 * `grantGitHubAccess` requires one of these. The point is that there is no way
 * to ask for a grant without naming a reason, and the only reason that skips
 * the entitlement lookup is spelled `admin-invite`, so a call site cannot
 * quietly inherit the permissive behaviour by forgetting a check.
 *
 * Three separate holes came from the old shape, where the function took a bare
 * username and trusted whoever called it:
 *
 * - LAC-5034: a `"use server"` export took the username as an argument.
 * - LAC-5036: the connect dialog granted on any username an authenticated user
 *   typed, with no proof they controlled that account and no purchase.
 * - LAC-5049: the OAuth sign-in callback granted to any GitHub account that
 *   signed in, free accounts included.
 *
 * - `entitled-user`  the named user gets access if they bought the product.
 *                    Verified here, against `PaymentService`.
 * - `admin-invite`   an admin is comping access from `/admin/github`. That
 *                    action authorizes its own caller with `isAdmin()`; this
 *                    value is the record of that decision reaching the service.
 */
export type GrantAuthority = { kind: "entitled-user"; userId: string } | { kind: "admin-invite" };

/** Why a grant was refused. Logged, and useful when a buyer reports no access. */
export type GrantDenialReason = "not-entitled" | "entitlement-check-failed";

export type GrantDecision = { allowed: true } | { allowed: false; reason: GrantDenialReason };

/**
 * Resolves an authority into a yes or no.
 *
 * Fails closed on both counts: no purchase is a no, and an entitlement lookup
 * that throws is also a no. A lookup that could not complete is not evidence of
 * a purchase, and what sits behind this call is read access to the paid
 * product's source wherever `GITHUB_ACCESS_TOKEN` is configured.
 *
 * `PaymentService` is imported lazily so that the GitHub service does not pull
 * the payment providers into its module graph; nothing here needs them unless a
 * grant is actually attempted.
 */
export const authorizeRepoGrant = async (authority: GrantAuthority): Promise<GrantDecision> => {
  if (authority.kind === "admin-invite") {
    return { allowed: true };
  }

  try {
    const { PaymentService } = await import("@/server/services/payment-service");
    const hasPaid = await PaymentService.getUserPaymentStatus(authority.userId);

    if (!hasPaid) {
      return { allowed: false, reason: "not-entitled" };
    }

    return { allowed: true };
  } catch (error) {
    logger.error("Refused a GitHub repository grant: entitlement check failed", {
      userId: authority.userId,
      error: error instanceof Error ? error.message : "Unknown error",
    });
    return { allowed: false, reason: "entitlement-check-failed" };
  }
};
