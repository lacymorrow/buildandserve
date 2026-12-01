import { redirect } from "next/navigation";
import { routes } from "@/config/routes";
import { createRedirectUrl } from "@/lib/utils/redirect";
import { auth } from "@/server/auth";
import { isAdmin } from "@/server/services/admin-service";
import { getGitHubConnectionStatus } from "@/server/services/github/github-token-service";
import { PaymentService } from "@/server/services/payment-service";
import { hasPurchasedShipkit } from "@/server/services/shipkit-entitlement";
import { checkVercelConnection } from "@/server/services/vercel/vercel-service";

export async function useDashboardData() {
  const session = await auth({ protect: true });

  if (!session?.user?.id) {
    redirect(createRedirectUrl(routes.auth.signIn, { nextUrl: routes.app.dashboard }));
  }

  const userId = session.user.id;

  const [isUserAdmin, gitHubStatus, hasVercelConnection, isCustomer, isSubscribed] =
    await Promise.all([
      isAdmin({ email: session.user.email || "", userId }),
      getGitHubConnectionStatus(userId),
      checkVercelConnection(userId),
      hasPurchasedShipkit(userId),
      PaymentService.hasUserActiveSubscription({ userId }),
    ]);

  return {
    session,
    isUserAdmin,
    hasGitHubConnection: gitHubStatus.isConnected,
    hasVercelConnection,
    isCustomer,
    isSubscribed,
  };
}
