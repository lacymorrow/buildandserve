export const dynamic = "force-dynamic";

import { eq } from "drizzle-orm";
import { type NextRequest, NextResponse } from "next/server";
import { auth } from "@/server/auth";
import { safeDbExecute } from "@/server/db";
import { publicUserSelect } from "@/server/db/public-user-columns";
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
import { isAdmin } from "@/server/services/admin-service";

/**
 * The `users` columns this route may serialize into an admin's browser.
 *
 * `db.select()` with no argument means *every* column, and the users row
 * carries `password`, the bcrypt hash (LAC-5138). The admin drawer renders the
 * response through a `JsonViewer`, so every column selected here is displayed,
 * sits in the devtools network tab, and passes through anything in the
 * request path. The hash is displayed by nothing and needed by nobody, so it
 * is not selected.
 *
 * Built on {@link publicUserSelect} so the shared allowlist stays the floor;
 * the extras are the admin-only columns the drawer shows.
 */
const adminUserSelect = {
  ...publicUserSelect,
  emailVerified: users.emailVerified,
  emailVerifiedFlag: users.emailVerifiedFlag,
  githubUsername: users.githubUsername,
  role: users.role,
  bio: users.bio,
  theme: users.theme,
  // `metadata` is deliberately absent. `auth.config.ts` writes
  // `providers.github.accessToken` into that column on GitHub sign-in and
  // `github-token-service.ts` reads it back as the live token, so selecting
  // the raw column would hand the admin browser the same GitHub credential
  // this route stops serving out of `accounts` (LAC-8882). The drawer names
  // no field from it. If a future admin view needs something in there, parse
  // it server-side and return an allowlist of keys, never the raw string.
  vercelConnectionAttemptedAt: users.vercelConnectionAttemptedAt,
  createdAt: users.createdAt,
  updatedAt: users.updatedAt,
};

/**
 * The `accounts` columns this route may serialize.
 *
 * The omissions are the point: `access_token`, `refresh_token` and `id_token`
 * are live third-party OAuth credentials, replayable against Google, GitHub or
 * Discord by anyone who reads this response, and `password` / `session_state`
 * are Better Auth's equivalents. What an admin needs to see is which providers
 * are linked and when the grant expires.
 */
const adminAccountSelect = {
  userId: accounts.userId,
  type: accounts.type,
  provider: accounts.provider,
  providerAccountId: accounts.providerAccountId,
  expires_at: accounts.expires_at,
  token_type: accounts.token_type,
  scope: accounts.scope,
  accessTokenExpiresAt: accounts.accessTokenExpiresAt,
  refreshTokenExpiresAt: accounts.refreshTokenExpiresAt,
  createdAt: accounts.createdAt,
  updatedAt: accounts.updatedAt,
};

/**
 * The `api_key` columns this route may serialize.
 *
 * `apiKeys.key` is the API key itself, stored in the clear and accepted as a
 * bearer credential by `/api/v1`. It travelled in this response for the same
 * reason the hash did: nothing asked for it. The drawer shows a count and the
 * key metadata.
 */
const adminApiKeySelect = {
  id: apiKeys.id,
  userId: apiKeys.userId,
  projectId: apiKeys.projectId,
  name: apiKeys.name,
  description: apiKeys.description,
  expiresAt: apiKeys.expiresAt,
  lastUsedAt: apiKeys.lastUsedAt,
  createdAt: apiKeys.createdAt,
  updatedAt: apiKeys.updatedAt,
  deletedAt: apiKeys.deletedAt,
};

/**
 * GET /api/admin/users/[userId]
 *
 * Get complete user data for admin dashboard.
 * Includes all related records: accounts, payments, deployments, API keys, credits, etc.
 */
export async function GET(
  _request: NextRequest,
  { params }: { params: Promise<{ userId: string }> }
) {
  try {
    const session = await auth();
    if (!session?.user?.id) {
      return NextResponse.json({ error: "Authentication required" }, { status: 401 });
    }

    const adminStatus = await isAdmin({
      email: session.user.email,
      userId: session.user.id,
    });
    if (!adminStatus) {
      return NextResponse.json({ error: "Admin access required" }, { status: 403 });
    }

    const { userId } = await params;

    if (!userId) {
      return NextResponse.json({ error: "User ID is required" }, { status: 400 });
    }

    const emptyResult = {
      user: null,
      accounts: [],
      payments: [],
      deployments: [],
      apiKeys: [],
      credits: null,
      creditTransactions: [],
      teamMemberships: [],
    };

    const result = await safeDbExecute(async (db) => {
      const [
        user,
        userAccounts,
        userPayments,
        userDeployments,
        userApiKeys,
        userCreditsData,
        userCreditTransactions,
        userTeamMemberships,
      ] = await Promise.all([
        db
          .select(adminUserSelect)
          .from(users)
          .where(eq(users.id, userId))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db.select(adminAccountSelect).from(accounts).where(eq(accounts.userId, userId)),
        db.select().from(payments).where(eq(payments.userId, userId)),
        db.select().from(deployments).where(eq(deployments.userId, userId)),
        db.select(adminApiKeySelect).from(apiKeys).where(eq(apiKeys.userId, userId)),
        db
          .select()
          .from(userCredits)
          .where(eq(userCredits.userId, userId))
          .limit(1)
          .then((rows) => rows[0] ?? null),
        db.select().from(creditTransactions).where(eq(creditTransactions.userId, userId)),
        db.select().from(teamMembers).where(eq(teamMembers.userId, userId)),
      ]);

      return {
        user,
        accounts: userAccounts,
        payments: userPayments,
        deployments: userDeployments,
        apiKeys: userApiKeys,
        credits: userCreditsData,
        creditTransactions: userCreditTransactions,
        teamMemberships: userTeamMemberships,
      };
    }, emptyResult);

    return NextResponse.json(result);
  } catch (error) {
    console.error("Failed to fetch user data:", error);
    return NextResponse.json({ error: "Failed to fetch user data" }, { status: 500 });
  }
}
