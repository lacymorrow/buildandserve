import path from "node:path";
import createBundleAnalyzer from "@next/bundle-analyzer";
import { createMDX } from "fumadocs-mdx/next";
import type { NextConfig } from "next";
import { buildInfo } from "@/config/build-info";
import { holocronUrl, isHolocronProvider } from "@/config/docs-provider";
import {
  buildTimeFeatureFlags,
  buildTimeFeatures,
  buildTimePublicEnv,
} from "@/config/features-config";
import { FILE_UPLOAD_MAX_SIZE } from "@/config/file";
import { reactGrabConfig } from "@/config/react-grab-config";
import { redirects } from "@/config/redirects";
import { getDerivedSecrets } from "@/config/secrets";
import { withPlugins } from "@/config/with-plugins";
import { POSTHOG_RELAY_SLUG } from "@/lib/posthog/posthog-config";

// Start React Grab agent server in development when enabled
if (process.env.NODE_ENV === "development" && reactGrabConfig.enabled && reactGrabConfig.provider) {
  const providerId = reactGrabConfig.provider.id;
  const pkg = `@react-grab/${providerId}`;
  import(/* webpackIgnore: true */ `${pkg}/server`).then(
    (mod) => {
      if (typeof mod.startServer === "function") {
        mod.startServer();
      }
    },
    (err) => {
      console.warn(`[react-grab] Could not start ${providerId} server:`, err.message);
    }
  );
}

/*
 * Bundle analyzer.
 *
 * `@next/bundle-analyzer` is a webpack plugin and silently no-ops under
 * Turbopack, so the `analyze*` scripts pass `--webpack`. For a report against
 * the real (Turbopack) production build, use `analyze:turbo`
 * (`next build --experimental-analyze`), which does not go through this plugin.
 */
const withBundleAnalyzer = createBundleAnalyzer({
  enabled: process.env.ANALYZE === "true" || Boolean(process.env.BUNDLE_ANALYZE),
  openAnalyzer: false,
});

/*
 * Host for S3 user uploads, derived from the bucket that is actually
 * configured. Replaces a `shipkit.s3.**.amazonaws.com` wildcard that allowed
 * every bucket in every region through the image optimizer.
 */
const uploadBucketHostname =
  process.env.DISABLE_S3 !== "true" && process.env.AWS_BUCKET_NAME && process.env.AWS_REGION
    ? `${process.env.AWS_BUCKET_NAME}.s3.${process.env.AWS_REGION}.amazonaws.com`
    : undefined;

