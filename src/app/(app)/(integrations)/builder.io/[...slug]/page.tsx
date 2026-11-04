/**
 * Builder.io demo route: /builder.io/<any-path>.
 *
 * The unified CMS catch-all at src/app/(app)/[...slug] is the production
 * surface; this route exists so the integration can be exercised on its own,
 * without Payload in the way. Both reach the SDK through
 * src/lib/builder-io/builder-sdk.ts, so Builder.io stays behind one seam
 * (LAC-3824).
 */
import type { Metadata } from "next";
import { notFound } from "next/navigation";
import { Suspense } from "react";
import { constructMetadata } from "@/config/metadata";
import { env } from "@/env";
import { RenderBuilderContent } from "@/lib/builder-io/builder-io";
import { getBuilderPage } from "@/lib/builder-io/builder-sdk";
import "@/lib/builder-io/builder-io.css";

export const metadata: Metadata = constructMetadata({
  title: "Builder.io Page",
  description: "Dynamic content powered by Builder.io visual editor.",
});

// Revalidate this page every 60 seconds
export const revalidate = 60;

interface PageProps {
  params: Promise<{
    slug: string[];
  }>;
}

function Loading() {
  return <h2>🌀 Loading...</h2>;
}

export default async function Page(props: PageProps) {
  if (!env.NEXT_PUBLIC_FEATURE_BUILDER_ENABLED || !env.NEXT_PUBLIC_BUILDER_API_KEY) {
    return notFound();
  }

  const slug = (await props?.params)?.slug?.join("/") ?? "";
  // `content` is optional on BuilderComponent, so null has to become undefined
  // rather than being passed through.
  const content = (await getBuilderPage(env.NEXT_PUBLIC_BUILDER_API_KEY, `/${slug}`)) ?? undefined;

  return (
    <div className="mx-auto w-full py-header">
      {/* Render the Builder page */}
      <Suspense fallback={<Loading />}>
        <RenderBuilderContent content={content} model="page" />
      </Suspense>
    </div>
  );
}
