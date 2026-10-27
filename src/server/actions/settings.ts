"use server";

import { and, eq } from "drizzle-orm";
import { revalidatePath } from "next/cache";
import { routes } from "@/config/routes";
import { auth } from "@/server/auth";
import { db } from "@/server/db";
import { accounts, users } from "@/server/db/schema";
import { FEATURE_DISABLED_MESSAGE, withFeature } from "@/server/feature-guard";

/*
 * No `githubUsername` here, deliberately (LAC-5745).
 *
 * This is a `"use server"` export, so it is a public HTTP endpoint that writes
 * the caller's own row. The column it used to accept is the grantee for a
 * private-repo collaborator invite, and nothing here could prove the caller
 * controlled the GitHub account they named: one paying user could set it to any
 * login and have that account invited to the paid product's source, repeatedly,
 * and the invite outlives the column so reverting the row does not undo it.
 *
 * `users.githubUsername` is written by the OAuth sign-in callback only, from the
 * provider profile, which is the only thing that proves control. The profile
 * form never sent this field (`settings/profile/page.tsx` sends name and bio),
 * so dropping it changes no UI.
 */
interface ProfileData {
  name: string;
  bio?: string;
  metadata?: {
    location?: string;
    website?: string;
    company?: string;
    providers?: {
      github?: {
        id: string;
        email: string;
        avatar: string;
      };
    };
  };
}

interface SettingsData {
  theme: "light" | "dark" | "system";
}

export async function updateProfile(data: ProfileData) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return { success: false, error: "Not authenticated" };
    }

    await db
      ?.update(users)
      .set({
        name: data.name,
        bio: data.bio,
        metadata: data.metadata ? JSON.stringify(data.metadata) : null,
        updatedAt: new Date(),
      })
      .where(eq(users.id, session.user.id));

    void revalidatePath(routes.settings.index);
    return { success: true, message: "Profile updated successfully" };
  } catch (error) {
    console.error("Failed to update profile:", error);
    return { success: false, error: "Failed to update profile" };
  }
}

export async function updateSettings(data: SettingsData) {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return { success: false, error: "Not authenticated" };
    }

    await db
      ?.update(users)
      .set({
        theme: data.theme,
        updatedAt: new Date(),
      })
      .where(eq(users.id, session.user.id));

    void revalidatePath(routes.settings.index);
    return { success: true, message: "Settings updated successfully" };
  } catch (error) {
    console.error("Failed to update settings:", error);
    return { success: false, error: "Failed to update settings" };
  }
}

export async function deleteAccount() {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return { success: false, error: "Not authenticated" };
    }

    await db?.delete(users).where(eq(users.id, session.user.id));

    return { success: true, message: "Account deleted successfully" };
  } catch (error) {
    console.error("Failed to delete account:", error);
    return { success: false, error: "Failed to delete account" };
  }
}

export async function updateTheme(theme: "light" | "dark" | "system") {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return { success: false, error: "Not authenticated" };
    }

    await db
      ?.update(users)
      .set({
        theme,
        updatedAt: new Date(),
      })
      .where(eq(users.id, session.user.id));

    void revalidatePath(routes.settings.index);
    return { success: true, message: "Theme updated successfully" };
  } catch (error) {
    console.error("Failed to update theme:", error);
    return { success: false, error: "Failed to update theme" };
  }
}

/**
 * Disconnects a provider from the user's account
 */
export async function disconnectAccount(
  provider: string
): Promise<{ success: boolean; message?: string; error?: string }> {
  try {
    const session = await auth();

    if (!session?.user?.id) {
      return { success: false, error: "You must be logged in to disconnect accounts" };
    }

    // Delete the account connection
    await db
      ?.delete(accounts)
      .where(and(eq(accounts.userId, session.user.id), eq(accounts.provider, provider)));

    /*
     * No session write. Linked accounts are read from the database on every
     * session resolution (see the `session` callback in `auth.config.ts`), so
     * the deletion above is already reflected on the next read. Pushing a list
     * through `update()` is what let a client forge one (LAC-5034).
     */

    revalidatePath(routes.settings.index);
    return {
      success: true,
      message: `${provider.charAt(0).toUpperCase() + provider.slice(1)} account disconnected successfully`,
    };
  } catch (error) {
    console.error(`Failed to disconnect ${provider} account:`, error);
    return {
      success: false,
      error: `Failed to disconnect ${provider} account. Please try again.`,
    };
  }
}

/**
 * Records that a user attempted to connect their Vercel account
 * This allows the onboarding flow to continue even if the actual connection fails
 */
export const markVercelConnectionAttempt = withFeature(
  "VERCEL_INTEGRATION",
  () => ({ success: false, error: FEATURE_DISABLED_MESSAGE }),
  async () => {
    try {
      const session = await auth();

      if (!session?.user?.id) {
        return {
          success: false,
          error: "You must be logged in to perform this action",
        };
      }

      // Update the database to record the connection attempt
      if (!db) {
        return {
          success: false,
          error: "Database not available",
        };
      }

      await db
        .update(users)
        .set({
          vercelConnectionAttemptedAt: new Date(),
          updatedAt: new Date(),
        })
        .where(eq(users.id, session.user.id));

      return {
        success: true,
        message: "Vercel connection attempt recorded",
      };
    } catch (error) {
      console.error("Error marking Vercel connection attempt:", error);
      return {
        success: false,
        error: "Failed to record connection attempt",
      };
    }
  }
);
