import type { Metadata } from "next";
import type { Manifest } from "next/dist/lib/metadata/types/manifest-types";

// import { routes } from "@/config/routes"; // Import if needed for startUrl

/**
 * Site Configuration
 *
 * Central configuration for site-wide settings, branding, and metadata.
 * Used throughout the application for consistent branding and functionality.
 */

interface ManifestConfig {
  startUrl: string;
  display: Manifest["display"];
  displayOverride?: Manifest["display_override"];
  orientation: Manifest["orientation"];
  categories: Manifest["categories"];
  dir: Manifest["dir"];
  lang: Manifest["lang"];
  preferRelatedApplications: Manifest["prefer_related_applications"];
  scope: Manifest["scope"];
  launchHandler?: Manifest["launch_handler"];
  icons: {
    favicon: string;
    appIcon192: string;
    appIcon512: string;
  };
  relatedApplications?: Manifest["related_applications"];
}

/**
 * A GitHub repository the app needs to name or reach.
 *
 * Two of these exist and they are not interchangeable. See `repo` and
 * `deliveryRepo` on `SiteConfig`.
 */
interface RepoConfig {
  owner: string;
  name: string;
  url: string;
  format: {
    clone: () => string;
    ssh: () => string;
  };
}

interface PayloadConfig {
  adminTitleSuffix: string;
  adminIconPath: string;
  adminLogoPath: string;
  dbSchemaName: string;
  emailFromName: string;
}

interface SiteConfig {
  // Core site information
  name: string;
  title: string;
  url: string;
  ogImage: string;
  description: string;
  tagline: string;
  // UI behavior settings
  behavior: {
    pageTransitions: boolean;
  };

  // Branding information
  branding: {
    projectName: string;
    projectSlug: string;
    productNames: {
      // TODO: Remove these once we have a proper product name
      bones: string;
      brains: string;
      main: string;
    };
    domain: string;
    protocol: string;
    githubOrg: string;
    githubRepo: string;
    vercelProjectName: string;
    databaseName: string;
  };

  // External links
  links: {
    twitter: string;
    twitter_follow: string;
    x: string;
    x_follow: string;
    github: string;
  };

  // Social profiles (single source of truth for top networks)
  /**
   * Centralized social links for the project/org. Empty strings mean "disabled".
   * Use helper utilities to get an enabled list for rendering.
   */
  social: {
    github?: string;
    twitter?: string;
    x?: string;
    linkedin?: string;
    instagram?: string;
    facebook?: string;
    youtube?: string;
    tiktok?: string;
    discord?: string;
    dribbble?: string;
    threads?: string;
  };

  /**
   * The PUBLIC repository. Every marketing, SEO and open-source surface reads
   * this one: JSON-LD `codeRepository`, `humans.txt`, `/.well-known/repository`,
   * metadata links, the docs header, the stars button.
   *
   * It is deliberately the free starter, not the paid product (LAC-3164). Do not
   * point it at a private repo: a private URL in SEO output is a dead link, and
   * claiming the paid repo is public is the false claim that change removed.
   */
  repo: RepoConfig;

  /**
   * The PRIVATE repository buyers are granted access to. Every paid-delivery
   * reader uses this one: the collaborator grant and revoke paths, the access
   * and invitation checks, the archive download, the clone instructions on the
   * dashboard, and the admin delivery surfaces.
   *
   * Never equal to `repo`. A test asserts that, because collapsing the two back
   * into one field is what broke buyer delivery (LAC-5299).
   */
  deliveryRepo: RepoConfig;

  // Email addresses and formatting
  email: {
    support: string;
    team: string;
    noreply: string;
    domain: string;
    legal: string;
    privacy: string;
    format: (type: Exclude<keyof SiteConfig["email"], "format">) => string;
  };

  // Creator information
  creator: {
    name: string;
    email: string;
    url: string;
    twitter: string;
    twitter_handle: string;
    domain: string;
    fullName: string;
    role: string;
    avatar: string;
    location: string;
    bio: string;
  };

  // E-commerce store configuration
  store: {
    id: string;
    products: Record<string, string>;
  };

