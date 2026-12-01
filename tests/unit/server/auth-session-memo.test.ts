/**
 * A protected page render asks for the session several times: the layout calls
 * `auth()`, the page calls `auth({ protect: true })`, a server action called
 * during the same render calls it again. Each uncached call is a full session
 * resolution, and under Auth.js the session callback also runs `isAdmin()`, so
 * one miss drags the admin chain along with it.
 *
 * `cache(authWithOptions)` did not prevent any of that. React keys a cached
 * call on its arguments: objects go through a per-node WeakMap, so a fresh
 * `{ protect: true }` literal is a fresh key, and argument *count* splits the
 * walk too, so `auth()` and `auth({...})` sit on different nodes. The memo
 * therefore only ever hit for the bare `auth()` callsites.
 *
 * The fix moved the memo onto a zero-argument session fetch, which is the only
 * expensive part and the part that does not depend on the options. One cache
 * node per render, shared by every callsite whatever it passes.
 *
 * Unlike the admin-service memo test, this one can check behaviour rather than
 * source text. `react` resolves to the client build here, whose cache() is
 * `(fn) => (...a) => fn(...a)` with no memo to observe, so the test below
 * substitutes the real `react.react-server` build and installs the async
 * dispatcher that its cache() reads for per-request storage. That is the same
 * mechanism the server runtime provides, so a regression shows up as a real
 * change in fetch count.
 */

import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";

// The real server build of cache(), the one Next.js uses in a server render.
// It has to be loaded by file path: react's exports map does not expose
// ./cjs/*, and the "react-server" condition is not active under vitest.
const nodeRequire = createRequire(import.meta.url);
const reactServer = nodeRequire(
  join(dirname(nodeRequire.resolve("react/package.json")), "cjs/react.react-server.development.js")
);

const internals = reactServer.__SERVER_INTERNALS_DO_NOT_USE_OR_WARN_USERS_THEY_CANNOT_UPGRADE;

/**
 * Stand in for one server render's cache scope. React's cache() looks up
 * `ReactSharedInternals.A` and calls `getCacheForType(createCacheRoot)`, using
 * whatever store it gets back for the life of the request.
 */
const installRenderScope = () => {
  const store = new Map<unknown, unknown>();
  internals.A = {
    getCacheForType: (resourceType: () => unknown) => {
      if (!store.has(resourceType)) {
        store.set(resourceType, resourceType());
      }
      return store.get(resourceType);
    },
    cacheSignal: () => null,
  };
};

const clearRenderScope = () => {
  internals.A = null;
};

vi.mock("react", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react")>();
  return { ...actual, cache: reactServer.cache };
});

// Resolve sessions through the Clerk branch so the test counts one provider
// call and never has to stand up the Auth.js instance.
vi.mock("@/lib/auth/auth-strategy", () => ({
  isClerkActive: () => true,
  isBetterAuthActive: () => false,
}));

const getClerkSession = vi.fn();
vi.mock("@/server/clerk/facade", () => ({
  getClerkSession: () => getClerkSession(),
  clerkSignIn: vi.fn(),
  clerkSignOut: vi.fn(),
}));

vi.mock("@/server/better-auth/facade", () => ({
  getBetterAuthSession: vi.fn(),
  betterAuthSignIn: vi.fn(),
  betterAuthSignOut: vi.fn(),
}));

vi.mock("@/server/auth-js/auth.config", () => ({ authOptions: {} }));
vi.mock("@/server/db", () => ({ db: undefined }));

const SESSION = { user: { id: "user_1", email: "a@b.c" }, expires: "2099-01-01" };

describe("auth() dedupes the session fetch within one render", () => {
  beforeEach(() => {
    getClerkSession.mockReset();
    getClerkSession.mockResolvedValue(SESSION);
    installRenderScope();
  });

  it("fetches once for a render shaped like a protected page", async () => {
    const { auth } = await import("@/server/auth");

    // Layout, page, and a server action, the mix that made this expensive.
    await auth();
    await auth({ protect: true });
    await auth();
    await auth({ protect: true });
    await auth({ protect: true });

    expect(
      getClerkSession,
      "five auth() calls in one render should resolve the session once; more than " +
        "that means the memo is keyed on the options object again"
    ).toHaveBeenCalledTimes(1);
  });

  it("shares one fetch across callsites that pass different options", async () => {
    const { auth } = await import("@/server/auth");

    // Each of these is a distinct object literal, and the old memo keyed them
    // through a WeakMap, so each one was its own cache entry.
    await auth({ protect: true });
    await auth({ redirect: false });
    await auth({ protect: true, errorCode: "x" });

    expect(getClerkSession).toHaveBeenCalledTimes(1);
  });

  it("refetches in a new render", async () => {
    const { auth } = await import("@/server/auth");

    await auth();
    expect(getClerkSession).toHaveBeenCalledTimes(1);

    // A memo that outlived the request would be a cross-request session leak.
    installRenderScope();
    await auth();
    expect(
      getClerkSession,
      "the session memo must not survive into the next render"
    ).toHaveBeenCalledTimes(2);
  });

  it("still resolves the session with no render scope installed", async () => {
    const { auth } = await import("@/server/auth");

    // Route handlers, scripts and tests run outside a render scope, where
    // React's cache() degrades to a plain call.
    clearRenderScope();

    await expect(auth()).resolves.toEqual(SESSION);
    await expect(auth()).resolves.toEqual(SESSION);
    expect(getClerkSession).toHaveBeenCalledTimes(2);
  });
});
