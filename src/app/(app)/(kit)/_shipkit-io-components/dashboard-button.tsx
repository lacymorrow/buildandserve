import { Link } from "@/components/primitives/link";
import { buttonVariants } from "@/components/ui/button";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";
import { cn } from "@/lib/utils";
import { auth } from "@/server/auth";
import { hasPurchasedShipkit } from "@/server/services/shipkit-entitlement";

export const DashboardButton = async () => {
  const session = await auth();

  if (!session?.user) {
    return (
      <Link
        href={routes.auth.signIn}
        className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
      >
        Sign In
      </Link>
    );
  }

  if (!(await hasPurchasedShipkit(session.user.id ?? ""))) {
    return (
      <Link href={routes.launch} className={cn(buttonVariants({ variant: "outline", size: "sm" }))}>
        Get {siteConfig.title}
      </Link>
    );
  }

  return (
    <Link
      href={routes.app.dashboard}
      className={cn(buttonVariants({ variant: "outline", size: "sm" }))}
    >
      Dashboard
    </Link>
  );
};
