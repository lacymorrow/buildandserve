/**
 * Regression tests for the password-hash leak in `api-key-service` (LAC-4833).
 * Background: `src/server/db/public-user-columns.ts`.
 *
 * `findById` used Drizzle's relational `user: true`, and `getUserApiKeys` and
 * `validateApiKey` passed the whole `users` table to `db.select()`.
 * `getUserApiKeys` feeds `cacheService.getOrSet` from `api-keys/page.tsx`,
 * which JSON-serializes its factory's result into Redis — so that one wrote
 * the hash to a second store outside the database, under
 * `cache:user:<id>:api-keys`. `validateApiKey` has no caller in `src/` but
 * ships in `public/r/dashboard.json`, where its name invites a downstream
 * consumer to wire it into API-key auth (LAC-5526).
 */

import { beforeEach, describe, expect, it, vi } from "vitest";
import { publicUserSelect } from "@/server/db/public-user-columns";
import { expectPublicUserColumns } from "../../../helpers/user-columns";

const mocks = vi.hoisted(() => ({
  apiKeysFindFirst: vi.fn(),
  select: vi.fn(),
}));

vi.mock("@/server/db", () => ({
  db: {
    query: { apiKeys: { findFirst: mocks.apiKeysFindFirst } },
    select: mocks.select,
  },
}));

const { apiKeyService } = await import("@/server/services/api-key-service");

describe("api-key-service never selects the whole users row (LAC-4833)", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mocks.apiKeysFindFirst.mockResolvedValue(undefined);
    // `getUserApiKeys` awaits `.where()`; `validateApiKey` calls `.limit(1)`
    // after it. A promise carrying a `limit` method serves both and returns no
    // rows either way.
    const where = () => Object.assign(Promise.resolve([]), { limit: async () => [] });
    mocks.select.mockReturnValue({ from: () => ({ leftJoin: () => ({ where }) }) });
  });

  it("findById selects only the public user columns", async () => {
    await apiKeyService.findById("key-1");

    const config = mocks.apiKeysFindFirst.mock.calls.at(-1)?.[0];
    expectPublicUserColumns(config?.with?.user?.columns);
  });

  it("getUserApiKeys joins only the public user columns", async () => {
    await apiKeyService.getUserApiKeys("user-1");

    expectPublicUserProjection();
  });

  it("validateApiKey joins only the public user columns", async () => {
    // No row comes back from the mocked chain, so the lookup throws; the
    // projection this asserts on was already handed to `db.select()`.
    await expect(apiKeyService.validateApiKey("key-1")).rejects.toThrow("Invalid API key");

    expectPublicUserProjection();
  });
});

/** Asserts the last `db.select()` projection used the join allowlist. */
const expectPublicUserProjection = () => {
  const projection = mocks.select.mock.calls.at(-1)?.[0];
  expect(projection?.user).toEqual(publicUserSelect);
  expect(Object.keys(projection?.user ?? {})).not.toContain("password");
  expect(Object.keys(projection?.user ?? {})).not.toContain("metadata");
  expect(Object.keys(projection?.user ?? {})).not.toContain("role");
};
