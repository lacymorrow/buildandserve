import "server-only";

import { addMinutes } from "date-fns";
import { and, eq, gt, isNull } from "drizzle-orm";
import { db } from "@/server/db";
import { temporaryLinks } from "@/server/db/schema";

const EXPIRES_IN_MINUTES = 30;

export async function createTemporaryLink({
  data,
  userId,
  type,
  expiresInMinutes = EXPIRES_IN_MINUTES,
  metadata,
}: {
  data: string;
  userId: string;
  type: string;
  expiresInMinutes?: number;
  metadata?: string;
}) {
  return await db
    ?.insert(temporaryLinks)
    .values({
      userId,
      type,
      data,
      expiresAt: addMinutes(new Date(), expiresInMinutes),
      metadata,
    })
    .returning();
}

/**
 * Reads a temporary link's payload and consumes it. A link works once.
 *
 * One UPDATE carries the whole policy in its WHERE clause (right id, right
 * owner, not expired, not already used) and returns the payload only if this
 * statement is the one that set `usedAt`. Two concurrent reads of the same
 * link therefore cannot both win: the loser matches zero rows and gets null.
 * Keep `isNull(usedAt)` in that WHERE or the claim stops being atomic.
 *
 * Reading no longer pushes `expiresAt` forward. The old code reset the clock
 * to "+30 minutes from now" on every successful read, so a link that was
 * polled never expired and a leaked one was as good as a permanent
 * credential (GitHub #226).
 */
export async function getTemporaryLinkData(linkId: string, userId: string) {
  const claimed = await db
    ?.update(temporaryLinks)
    .set({ usedAt: new Date() })
    .where(
      and(
        eq(temporaryLinks.id, linkId),
        eq(temporaryLinks.userId, userId),
        gt(temporaryLinks.expiresAt, new Date()),
        isNull(temporaryLinks.usedAt)
      )
    )
    .returning({ data: temporaryLinks.data });

  return claimed?.[0]?.data ?? null;
}
