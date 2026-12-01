import type { Metadata, Viewport } from "next";
import type { OpenGraph } from "next/dist/lib/metadata/types/opengraph-types";
import type { Twitter } from "next/dist/lib/metadata/types/twitter-types";
import { siteConfig } from "./site-config";

// Helper function to safely extract the default title string
const getDefaultTitleString = (title: Metadata["title"]): string | undefined => {
  if (typeof title === "string") {
    return title;
  }
  // Pages that opt out of the `%s | Shipkit` template pass { absolute: "..." }.
  // Without this branch their og:title and twitter:title silently fall back to
  // the site default instead of the page title (LAC-3513).
  if (title && typeof title === "object" && "absolute" in title) {
    return title.absolute ?? undefined;
  }
  if (title && typeof title === "object" && "default" in title) {
    return title.default ?? undefined; // Return undefined if title.default is null
  }
  return undefined;
};

const defaultOpenGraph: OpenGraph = {
  type: "website",
  locale: siteConfig.metadata.locale,
  url: "./",
  title: siteConfig.title,
  description: siteConfig.description,
  siteName: siteConfig.title,
  images: [
    {
      url: siteConfig.ogImage,
      width: siteConfig.metadata.openGraph.imageWidth,
      height: siteConfig.metadata.openGraph.imageHeight,
      alt: siteConfig.title,
    },
  ],
};

const defaultTwitter: Twitter = {
  card: siteConfig.metadata.twitter.card,
  title: siteConfig.title,
  description: siteConfig.description,
  images: [
    {
      url: siteConfig.ogImage,
      width: siteConfig.metadata.openGraph.imageWidth,
      height: siteConfig.metadata.openGraph.imageHeight,
      alt: siteConfig.title,
    },
  ],
  creator: siteConfig.creator.twitter,
};

export const defaultMetadata: Metadata = {
  metadataBase: new URL(siteConfig.url),
  title: {
    default: `${siteConfig.title} — ${siteConfig.tagline}`,
    // Appends the site name, not the tagline: the tagline is a sentence, and
    // suffixing it pushed every page title past the ~60-char SERP cut (LAC-3513).
    template: `%s | ${siteConfig.title}`,
  },
  description: siteConfig.description,
  applicationName: siteConfig.title,
  authors: [
    {
      name: siteConfig.creator.name,
      url: siteConfig.creator.url,
    },
  ],
  creator: siteConfig.creator.name,
  publisher: siteConfig.title,
  formatDetection: siteConfig.metadata.formatDetection,
  generator: siteConfig.metadata.generator,
  keywords: siteConfig.metadata.keywords,
  referrer: siteConfig.metadata.referrer,
  robots: {
    index: true,
    follow: true,
    googleBot: {
      index: true,
      follow: true,
      "max-snippet": -1,
      "max-image-preview": "large",
      "max-video-preview": -1,
    },
  },
  alternates: siteConfig.metadata.alternates,
  openGraph: defaultOpenGraph,
  twitter: defaultTwitter,
  appleWebApp: siteConfig.metadata.appleWebApp,
  appLinks: siteConfig.metadata.appLinks,
  archives: siteConfig.metadata.blogPath ? [siteConfig.metadata.blogPath] : [],
  assets: [siteConfig.metadata.assetsPath],
  bookmarks: [siteConfig.metadata.bookmarksPath],
  category: siteConfig.metadata.category,
  classification: siteConfig.metadata.classification,
  // Repository discovery meta tags
  other: {
    repository: siteConfig.repo.url,
    source: siteConfig.repo.url,
    "ai:description": siteConfig.description,
  },
};

export const metadata: Metadata = defaultMetadata;

export const viewport: Viewport = {
  width: "device-width",
  initialScale: 1,
  maximumScale: 5,
  themeColor: [
    {
      media: "(prefers-color-scheme: light)",
      color: siteConfig.metadata.themeColor.light,
    },
    {
      media: "(prefers-color-scheme: dark)",
      color: siteConfig.metadata.themeColor.dark,
    },
  ],
};

