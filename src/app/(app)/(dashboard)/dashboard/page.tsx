import type { Metadata } from "next";

import { DownloadSection } from "@/app/(app)/(dashboard)/_components/download-section";
import { OverviewTabs } from "@/app/(app)/(dashboard)/_components/overview-tabs";
import { RecentSales } from "@/app/(app)/(dashboard)/_components/recent-sales";
import { RevenueChart } from "@/app/(app)/(dashboard)/_components/revenue-chart";
import { StatusStrip } from "@/app/(app)/(dashboard)/_components/status-strip";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { constructMetadata } from "@/config/metadata";
import { getDashboardData } from "./_hooks/use-dashboard-data";

export const metadata: Metadata = constructMetadata({
  title: "Dashboard",
  description: "Your project overview at a glance.",
});

export default async function DashboardPage() {
  const {
    session,
    isUserAdmin,
    hasGitHubConnection,
    githubUsername,
    hasVercelConnection,
    isCustomer,
    kitUpdatedAt,
  } = await getDashboardData();

  return (
    <div className="flex-1 space-y-5 p-4 pt-5 md:p-6">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h1 className="text-lg leading-6 font-semibold tracking-[-0.02em]">Dashboard</h1>
        <DownloadSection
          isAuthenticated={!!session.user?.id}
          isCustomer={isCustomer || isUserAdmin}
          hasGitHubConnection={hasGitHubConnection}
          githubUsername={githubUsername}
          hasVercelConnection={hasVercelConnection}
        />
      </div>

      <StatusStrip
        isCustomer={isCustomer || isUserAdmin}
        hasGitHubConnection={hasGitHubConnection}
        githubUsername={githubUsername}
        hasVercelConnection={hasVercelConnection}
        kitUpdatedAt={kitUpdatedAt}
      />

      {/* Everything below is sample data: it shows what the dashboard looks like once there is something to show. */}
      <div className="flex items-baseline gap-2 pt-2">
        <h2 className="text-sm font-medium">Sample</h2>
        <p className="text-xs text-muted-foreground">
          What this page looks like once you ship. The data below is sample.
        </p>
      </div>

      <div className="grid gap-4 md:grid-cols-2 lg:grid-cols-7">
        {/* RevenueChart carries its own card. */}
        <div className="col-span-4">
          <RevenueChart />
        </div>
        <Card className="col-span-3 gap-0 py-0">
          <CardHeader className="p-6 pb-4">
            <CardTitle className="text-sm">Recent sales</CardTitle>
            <CardDescription className="text-xs">Last five</CardDescription>
          </CardHeader>
          <CardContent className="p-6 pt-0">
            <RecentSales />
          </CardContent>
        </Card>
      </div>

      <OverviewTabs />
    </div>
  );
}
