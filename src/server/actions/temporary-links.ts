"use server";

/**
 * @fileoverview Server actions for temporary link operations (mutations only)
 * NOTE: For read operations, use the service directly:
 * import { getTemporaryLinkData } from "@/server/services/temporary-links"
 */

import { auth } from "@/server/auth";
import { createTemporaryLink } from "@/server/services/temporary-links";

/**
 * Generates a temporary download link for the signed-in user.
 *
 * The owner comes from the session, never from the caller. A "use server"
 * export is a public HTTP endpoint, so a `userId` argument here let anyone
 * mint a link, with a payload of their choosing, under someone else's id.
 */
export const generateTemporaryLink = async ({
  data = "hello",
}: {
  data?: string;
} = {}) => {
  const session = await auth();
  if (!session?.user?.id) {
    throw new Error("Authentication required");
  }

  const link = await createTemporaryLink({
    data,
    userId: session.user.id,
    type: "download",
  });
  if (!link || link.length === 0 || !link[0]) {
    throw new Error("Failed to create temporary link");
  }
  return link[0].id;
};
