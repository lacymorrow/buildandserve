"use client";

import { Bar, BarChart, CartesianGrid, XAxis } from "recharts";

import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
  type ChartConfig,
  ChartContainer,
  ChartTooltip,
  ChartTooltipContent,
} from "@/components/ui/chart";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { bounceRateData, pageViewsData, statusDot, teamMembers } from "./mock-data";

const pageViewsConfig = {
  views: {
    label: "Page views",
    color: "var(--chart-1)",
  },
} satisfies ChartConfig;

const bounceRateConfig = {
  rate: {
    label: "Bounce rate %",
    color: "var(--chart-3)",
  },
} satisfies ChartConfig;

export function OverviewTabs() {
  return (
    <Tabs defaultValue="overview" className="gap-y-4">
      <TabsList>
        <TabsTrigger value="overview">Overview</TabsTrigger>
        <TabsTrigger value="analytics">Analytics</TabsTrigger>
      </TabsList>

      <TabsContent value="overview">
        <Card>
          <CardHeader>
            <CardTitle>Team</CardTitle>
            <CardDescription>Who is on the project and when they were last here.</CardDescription>
          </CardHeader>
          <CardContent>
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Role</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="text-right">Last active</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {teamMembers.map((member) => (
                  <TableRow key={member.id}>
                    <TableCell className="font-medium">{member.name}</TableCell>
                    <TableCell>{member.role}</TableCell>
                    <TableCell>
                      <span className="flex items-center gap-2 capitalize">
                        <span
                          aria-hidden
                          className={`size-1.5 rounded-full ${statusDot[member.status]}`}
                        />
                        {member.status}
                      </span>
                    </TableCell>
                    <TableCell className="text-right text-muted-foreground">
                      {member.lastActive}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </CardContent>
        </Card>
      </TabsContent>

      <TabsContent value="analytics">
        <div className="grid gap-4 md:grid-cols-2">
          <Card>
            <CardHeader>
              <CardTitle>Page views</CardTitle>
              <CardDescription>Last six months</CardDescription>
            </CardHeader>
            <CardContent>
              <ChartContainer config={pageViewsConfig} className="h-[250px] w-full">
                <BarChart data={pageViewsData}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="month" tickLine={false} axisLine={false} tickMargin={8} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <Bar dataKey="views" fill="var(--color-views)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ChartContainer>
            </CardContent>
          </Card>
          <Card>
            <CardHeader>
              <CardTitle>Bounce rate</CardTitle>
              <CardDescription>Last six months</CardDescription>
            </CardHeader>
            <CardContent>
              <ChartContainer config={bounceRateConfig} className="h-[250px] w-full">
                <BarChart data={bounceRateData}>
                  <CartesianGrid vertical={false} />
                  <XAxis dataKey="month" tickLine={false} axisLine={false} tickMargin={8} />
                  <ChartTooltip content={<ChartTooltipContent />} />
                  <Bar dataKey="rate" fill="var(--color-rate)" radius={[4, 4, 0, 0]} />
                </BarChart>
              </ChartContainer>
            </CardContent>
          </Card>
        </div>
      </TabsContent>
    </Tabs>
  );
}
