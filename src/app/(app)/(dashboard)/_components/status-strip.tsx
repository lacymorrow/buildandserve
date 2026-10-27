import { formatDistanceToNowStrict } from "date-fns";
import { Link } from "@/components/primitives/link";
import { Card } from "@/components/ui/card";
import { routes } from "@/config/routes";
import { siteConfig } from "@/config/site-config";

interface StatusStripProps {
  isCustomer: boolean;
  hasGitHubConnection: boolean;
  githubUsername: string | null;
  hasVercelConnection: boolean;
  kitUpdatedAt: Date | null;
}

interface Cell {
  label: string;
  value: string;
  /** Either a plain note or a link to the next step. */
  note: string;
  href?: string;
}

/**
 * Four things that are true for this person today. Same strip as the old
 * stats, but nothing in it is sample data.
 */
export function StatusStrip({
  isCustomer,
  hasGitHubConnection,
  githubUsername,
  hasVercelConnection,
  kitUpdatedAt,
}: StatusStripProps) {
  const cells: Cell[] = [
    {
      label: siteConfig.title,
      // Without the GitHub service there is no push date, so say nothing we can't back.
      value: kitUpdatedAt
        ? `Updated ${formatDistanceToNowStrict(kitUpdatedAt, { addSuffix: true })}`
        : "main",
      note: `${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}`,
      href: siteConfig.deliveryRepo.url,
    },
    {
      label: "Access",
      value: isCustomer ? "Customer" : "Not purchased",
      note: isCustomer ? "Download and clone unlocked" : "Buy once, keep forever",
      href: isCustomer ? routes.download : undefined,
    },
    {
      label: "GitHub",
      value: hasGitHubConnection && githubUsername ? `@${githubUsername}` : "Not connected",
      note: hasGitHubConnection ? "Repo access granted" : "Connect to get repo access",
      href: hasGitHubConnection ? undefined : routes.githubConnect,
    },
    {
      label: "Vercel",
      value: hasVercelConnection ? "Connected" : "Not connected",
      note: hasVercelConnection ? "One-click deploy ready" : "Connect to deploy from here",
      href: hasVercelConnection ? undefined : routes.vercelDeploy,
    },
  ];

  return (
    <Card className="grid grid-cols-2 gap-0 py-0 lg:grid-cols-4">
      {cells.map((cell) => (
        <div
          key={cell.label}
          className="flex flex-col gap-1.5 px-4 py-3.5 nth-[n+2]:shadow-[-0.5px_0_0_var(--hairline)] max-lg:nth-3:shadow-hairline-t max-lg:nth-4:shadow-[-0.5px_0_0_var(--hairline),0_-0.5px_0_var(--hairline)]"
        >
          <span className="text-xs text-muted-foreground">{cell.label}</span>
          <span className="truncate text-[22px] leading-7 font-medium tracking-[-0.02em]">
            {cell.value}
          </span>
          {cell.href ? (
            <Link
              href={cell.href}
              className="text-[11px] leading-4 text-muted-foreground underline-offset-4 hover:underline"
            >
              {cell.note}
            </Link>
          ) : (
            <span className="text-[11px] leading-4 text-muted-foreground">{cell.note}</span>
          )}
        </div>
      ))}
    </Card>
  );
}
