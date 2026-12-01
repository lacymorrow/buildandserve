/**
 * `GET /api/admin/users/[userId]` serialized every column of every table it
 * touched (LAC-5138): the bcrypt hash out of `users`, the live Google/GitHub/
 * Discord `access_token`, `refresh_token` and `id_token` out of `accounts`,
 * and the plaintext bearer credential out of `api_key`. The route is admin
 * gated, so this was never an unauthenticated leak -- it was every secret the
 * app holds for a user, delivered to a browser, a devtools network tab and
 * anything else in that request path, to render a drawer that displays none of
 * them.
 *
 * The fake db below models the one Drizzle behaviour that caused it:
 * `select()` with no argument returns every column of the table, `select(map)`
 * returns the keys of `map`. "The fake is faithful" pins that, so a projection
 * that quietly stops being a projection fails here.
 */

import { getTableColumns } from "drizzle-orm";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  accounts,
  apiKeys,
  creditTransactions,
  deployments,
  payments,
  teamMembers,
  userCredits,
  users,
} from "@/server/db/schema";

const ROUTE = "@/app/(app)/api/admin/users/[userId]/route";

vi.mock("next/server", () => ({
  NextResponse: {
    json: (body: unknown, init?: { status?: number }) => ({
      body,
      status: init?.status ?? 200,
    }),
  },
}));

/**
 * Columns that must never leave the database through this route.
 *
 * `users.password` is the bcrypt hash. `accounts.password` is Better Auth's.
 * The three OAuth token columns are directly replayable against the provider,
 * which makes them worse than the hash. `apiKeys.key` is accepted as a bearer
 * credential by the public API.
 */
const GITHUB_TOKEN = "ghp_liveTokenThatMustNotEscape";

const SECRET_KEYS = [
  "password",
  "access_token",
  "refresh_token",
  "id_token",
  "session_state",
  "key",
] as const;

/**
 * Column values that are not just the column name.
 *
 * `users.metadata` is a general-purpose text column that `auth.config.ts`
 * writes a live GitHub access token into on sign-in, and
 * `github-token-service.ts` reads back as the token. A flat `metadata-value`
 * placeholder cannot catch that: the secret is nested inside a JSON string,
 * so a key-name check never sees it and only a scan of the serialized body
 * does (LAC-8882).
 */
const USERS_COLUMN_VALUES: Record<string, string> = {
  metadata: JSON.stringify({
    hadSubscription: true,
    providers: { github: { accessToken: GITHUB_TOKEN } },
  }),
};

/**
 * Every table the route reads, so the fake can answer `from(table)`.
 */
const TABLES = [
  users,
  accounts,
  payments,
  deployments,
  apiKeys,
  userCredits,
  creditTransactions,
  teamMembers,
];

/**
 * A `db` that returns one row per query, shaped exactly as Drizzle would
 * shape it: the projection's keys when `select()` is given one, and every
 * column of the table when it is not.
 */
const createFakeDb = () => {
  const query = (projection?: Record<string, unknown>) => {
    let columns: string[] = [];
    // Only the users row carries the planted token. `payments.metadata` is
    // provider order attributes, so planting there would fail the scan on a
    // value the route is right to serve.
    let values: Record<string, string> = {};

    const chain = {
      from(table: (typeof TABLES)[number]) {
        columns = projection
          ? Object.keys(projection)
          : Object.keys(getTableColumns(table as never));
        values = table === users ? USERS_COLUMN_VALUES : {};
        return chain;
      },
      where() {
        return chain;
      },
      limit() {
        return chain;
      },
      // Drizzle's query builder is a thenable, which is why the route can
      // write `.limit(1).then((rows) => rows[0])` and also `await` the same
      // chain. A fake without `then` would not model the code under test.
      // biome-ignore lint/suspicious/noThenProperty: modelling Drizzle's thenable query builder
      then(onFulfilled?: (rows: unknown[]) => unknown, onRejected?: (error: unknown) => unknown) {
        const row = Object.fromEntries(
          columns.map((column) => [column, values[column] ?? `${column}-value`])
        );
        return Promise.resolve([row]).then(onFulfilled, onRejected);
      },
    };

    return chain;
  };

  return { select: query };
};

interface RouteMocks {
  userId?: string | null;
  admin?: boolean;
}

const loadRoute = async ({ userId = "admin-1", admin = true }: RouteMocks = {}) => {
  vi.resetModules();

  const auth = vi.fn(async () =>
    userId ? { user: { id: userId, email: "admin@example.test" } } : null
  );
  const isAdmin = vi.fn(async () => admin);
  const safeDbExecute = vi.fn(async (run: (db: unknown) => Promise<unknown>) =>
    run(createFakeDb())
  );

  vi.doMock("@/server/auth", () => ({ auth }));
  vi.doMock("@/server/services/admin-service", () => ({ isAdmin }));
  vi.doMock("@/server/db", () => ({ safeDbExecute }));

  const route = await import(ROUTE);
  return { route, auth, isAdmin, safeDbExecute };
};