  // SEO and metadata
  metadata: {
    keywords: string[];
    themeColor: {
      light: string;
      dark: string;
    };
    locale: string;
    generator: string;
    referrer: Metadata["referrer"];
    category: string;
    classification: string;
    openGraph: {
      imageWidth: number;
      imageHeight: number;
    };
    twitter: {
      card: "summary" | "summary_large_image" | "app" | "player";
    };
    robots: Metadata["robots"];
    formatDetection: Metadata["formatDetection"];
    alternates: Metadata["alternates"];
    appleWebApp: Metadata["appleWebApp"];
    appLinks: Metadata["appLinks"];
    assetsPath: string;
    bookmarksPath: string;
    blogPath?: string;
  };

  // Application settings
  app: {
    apiKeyPrefix: string;
  };

  // PWA Manifest settings
  manifest: ManifestConfig;

  // Payload CMS settings
  payload: PayloadConfig;
}

// Use 'let' to allow modification after definition
export const siteConfig: SiteConfig = {
  behavior: {
    pageTransitions: true,
  },

  name: "Build And Serve",
  title: "Build And Serve",
  tagline: "Websites and AI systems for companies.",
  url: "https://buildandserve.com",
  ogImage: "https://buildandserve.com/og",
  description:
    "Build And Serve designs and builds websites and AI systems for companies, from local businesses to global enterprises. We ship our own AI products, so we build yours from real experience.",

  branding: {
    projectName: "Build And Serve",
    projectSlug: "buildandserve",
    productNames: {
      bones: "Build And Serve",
      brains: "Build And Serve",
      main: "Build And Serve",
    },
    domain: "buildandserve.com",
    protocol: "web+buildandserve",
    githubOrg: "buildandserve",
    githubRepo: "buildandserve",
    vercelProjectName: "buildandserve-app",
    databaseName: "buildandserve",
  },

  links: {
    twitter: "https://twitter.com/buildandserve",
    twitter_follow: "https://twitter.com/intent/follow?screen_name=buildandserve",
    x: "https://x.com/buildandserve",
    x_follow: "https://x.com/intent/follow?screen_name=buildandserve",
    github: "https://github.com/buildandserve/buildandserve",
  },

  // Configure social profiles here. Leave any you don't use as empty strings.
  social: {
    github: "",
    x: "",
    linkedin: "",
    instagram: "",
    facebook: "",
    youtube: "",
    tiktok: "",
    discord: "",
    dribbble: "",
    threads: "",
  },

  repo: {
    owner: "buildandserve",
    name: "buildandserve",
    url: "https://github.com/buildandserve/buildandserve",
    format: {
      // Placeholder format functions - assigned below
      clone: () => "",
      ssh: () => "",
    },
  },

  deliveryRepo: {
    owner: "lacymorrow",
    name: "shipkit",
    url: "https://github.com/lacymorrow/shipkit",
    format: {
      // Placeholder format functions - assigned below
      clone: () => "",
      ssh: () => "",
    },
  },

  email: {
    support: "support@buildandserve.com",
    team: "team@buildandserve.com",
    noreply: "noreply@buildandserve.com",
    domain: "buildandserve.com",
    legal: "legal@buildandserve.com",
    privacy: "privacy@buildandserve.com",
    // Placeholder format function - assigned below
    format: (_type) => "",
  },

  creator: {
    name: "Build And Serve",
    email: "hello@buildandserve.com",
    url: "https://buildandserve.com",
    twitter: "@buildandserve",
    twitter_handle: "buildandserve",
    domain: "buildandserve.com",
    fullName: "Build And Serve",
    role: "Web and AI Development Agency",
    avatar: "/logo.png",
    location: "Charlotte, NC",
    bio: "We build websites and AI systems for companies, from local businesses to global enterprises.",
  },

  store: {
    id: "buildandserve",
    products: {
      // Placeholder product variant id (the Lemon Squeezy integration was removed upstream).
      default: "your-product-variant-id",
    },
  },

  metadata: {
    keywords: [
      "Web Development",
      "AI Development",
      "AI Integration",
      "AI Agents",
      "Web Agency",
      "Enterprise AI",
      "Next.js",
      "React",
    ],
    themeColor: {
      light: "white",
      dark: "black",
    },
    locale: "en-US",
    generator: "Next.js",
    referrer: "origin-when-cross-origin",
    category: "technology", // Use technology as category
    classification: "Business Software",
    openGraph: {
      imageWidth: 1200,
      imageHeight: 630,
    },
    twitter: {
      card: "summary_large_image",
    },
    robots: {
      index: true,
      follow: true,
      googleBot: {
        index: true,
        follow: true,
        "max-video-preview": -1,
        "max-image-preview": "large",
        "max-snippet": -1,
      },
    },
    formatDetection: {
      email: false,
      address: false,
      telephone: false,
    },
    alternates: {},
    appleWebApp: {
      capable: true,
      statusBarStyle: "default",
      startupImage: [
        {
          url: "/apple-touch-icon.png",
          media: "(device-width: 768px) and (device-height: 1024px)",
        },
      ],
    },
    appLinks: {},
    assetsPath: "/assets",
    bookmarksPath: "/",
    // blogPath is now conditionally added below
  },

  manifest: {
    startUrl: "/", // Use literal for now, update below if needed
    display: "standalone",
    displayOverride: ["window-controls-overlay"],
    orientation: "portrait-primary",
    categories: ["development", "productivity", "utilities"],
    dir: "ltr",
    lang: "en-US",
    preferRelatedApplications: false,
    scope: "/",
    launchHandler: { client_mode: ["navigate-existing", "auto"] },
    icons: {
      favicon: "/favicon.ico",
      appIcon192: "/app/web-app-manifest-192x192.png",
      appIcon512: "/app/web-app-manifest-512x512.png",
    },
    relatedApplications: [],
  },

  payload: {
    adminTitleSuffix: " CMS", // Updated below
    adminIconPath: "./lib/payload/components/payload-icon",
    adminLogoPath: "./lib/payload/components/payload-logo",
    dbSchemaName: "payload",
    emailFromName: "Payload CMS",
  },

  app: {
    apiKeyPrefix: "sk",
  },
};