/** @type {import('next').NextConfig} */
const nextConfig: NextConfig = {
  env: {
    // Add client-side feature flags
    ...buildTimeFeatureFlags,

    // Site-specific: Build And Serve is dark-only (theme forced to dark, no toggle).
    NEXT_PUBLIC_FEATURE_LIGHT_MODE_ENABLED: "false",
    NEXT_PUBLIC_FEATURE_DARK_MODE_ENABLED: "true",

    // Auto-mirrored public env vars from their non-prefixed counterparts
    // e.g. STRIPE_PUBLISHABLE_KEY -> NEXT_PUBLIC_STRIPE_PUBLISHABLE_KEY
    ...buildTimePublicEnv,

    // Server-only secrets injected at build time. They will not be exposed to the client
    // unless prefixed with NEXT_PUBLIC_. Consumers should read via process.env on server.
    ...getDerivedSecrets(),

    // Build version info — baked in at build time, available via /api/version
    NEXT_PUBLIC_BUILD_VERSION: buildInfo.version,
    NEXT_PUBLIC_BUILD_COMMIT: buildInfo.commit,
    NEXT_PUBLIC_BUILD_TIME: buildInfo.buildTime,
  },

  /*
   * Next.js configuration
   */
  images: {
    // Site-specific: serve images as-is (no Vercel image optimization)
    unoptimized: true,
    remotePatterns: [
      // Every entry is https-only on purpose: a bare { hostname } also allows
      // http, which lets the optimizer be used to launder plaintext fetches.
      { protocol: "https", hostname: "shipkit.io" },
      { protocol: "https", hostname: "avatars.githubusercontent.com" }, // github avatars
      { protocol: "https", hostname: "github.com" }, // repo + org art
      { protocol: "https", hostname: "vercel.com" }, // deploy button
      { protocol: "https", hostname: "better-auth.com" }, // provider logos
      { protocol: "https", hostname: "images.unsplash.com" }, // marketing + demo imagery
      { protocol: "https", hostname: "picsum.photos" }, // masonry/gallery placeholders
      { protocol: "https", hostname: "avatar.vercel.sh" }, // generated team avatars in /examples
      // No `**.vercel.app` entry: the wildcard let any Vercel deployment on
      // earth be proxied through our image optimizer, and every vercel.app
      // reference in src/ is an href or a doc comment, never an <Image> src.
      // A preview deployment serves its own assets from a relative path.
      // User uploads, scoped to the bucket actually configured instead of
      // `shipkit.s3.**.amazonaws.com`. Absent S3 config, no S3 host is allowed.
      ...(uploadBucketHostname
        ? [{ protocol: "https" as const, hostname: uploadBucketHostname }]
        : []),
    ],
    /*
     * Enhanced Image Optimization
     * Optimized for Core Web Vitals and performance
     */
    formats: ["image/avif", "image/webp"],
    deviceSizes: [640, 750, 828, 1080, 1200, 1920, 2048, 3840],
    imageSizes: [16, 32, 48, 64, 96, 128, 256, 384],
    minimumCacheTTL: 3600, // 1 hour cache
    // dangerouslyAllowSVG: true,
    // contentDispositionType: "attachment",
    // contentSecurityPolicy: "default-src 'self'; script-src 'none'; sandbox;",
  },

  /* Redirects — see src/config/redirects.ts */
  redirects,

  /*
   * PostHog reverse proxy configuration
   */
  rewrites() {
    return Promise.resolve([
      /*
       * Docs provider: "holocron".
       * Holocron is a standalone Vite/RSC app with no static-export mode, so it
       * cannot be embedded in a Next.js route. When selected, proxy /docs to the
       * running Holocron server instead of rendering the in-app fumadocs route.
       * See src/config/docs-provider.ts.
       */
      ...(isHolocronProvider
        ? [
            { source: "/docs", destination: holocronUrl },
            { source: "/docs/:path*", destination: `${holocronUrl}/:path*` },
          ]
        : []),
      {
        source: `/${POSTHOG_RELAY_SLUG}/static/:path*`,
        destination: "https://us-assets.i.posthog.com/static/:path*",
      },
      {
        source: `/${POSTHOG_RELAY_SLUG}/:path*`,
        destination: "https://us.i.posthog.com/:path*",
      },
      {
        source: `/${POSTHOG_RELAY_SLUG}/flags`,
        destination: "https://us.i.posthog.com/flags",
      },
      // .well-known/* routes live under src/app/wellknown/* because TS/ESLint
      // can't traverse dot-directories for type-aware linting.
      {
        source: "/.well-known/:path*",
        destination: "/wellknown/:path*",
      },
    ]);
  },
  // This is required to support PostHog trailing slash API requests
  skipTrailingSlashRedirect: true,

  async headers() {
    return Promise.resolve([
      // /install
      {
        source: "/install",
        headers: [
          {
            key: "Cross-Origin-Opener-Policy",
            value: "same-origin",
          },
          {
            key: "Cross-Origin-Embedder-Policy",
            value: "require-corp",
          },
        ],
      },
      /*
       * Enhanced Security Headers
       * Adds Content Security Policy for better security
       */
      {
        source: "/(.*)",
        headers: [
          {
            key: "X-Frame-Options",
            value: "DENY",
          },
          {
            key: "X-Content-Type-Options",
            value: "nosniff",
          },
          {
            key: "Referrer-Policy",
            value: "origin-when-cross-origin",
          },
          {
            key: "X-XSS-Protection",
            value: "1; mode=block",
          },
          // @production
          // {
          // 	key: "Permissions-Policy",
          // 	value: "camera=(), microphone=(), geolocation=()",
          // },
        ],
      },
    ]);
  },

  // Production optimizations
  compress: true,
  poweredByHeader: false,

  /*
   * React configuration
   */
  reactStrictMode: true,

  /*
   * Source maps - DISABLED to reduce memory usage during build
   * Enable only in development or when specifically needed
   */
  productionBrowserSourceMaps: false,

  /*
   * No `typescript.ignoreBuildErrors` here on purpose. The build type-checks,
   * and a type error must fail `next build` rather than ship. Covered by
   * tests/node/next-config-typecheck.test.ts.
   */

  // Configure `pageExtensions` to include markdown and MDX files
  pageExtensions: ["js", "jsx", "md", "mdx", "ts", "tsx"],

  // Force-bundle ESM-only packages that Next.js auto-externalizes but fail require() on Vercel
  // estree-walker has no CJS entry (type: "module", exports only "import") — causes 500 on /docs
  transpilePackages: ["estree-walker", "estree-util-build-jsx", "estree-util-scope"],

  /*
   * Server External Packages
   * Externalize packages that cause bundling issues with Turbopack/Vercel:
   * - Native modules, optional DB drivers, AWS SDK, Payload CMS packages with CSS imports
   */
  serverExternalPackages: [
    // Native module (transitive dep of @builder.io/react) that fails to compile on Vercel
    "isolated-vm",
    // Drizzle Kit - CLI tool bundled by Payload CMS that has many optional drivers
    "drizzle-kit",
    // Optional Drizzle ORM database drivers
    "@aws-sdk/client-rds-data",
    "@electric-sql/pglite",
    "@libsql/client",
    "@neondatabase/serverless",
    "@planetscale/database",
    "@vercel/postgres",
    "better-sqlite3",
    "mysql2",
    // ESM-only packages that need to be externalized
    "@octokit/rest",
    // evlog reads node:fs/node:module. src/instrumentation.ts imports it at
    // runtime behind webpackIgnore/turbopackIgnore; this keeps output tracing
    // shipping the package instead of trying to bundle it.
    "evlog",
    // Payload CMS transitive deps (site-specific: server-only, loaded at runtime)
    "payload",
    "json-schema-to-typescript",
    "cli-color",
    "esbuild-register",
    "esbuild",
    "esbuild-wasm",
  ],

  // Compile this app's components with the React Compiler (auto-memoization).
  // Deps that ship pre-compiled output (e.g. @payloadcms/ui) don't need this flag;
  // they use react/compiler-runtime, provided by React 19 itself.
  reactCompiler: true,

  /*
   * Experimental configuration
   */
  experimental: {
    // esmExternals: true,
    // mdxRs: true,
    // mdxRs: {
    // 	jsxRuntime: "automatic",
    // 	jsxImportSource: "jsx-runtime",
    // 	mdxType: "gfm",
    // },

    // nextScriptWorkers: true, // Disabled - causes __non_webpack_require__ warnings with Turbopack
    serverActions: {
      bodySizeLimit: FILE_UPLOAD_MAX_SIZE,
    },
    webVitalsAttribution: ["CLS", "LCP", "TTFB", "FCP", "INP"],

    // Optimized prefetching
    optimisticClientCache: true,

    /*
     * Optimize Package Imports - Enhanced Bundle Optimization
     * Automatically optimizes imports from large libraries like Lodash, Material-UI, etc.
     */
    optimizePackageImports: [
      "@radix-ui/react-icons",
      "@tabler/icons-react",
      "@fortawesome/fontawesome-svg-core",
      "@fortawesome/free-solid-svg-icons",
      "@fortawesome/react-fontawesome",
      "lucide-react",
      "date-fns",
      "lodash-es",
      "@mantine/hooks",
      "framer-motion",
    ],

    /*
     * Client-side Router Cache Configuration
     * Optimizes navigation performance by caching page segments
     */
    staleTimes: {
      dynamic: buildTimeFeatures.PAYLOAD_ENABLED ? 0 : 90, // Payload needs to be re-rendered on every request
      static: 360, // 360 seconds for static routes
    },

    /*
     * Reduce peak webpack memory during builds. Vercel's standard build
     * container has 8GB total; without this the build is SIGKILLed by the
     * container OOM killer (see the build heap cap in package.json).
     */
    webpackMemoryOptimizations: true,

    /*
     * "Collecting page data" spawns one worker per CPU minus one (3 on Vercel's
     * 4-core/8GB box), and each worker loads the whole route graph, Payload
     * and Drizzle included. Three of them plus the main process exceed 8GB and
     * the container OOM-kills the build (LAC-3871): cold builds of an
     * unmodified main failed the same way. One worker fits. Static generation
     * takes a little longer; a build that finishes beats one that does not.
     */
    cpus: 1,

    /*
     * Turbopack writes a persistent filesystem cache into `.next/cache` on
     * every build. Vercel collects `node_modules` plus `.next/cache` as the
     * build cache, which came to 1.51 GB against the 1.50 GB limit of a
     * Standard build machine, so Vercel discarded the whole thing at the end
     * of every build: "Build cache size 1.51 GB exceeds limit of 1.50 GB.
     * Invalidating cache." Nothing was ever restored, so this cache was
     * written once per build and never read, and every production build
     * reinstalled ~4.4 GB of `node_modules` from scratch.
     *
     * Skipping the write on Vercel only drops the half that is never read
     * (~0.68 GB), which puts the collected cache under the limit so
     * `node_modules` is actually reused. Local builds keep the cache, where
     * there is no size limit (LAC-4112).
     */
    turbopackFileSystemCacheForBuild: process.env.VERCEL !== "1",

    // webpackBuildWorker: false, // Disable for low memory
    // workerThreads: false, // Disable worker threads
    // ppr: true,
  },

  /*
   * Miscellaneous configuration
   */
  devIndicators: {
    position: "bottom-left" as const,
  },

  typedRoutes: true,

  /*
   * Enhanced Logging Configuration
   * @see https://nextjs.org/docs/app/api-reference/next-config-js/logging
   */
  logging: {
    fetches: {
      fullUrl: true, // Log full URLs of fetch requests even if cached
      hmrRefreshes: process.env.NODE_ENV === "development", // Log HMR refreshes in development
    },
  },

  compiler: {
    // Logs are disabled in production unless DISABLE_LOGGING is set
    // Use DISABLE_LOGGING to disable all logging except error logs
    // Use DISABLE_ERROR_LOGGING to disable error logging too
    removeConsole:
      process.env.DISABLE_LOGGING === "true" ||
      (process.env.NODE_ENV === "production" && !process.env.DISABLE_LOGGING)
        ? process.env.DISABLE_ERROR_LOGGING === "true" ||
          (process.env.NODE_ENV === "production" && !process.env.DISABLE_ERROR_LOGGING)
          ? true
          : { exclude: ["error"] }
        : false,
  },

  /*
   * Bundle Size Optimization - Enhanced
   * Excludes additional heavy dependencies and dev tools from production bundles
   */
  outputFileTracingExcludes: {
    "*": [
      "**/*.test.*",
      "**/*.spec.*",
      "**/*.stories.*",
      "**/tests/**",
      "**/.git/**",
      "**/.github/**",
      "**/.vscode/**",
      "**/.next/cache/**",
      "**/node_modules/typescript/**",
      "**/node_modules/@types/**",
      "**/node_modules/eslint/**",
      "**/node_modules/prettier/**",
      "**/node_modules/typescript/**",
      "**/node_modules/react-syntax-highlighter/**",
      "**/node_modules/canvas-confetti/**",
      "**/node_modules/@huggingface/transformers/**",
      // Additional watcher exclusions for heavy dependencies
      "**/node_modules/monaco-editor/**",
      "**/node_modules/@playwright/**",
      "**/node_modules/typescript/lib/**",
      // Exclude more heavy dependencies
      "**/node_modules/remotion/**",
      "**/node_modules/@opentelemetry/**",
      "**/node_modules/googleapis/**",
      "**/node_modules/@tsparticles/**",
      "**/node_modules/marked/**",
      "**/node_modules/remark/**",
      "**/node_modules/rehype/**",
      // Additional memory-heavy dependencies
      // "**/node_modules/onnxruntime-node/**",
      // "**/node_modules/onnxruntime-web/**",
      "**/node_modules/@tabler/**",
      "**/node_modules/@doubletie/**",
      "**/node_modules/@sentry/**",
      "**/node_modules/@webcontainer/**",
      "**/node_modules/.cache/**",
      "**/node_modules/.store/**",
    ],
  },
  outputFileTracingIncludes: {
    "*": ["./docs/**/*", "./src/content/**/*"],
  },

  /*
   * Turbopack configuration (stable in Next.js 16)
   * @see https://nextjs.org/docs/app/api-reference/config/next-config-js/turbopack
   */
  turbopack: {
    rules: {
      // Handle raw file types
      "*.(node|bin|html)": {
        loaders: ["raw-loader"],
        as: "*.js",
      },
      // MDX files are handled by @next/mdx plugin (with-mdx.ts), not raw-loader
    },
  },
};

