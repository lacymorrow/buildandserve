import { createSerwistRoute } from "@serwist/turbopack";
import { isPwaEnabled } from "@/config/pwa-config";

/**
 * Serves the Serwist service worker at `/serwist/sw.js`, compiled from
 * `src/app/sw.ts` with esbuild at build time (LAC-3631).
 *
 * When the PWA feature is off (`DISABLE_PWA=true`) or in dev, the route
 * generates no static params and answers 404, so no worker is compiled and
 * none is served.
 */
export const { dynamic, dynamicParams, revalidate, generateStaticParams, GET } = isPwaEnabled()
  ? createSerwistRoute({
      swSrc: "src/app/sw.ts",
      useNativeEsbuild: true,
    })
  : {
      dynamic: "force-static" as const,
      dynamicParams: false as const,
      revalidate: false as const,
      // Promise.resolve rather than `async`: these have nothing to await, and
      // @typescript-eslint/require-await is an error here.
      generateStaticParams: (): Promise<{ path: string }[]> => Promise.resolve([]),
      GET: (): Promise<Response> => Promise.resolve(new Response(null, { status: 404 })),
    };
