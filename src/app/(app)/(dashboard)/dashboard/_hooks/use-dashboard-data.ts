import { redirect } from "next/navigation";
import { routes } from "@/config/routes";
import { auth } from "@/server/auth";
import { isAdmin } from "@/server/services/admin-service";
import { getRepo } from "@/server/services/github/github-service";
import { getGitHubConnectionStatus } from "@/server/services/github/github-token-service";
import { PaymentService } from "@/server/services/payment-service";
import { hasPurchasedShipkit } from "@/server/services/shipkit-entitlement";
import { checkVercelConnection } from "@/server/services/vercel/vercel-service";

/** When the delivery repo last took a push. Null when the GitHub service is off. */
async function getKitUpdatedAt(): Promise<Date | null> {
  const repo = await getRepo();
  return repo?.pushed_at ? new Date(repo.pushed_at) : null;
}

export async function getDashboardData() {
  const session = await auth();

  if (!session?.user?.id) {
    redirect(routes.auth.signIn); // Simplified redirect as per new redirect utility
  }

  const userId = session.user.id;

  // Run all async operations in parallel
  const [isUserAdmin, gitHubStatus, hasVercelConnection, isCustomer, isSubscribed, kitUpdatedAt] =
    await Promise.all([
      isAdmin({ email: session.user.email || "", userId }),
      getGitHubConnectionStatus(userId),
      checkVercelConnection(userId),
      hasPurchasedShipkit(userId),
      PaymentService.hasUserActiveSubscription({ userId }),
      getKitUpdatedAt(),
    ]);

  return {
    session,
    isUserAdmin,
    hasGitHubConnection: gitHubStatus.isConnected,
    githubUsername: gitHubStatus.username,
    hasVercelConnection,
    isCustomer,
    isSubscribed,
    kitUpdatedAt,
  };
}