export interface HeadLinkHint {
  rel: string;
  href: string;
  crossOrigin?: "anonymous" | "use-credentials";
}

// Shared head link hints used by both App and Pages routers
export const headLinkHints: readonly HeadLinkHint[] = [
  { rel: "preconnect", href: "https://fonts.googleapis.com" },
  { rel: "preconnect", href: "https://fonts.gstatic.com", crossOrigin: "anonymous" },
  { rel: "dns-prefetch", href: "https://vercel.com" },
  { rel: "dns-prefetch", href: "https://api.github.com" },
  { rel: "dns-prefetch", href: "https://cdn.jsdelivr.net" },
  // Repository discovery (vcs-git convention)
  { rel: "vcs-git", href: siteConfig.repo.url },
] as const;

type ConstructMetadataProps = Metadata & {
  images?: { url: string; width: number; height: number; alt: string }[];
  noIndex?: boolean;
  /** Route path (e.g. "/pricing") used to derive the page's canonical URL via metadataBase. */
  path?: string;
};

export const constructMetadata = ({
  images = [],
  noIndex = false,
  path,
  ...metadata
}: ConstructMetadataProps = {}): Metadata => {
  // Use helper function to get title strings
  const metaTitleString = getDefaultTitleString(metadata.title);
  const defaultMetaTitleString = getDefaultTitleString(defaultMetadata.title);

  return {
    ...defaultMetadata,
    ...metadata,
    // Each page declares its own canonical (via `path`, resolved against metadataBase).
    // Never inherit the root canonical — that makes every page claim the homepage
    // as its canonical, which Search Console reports as duplicate-page errors.
    alternates: metadata.alternates ?? (path ? { canonical: path } : undefined),
    openGraph: {
      ...defaultOpenGraph,
      ...(metadata.openGraph ?? {}),
      // Assign the extracted title string or fallback
      title: metaTitleString ?? defaultMetaTitleString,
      // Ensure description is not null
      description: metadata.description ?? defaultMetadata.description ?? undefined,
      images: images.length > 0 ? images : (metadata.openGraph?.images ?? defaultOpenGraph.images),
    },
    twitter: {
      ...defaultTwitter,
      // Assign the extracted title string or fallback
      title: metaTitleString ?? defaultMetaTitleString,
      // Ensure description is not null
      description: metadata.description ?? defaultMetadata.description ?? undefined,
      images: images.length > 0 ? images : defaultTwitter.images,
    },
    robots: noIndex ? { index: false, follow: true } : defaultMetadata.robots,
  };
};

// Route-specific metadata for better CTR.
// Titles must NOT include the site name — the layout title template appends
// `| ${siteConfig.title}` and a manual suffix renders it twice (LAC-3513).
export const routeMetadata = {
  home: {
    // Absolute: the home title already names the site, so the template would
    // repeat it.
    title: { absolute: `${siteConfig.title} — ${siteConfig.tagline}` },
    description: `Build production-ready apps fast with ${siteConfig.title}: Next.js, TypeScript, auth, payments, and a CMS wired up and ready to deploy.`,
  },
  features: {
    title: "Features - Modern App Development Made Simple",
    description: `Discover how ${siteConfig.title} accelerates app development with Builder.io, Payload CMS, Auth.js, and more. Get enterprise-grade features without the complexity.`,
  },
  pricing: {
    title: "Simple, Transparent Pricing",
    description:
      "Choose the perfect plan for your app. Start free, scale as you grow. All plans include core features, world-class support, and automatic updates.",
  },
  docs: {
    title: "Documentation - Build Better Apps Faster",
    description: `Comprehensive guides, API references, and examples to help you build production-ready apps with ${siteConfig.title}. From quick starts to advanced topics.`,
  },
  faq: {
    title: "FAQ - Frequently Asked Questions",
    description: `Answers to the common questions about ${siteConfig.title}: what is included, how pricing and licensing work, how to set it up, and what support you get.`,
  },
};
