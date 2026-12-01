/**
 * Service contract (src/server/services/temporary-links.ts):
 *   - getTemporaryLinkData claims the row in one UPDATE. It returns the
 *     payload on the first read and null on every read after that.
 *   - Reading never moves expiresAt.
 *
 * These started life as `.fails` specs for plan 005 (GitHub #226), which is
 * what the second describe asserts. The `.fails` modifiers came off when the
 * one-time claim landed.
 */

import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { temporaryLinks, users } from "@/server/db/schema";
import { createTemporaryLink, getTemporaryLinkData } from "@/server/services/temporary-links";
import { getTestDb } from "../../../helpers/test-db";

const OWNER_ID = "tl-owner";

/**
 * createTemporaryLink returns `undefined` with no database and an array
 * otherwise, which every assertion below would have to narrow. Narrow once
 * here so the tests can read `link.id` directly.
 */
const createLink = async (values: {
  data: string;
  type: string;
  expiresInMinutes?: number;
}): Promise<{ id: string; expiresAt: Date }> => {
  const rows = (await createTemporaryLink({ userId: OWNER_ID, ...values })) as
    { id: string; expiresAt: Date }[] | undefined;
  const link = rows?.[0];
  if (!link) {
    throw new Error("createTemporaryLink returned no row");
  }
  return link;
};

beforeEach(async () => {
  vi.useRealTimers();
  const db = getTestDb();
  await db.insert(users).values({ id: OWNER_ID, email: "tl-owner@shipkit.test" });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createTemporaryLink / getTemporaryLinkData — lookup scope", () => {
  it("createTemporaryLink inserts a row visible by id+owner before expiry", async () => {
    const created = await createLink({ data: "secret-payload", type: "password-reset" });
    expect(created.id).toBeTruthy();
    expect(created.expiresAt).toBeInstanceOf(Date);

    const data = await getTemporaryLinkData(created.id, OWNER_ID);
    expect(data).toBe("secret-payload");
  });

  it("returns null when the link belongs to a different user (id+userId scope)", async () => {
    const link = await createLink({ data: "for-owner", type: "x" });

    const data = await getTemporaryLinkData(link.id, "someone-else");
    expect(data).toBeNull();
  });

  it("returns null after the link has expired (no clock-reset on expired reads)", async () => {
    const link = await createLink({ data: "expired-payload", type: "x", expiresInMinutes: 1 });

    // Force the row to be expired without faking timers (drizzle's gt()
    // compares to `new Date()` inside the service).
    const db = getTestDb();
    await db
      .update(temporaryLinks)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(temporaryLinks.id, link.id));

    const data = await getTemporaryLinkData(link.id, OWNER_ID);
    expect(data).toBeNull();
  });
});

describe("temporary links are one-time-use and don't extend on read", () => {
  it("second read of the same link returns null (one-time-use)", async () => {
    const link = await createLink({ data: "one-time-payload", type: "magic-link" });

    const first = await getTemporaryLinkData(link.id, OWNER_ID);
    expect(first).toBe("one-time-payload");

    const second = await getTemporaryLinkData(link.id, OWNER_ID);
    expect(second).toBeNull();
  });

  it("reading a link does NOT extend its expiresAt past the original value", async () => {
    const link = await createLink({
      data: "no-extend-payload",
      type: "magic-link",
      expiresInMinutes: 5,
    });
    const originalExpiresAt = link.expiresAt.getTime();

    await getTemporaryLinkData(link.id, OWNER_ID);

    const db = getTestDb();
    const after = await db.query.temporaryLinks.findFirst({
      where: eq(temporaryLinks.id, link.id),
    });

    // The read consumes the row; it must not move the expiry clock.
    expect(after?.expiresAt.getTime()).toBeLessThanOrEqual(originalExpiresAt);
    expect(after?.usedAt).toBeInstanceOf(Date);
  });

  it("two concurrent reads: exactly one gets the payload", async () => {
    const link = await createLink({ data: "race-payload", type: "magic-link" });

    // Both statements race for the same row. Postgres serializes them on the
    // row lock and the loser re-checks `used_at IS NULL`, so it matches
    // nothing. Without isNull() in the UPDATE's WHERE, both would win.
    const results = await Promise.all([
      getTemporaryLinkData(link.id, OWNER_ID),
      getTemporaryLinkData(link.id, OWNER_ID),
    ]);

    expect(results.filter((r) => r === "race-payload")).toHaveLength(1);
    expect(results.filter((r) => r === null)).toHaveLength(1);
  });

  it("an already-used link stays dead until it expires", async () => {
    const link = await createLink({
      data: "spent-payload",
      type: "download",
      expiresInMinutes: 60,
    });

    expect(await getTemporaryLinkData(link.id, OWNER_ID)).toBe("spent-payload");

    // Still well inside the window, and still refused.
    expect(await getTemporaryLinkData(link.id, OWNER_ID)).toBeNull();
    expect(await getTemporaryLinkData(link.id, OWNER_ID)).toBeNull();
  });
});
