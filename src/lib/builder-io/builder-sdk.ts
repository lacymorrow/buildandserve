import "server-only";
import type { BuilderContent, builder as BuilderClient } from "@builder.io/sdk";

/**
 * Server-side entry point for Builder.io.
 *
 * Every route that reads Builder content goes through here, so `@builder.io/*`
 * never appears outside `src/lib/builder-io/` and the one Next config entry
 * (LAC-3824). Builder types reach core through the re-export below rather than
 * through a direct `import type` from the package.
 *
 * The import is dynamic, and the promise is memoized at module scope. The
 * unified CMS catch-all answers every unclaimed URL and most of those resolve
 * from Payload or 404, so the SDK must not land in the critical path for a
 * request that never touches Builder (LAC-2372). A static import here would
 * put it back there, because this module is imported for its name at the top
 * of that page. `server-only` makes the same mistake from a client component
 * a build error rather than a 223 KB regression nobody notices.
 */
export type { BuilderContent } from "@builder.io/sdk";

let builderSdk: Promise<typeof BuilderClient> | null = null;

export const getBuilderSdk = (apiKey: string) => {
  // Clear the memo if the import or init fails, so a transient failure does
  // not pin a rejected promise for the life of the server instance.
  builderSdk ??= import("@builder.io/sdk")
    .then(({ builder }) => {
      builder.init(apiKey);
      return builder;
    })
    .catch((error) => {
      builderSdk = null;
      throw error;
    });
  return builderSdk;
};

/**
 * Fetch the Builder `page` document for a URL path, or null when Builder has
 * nothing published there. `prerender: false` asks for JSON rather than HTML,
 * which is what the React renderer consumes.
 */
export const getBuilderPage = async (
  apiKey: string,
  urlPath: string
): Promise<BuilderContent | null> => {
  const builder = await getBuilderSdk(apiKey);
  const content = await builder
    .get("page", {
      userAttributes: { urlPath },
      prerender: false,
    })
    .toPromise();

  return content ?? null;
};
