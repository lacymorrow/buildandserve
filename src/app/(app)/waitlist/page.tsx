import type { Metadata } from "next";
import { Suspense } from "react";
import { SuspenseFallback } from "@/components/primitives/suspense-fallback";
import { constructMetadata } from "@/config/metadata";
import { siteConfig } from "@/config/site-config";
import { WaitlistFAQ } from "./_components/waitlist-faq";
import { WaitlistHero } from "./_components/waitlist-hero";

export const metadata: Metadata = constructMetadata({
  title: "Join the Waitlist",
  description: `Join the ${siteConfig.name} waitlist and hear about new releases first.`,
});

export default function WaitlistPage() {
  return (
    <div className="min-h-screen">
      <WaitlistHero />
      <Suspense fallback={<SuspenseFallback />}>
        <WaitlistFAQ />
      </Suspense>
    </div>
  );
}