const params = (userId: string) => ({ params: Promise.resolve({ userId }) }) as never;

/** Every key anywhere in the response, at any depth. */
const collectKeys = (value: unknown, found = new Set<string>()): Set<string> => {
  if (Array.isArray(value)) {
    for (const entry of value) collectKeys(entry, found);
  } else if (value && typeof value === "object") {
    for (const [key, nested] of Object.entries(value)) {
      found.add(key);
      collectKeys(nested, found);
    }
  }
  return found;
};

describe("GET /api/admin/users/[userId]", () => {
  afterEach(() => {
    vi.resetModules();
    vi.doUnmock("@/server/auth");
    vi.doUnmock("@/server/services/admin-service");
    vi.doUnmock("@/server/db");
  });

  it("the fake is faithful: an unprojected select really does return secrets", async () => {
    // Without this the suite below could pass because the fake is toothless
    // rather than because the route is fixed.
    const db = createFakeDb();
    const [user] = (await db.select().from(users).where().limit()) as Record<string, unknown>[];
    const [account] = (await db.select().from(accounts).where()) as Record<string, unknown>[];
    const [apiKey] = (await db.select().from(apiKeys).where()) as Record<string, unknown>[];

    expect(user).toHaveProperty("password");
    expect(account).toHaveProperty("access_token");
    expect(account).toHaveProperty("refresh_token");
    expect(account).toHaveProperty("id_token");
    expect(apiKey).toHaveProperty("key");
  });

  it("serves no password hash, no OAuth token and no API key", async () => {
    const { route } = await loadRoute();

    const response = await route.GET({} as never, params("user-1"));

    expect(response.status).toBe(200);
    const keys = collectKeys(response.body);
    for (const secret of SECRET_KEYS) {
      expect(Array.from(keys), `${secret} is in the response body`).not.toContain(secret);
    }
  });

  it("serves no secret nested inside a value, not just no secret-named key", async () => {
    // The first version of this fix dropped the token columns off `accounts`
    // and kept `users.metadata`, which carries the same GitHub token as a
    // nested field. Every key-name assertion above passed anyway.
    const { route } = await loadRoute();

    const response = await route.GET({} as never, params("user-1"));

    expect(JSON.stringify(response.body)).not.toContain(GITHUB_TOKEN);
    expect(JSON.stringify(response.body)).not.toContain("ghp_");
  });

  it("the fake is faithful about nested secrets too", async () => {
    const db = createFakeDb();
    const [user] = (await db.select().from(users).where().limit()) as Record<string, unknown>[];

    // Pins that the test above fails on an unprojected select rather than
    // because the fake forgot to plant the token.
    expect(JSON.stringify(user)).toContain(GITHUB_TOKEN);
  });

  it("still returns every section and the fields the drawer reads", async () => {
    const { route } = await loadRoute();

    const response = await route.GET({} as never, params("user-1"));
    const body = response.body as Record<string, any>;

    // The drawer counts these arrays and renders the whole object as JSON, so
    // the shape is the contract.
    expect(Object.keys(body).sort()).toEqual(
      [
        "accounts",
        "apiKeys",
        "creditTransactions",
        "credits",
        "deployments",
        "payments",
        "teamMemberships",
        "user",
      ].sort()
    );

    for (const field of ["id", "name", "email", "image", "role", "createdAt"]) {
      expect(body.user, `user.${field} disappeared from the admin view`).toHaveProperty(field);
    }
    for (const field of ["provider", "providerAccountId", "expires_at", "scope"]) {
      expect(body.accounts[0], `accounts.${field} disappeared`).toHaveProperty(field);
    }
    for (const field of ["id", "name", "lastUsedAt", "expiresAt"]) {
      expect(body.apiKeys[0], `apiKeys.${field} disappeared`).toHaveProperty(field);
    }
  });

  it("answers 401 without a session, and reads nothing", async () => {
    const { route, isAdmin, safeDbExecute } = await loadRoute({ userId: null });

    const response = await route.GET({} as never, params("user-1"));

    expect(response.status).toBe(401);
    expect(isAdmin).not.toHaveBeenCalled();
    expect(safeDbExecute).not.toHaveBeenCalled();
  });

  it("answers 403 for a non-admin, and reads nothing", async () => {
    const { route, safeDbExecute } = await loadRoute({ admin: false });

    const response = await route.GET({} as never, params("user-1"));

    expect(response.status).toBe(403);
    expect(safeDbExecute).not.toHaveBeenCalled();
  });
});