// Assign dynamic values AFTER the main object is defined
siteConfig.repo.format = {
  clone: () => `https://github.com/${siteConfig.repo.owner}/${siteConfig.repo.name}.git`,
  ssh: () => `git@github.com:${siteConfig.repo.owner}/${siteConfig.repo.name}.git`,
};

siteConfig.deliveryRepo.format = {
  clone: () =>
    `https://github.com/${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}.git`,
  ssh: () => `git@github.com:${siteConfig.deliveryRepo.owner}/${siteConfig.deliveryRepo.name}.git`,
};

siteConfig.email.format = (type: Exclude<keyof SiteConfig["email"], "format">) =>
  siteConfig.email[type];

siteConfig.payload.adminTitleSuffix = ` - ${siteConfig.title} CMS`;

// siteConfig.manifest.startUrl = routes.home; // Uncomment and import routes if needed

// No site-wide canonical: a global canonical makes every inheriting page claim
// the homepage as its canonical (Search Console "duplicate" errors, LAC-3466).
// Pages declare their own canonical via constructMetadata({ path }).

// Check appleWebApp is an object before assigning title
if (siteConfig.metadata.appleWebApp && typeof siteConfig.metadata.appleWebApp === "object") {
  siteConfig.metadata.appleWebApp.title = siteConfig.title;
}

// Ensure appLinks and appLinks.web are objects before assigning url
siteConfig.metadata.appLinks ??= {};
siteConfig.metadata.appLinks.web ??= { url: "", should_fallback: false }; // Initialize web if needed
// Check type again after potential initialization
if (
  siteConfig.metadata.appLinks?.web &&
  typeof siteConfig.metadata.appLinks.web === "object" &&
  !Array.isArray(siteConfig.metadata.appLinks.web) // Ensure it's not an array
) {
  siteConfig.metadata.appLinks.web.url = siteConfig.url;
}

// Update paths to be absolute URLs based on siteConfig.url
siteConfig.metadata.assetsPath = `${siteConfig.url}/assets`;
siteConfig.metadata.bookmarksPath = `${siteConfig.url}/`;

siteConfig.metadata.blogPath = `${siteConfig.url}/blog`;

// Freeze the object to prevent accidental modifications later (optional)
// Object.freeze(siteConfig);