/*
 * Apply Next.js configuration plugins using the withPlugins utility.
 * The utility handles loading and applying functions exported from files
 * in the specified directory (default: src/config/nextjs).
 */
/*
 * Generates the fumadocs collections into `.source` (the fumadocs-mdx default,
 * which its CLI also uses). Resolved in app code via the "@/.source/*" tsconfig path.
 */
const withMDX = createMDX();

const DOCS_DIR = path.join(process.cwd(), "docs");

/*
 * Confine the fumadocs MDX loader to /docs.
 *
 * Two MDX pipelines coexist: fumadocs owns the documentation, @next/mdx owns
 * app-level .mdx routes such as src/app/(app)/(legal)/*\/page.mdx. Both register
 * a rule matching /\.mdx?$/, so without this the loaders chain and app routes
 * fail with "Unexpected FunctionDeclaration ... only import/exports are supported".
 * The mirrored guard lives in src/config/nextjs/with-mdx.ts.
 */
interface WebpackRuleLike {
  use?: unknown;
  include?: unknown;
}

interface WebpackConfigLike {
  module?: { rules?: unknown[] };
}

function scopeFumadocsToDocsDir(config: NextConfig): NextConfig {
  const previousWebpack = config.webpack;

  config.webpack = (webpackConfig, options) => {
    const result = (
      previousWebpack ? previousWebpack(webpackConfig, options) : webpackConfig
    ) as WebpackConfigLike;

    for (const entry of result.module?.rules ?? []) {
      if (!entry || typeof entry !== "object") continue;
      const rule = entry as WebpackRuleLike;

      const uses: unknown[] = Array.isArray(rule.use) ? rule.use : rule.use ? [rule.use] : [];
      const isFumadocsRule = uses.some((use) => {
        const loader = typeof use === "string" ? use : (use as { loader?: string } | null)?.loader;
        return typeof loader === "string" && loader.includes("fumadocs-mdx");
      });

      if (isFumadocsRule) rule.include = DOCS_DIR;
    }

    return result;
  };

  return config;
}

export default withBundleAnalyzer(scopeFumadocsToDocsDir(withMDX(withPlugins(nextConfig))));
