import { beforeEach, describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => {
  const payload = {
    find: vi.fn(),
    findByID: vi.fn(),
    create: vi.fn(),
    update: vi.fn(),
    delete: vi.fn(),
    login: vi.fn(),
    forgotPassword: vi.fn(),
    resetPassword: vi.fn(),
    verifyEmail: vi.fn(),
  };
  return {
    payload,
    getPayloadClient: vi.fn(),
    envFlags: { NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED: false },
    ensureUserExists: vi.fn(),
    findUserByEmail: vi.fn(),
    findUsersByEmail: vi.fn(),
    signIn: vi.fn(),
    signOut: vi.fn(),
    dbDeleteWhere: vi.fn(),
    dbFindFirst: vi.fn(),
    dbUpdateWhere: vi.fn(),
    dbSet: vi.fn(),
  };
});

vi.mock("@/env", () => ({ env: mocks.envFlags }));

vi.mock("@/lib/payload/payload", () => ({
  getPayloadClient: mocks.getPayloadClient,
  payload: null,
}));

vi.mock("@/server/auth", () => ({
  signIn: mocks.signIn,
  signOut: mocks.signOut,
}));

vi.mock("@/server/services/user-service", () => ({
  userService: { ensureUserExists: mocks.ensureUserExists },
}));

vi.mock("@/server/services/user-identity", () => ({
  findUserByEmail: mocks.findUserByEmail,
  findUsersByEmail: mocks.findUsersByEmail,
}));

// `db.update()` re-applies dbSet's implementation on every call, so the chain
// survives the vi.resetAllMocks() in beforeEach. Relies on Vitest >=2 keeping
// the impl passed to vi.fn(impl) across mockReset.
vi.mock("@/server/db", () => ({
  db: {
    query: { users: { findFirst: mocks.dbFindFirst } },
    delete: vi.fn(() => ({ where: mocks.dbDeleteWhere })),
    update: vi.fn(() => ({
      set: mocks.dbSet.mockImplementation(() => ({ where: mocks.dbUpdateWhere })),
    })),
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

import { logger } from "@/lib/logger";
import { AuthService } from "@/server/services/auth-service";

const UUID_V4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const CREDENTIALS_MSG = "Invalid email or password.";
const AUTH_ERROR_MSG = "An error occurred while authenticating";

const withPayload = () => mocks.getPayloadClient.mockResolvedValue(mocks.payload);
const withoutPayload = () => mocks.getPayloadClient.mockResolvedValue(null);

describe("AuthService", () => {
  beforeEach(() => {
    vi.resetAllMocks();
    mocks.envFlags.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED = false;
    mocks.ensureUserExists.mockResolvedValue({});
    // No duplicate Shipkit rows for the email unless a test says so (LAC-5087 refuses those).
    mocks.findUsersByEmail.mockResolvedValue([]);
    mocks.dbDeleteWhere.mockResolvedValue(undefined);
    mocks.dbUpdateWhere.mockResolvedValue(undefined);
    withoutPayload();
  });

  describe("generateConsistentId", () => {
    it("returns a UUID v4 string", () => {
      expect(AuthService.generateConsistentId()).toMatch(UUID_V4);
    });

    it("generates a unique ID on each call", () => {
      expect(AuthService.generateConsistentId()).not.toBe(AuthService.generateConsistentId());
    });
  });

  describe("ensureUserSynchronized", () => {
    const user = { id: "u1", email: "a@example.com", name: null, image: null };

    it("creates the Payload user with the same id when Payload has none, then ensures the Shipkit row", async () => {
      withPayload();
      mocks.payload.findByID.mockRejectedValue(new Error("Not Found"));
      mocks.payload.create.mockResolvedValue({ id: "u1", email: user.email });

      const result = await AuthService.ensureUserSynchronized(user);

      expect(result).toEqual({ id: "u1", email: "a@example.com" });
      expect(mocks.payload.create).toHaveBeenCalledTimes(1);
      const arg = mocks.payload.create.mock.calls[0]?.[0];
      expect(arg.collection).toBe("users");
      expect(arg.data.id).toBe("u1");
      expect(arg.data.email).toBe("a@example.com");
      // throwaway random password, 16 bytes hex
      expect(arg.data.password).toMatch(/^[0-9a-f]{32}$/);
      // LAC-5082: a synced user is never a CMS admin
      expect(arg.data.role).toBe("user");
      // name falls back to email when null
      expect(mocks.ensureUserExists).toHaveBeenCalledWith({
        id: "u1",
        email: "a@example.com",
        name: "a@example.com",
        image: null,
      });
    });

    it("does not create a Payload user when one already exists", async () => {
      withPayload();
      mocks.payload.findByID.mockResolvedValue({ id: "u1", email: user.email });

      await AuthService.ensureUserSynchronized({ ...user, name: "Alice" });

      expect(mocks.payload.create).not.toHaveBeenCalled();
      expect(mocks.ensureUserExists).toHaveBeenCalledWith(
        expect.objectContaining({ name: "Alice" })
      );
    });

    it("skips Payload and still ensures the Shipkit row when Payload is unavailable", async () => {
      await AuthService.ensureUserSynchronized(user);

      expect(mocks.payload.create).not.toHaveBeenCalled();
      expect(mocks.ensureUserExists).toHaveBeenCalledTimes(1);
    });

    it("throws and cleans up both stores when Payload create fails", async () => {
      withPayload();
      mocks.payload.findByID.mockRejectedValue(new Error("Not Found"));
      mocks.payload.create.mockRejectedValue(new Error("boom"));

      await expect(AuthService.ensureUserSynchronized(user)).rejects.toThrow(
        "Failed to create user in Payload CMS"
      );

      expect(mocks.ensureUserExists).not.toHaveBeenCalled();
      expect(mocks.payload.delete).toHaveBeenCalledWith({ collection: "users", id: "u1" });
      expect(mocks.dbDeleteWhere).toHaveBeenCalledTimes(1);
    });

    it("cleans up and rethrows when the Shipkit insert fails after Payload create", async () => {
      withPayload();
      mocks.payload.findByID.mockRejectedValue(new Error("Not Found"));
      mocks.payload.create.mockResolvedValue({ id: "u1" });
      mocks.ensureUserExists.mockRejectedValue(new Error("db down"));

      await expect(AuthService.ensureUserSynchronized(user)).rejects.toThrow("db down");

      expect(mocks.payload.delete).toHaveBeenCalledWith({ collection: "users", id: "u1" });
    });
  });

  describe("cleanupPartialUserCreation", () => {
    it("swallows errors from both stores", async () => {
      withPayload();
      mocks.payload.delete.mockRejectedValue(new Error("gone"));
      mocks.dbDeleteWhere.mockRejectedValue(new Error("Record to delete not found"));

      await expect(AuthService.cleanupPartialUserCreation("u1")).resolves.toBeUndefined();
    });
  });

  describe("updateUserSynchronized", () => {
    it("updates email in Payload and all provided fields in Shipkit", async () => {
      withPayload();
      mocks.payload.update.mockResolvedValue({});

      const result = await AuthService.updateUserSynchronized("u1", {
        email: "new@example.com",
        name: "New",
      });

      expect(result).toEqual({ id: "u1", email: "new@example.com" });
      expect(mocks.payload.update).toHaveBeenCalledWith({
        collection: "users",
        id: "u1",
        data: { email: "new@example.com" },
      });
      expect(mocks.dbSet).toHaveBeenCalledWith(
        expect.objectContaining({
          email: "new@example.com",
          name: "New",
          updatedAt: expect.any(Date),
        })
      );
    });

    it("does not touch Payload when only name changes", async () => {
      withPayload();
      await AuthService.updateUserSynchronized("u1", { name: "Only Name" });
      expect(mocks.payload.update).not.toHaveBeenCalled();
      expect(mocks.dbSet).toHaveBeenCalledTimes(1);
    });

    it("tolerates a Payload update failure but still updates Shipkit", async () => {
      withPayload();
      mocks.payload.update.mockRejectedValue(new Error("payload down"));

      await expect(
        AuthService.updateUserSynchronized("u1", { email: "x@example.com" })
      ).resolves.toEqual({
        id: "u1",
        email: "x@example.com",
      });
      expect(mocks.dbUpdateWhere).toHaveBeenCalledTimes(1);
    });

    it("throws when the Shipkit update fails", async () => {
      mocks.dbUpdateWhere.mockRejectedValue(new Error("db"));
      await expect(AuthService.updateUserSynchronized("u1", { name: "N" })).rejects.toThrow(
        "Failed to update user in Shipkit database"
      );
    });
  });

  describe("deleteUserSynchronized", () => {
    it("deletes from Payload and does not force-delete when Shipkit already cascaded", async () => {
      withPayload();
      mocks.dbFindFirst.mockResolvedValue(undefined);

      await AuthService.deleteUserSynchronized("u1");

      expect(mocks.payload.delete).toHaveBeenCalledWith({ collection: "users", id: "u1" });
      expect(mocks.dbDeleteWhere).not.toHaveBeenCalled();
    });

    it("force-deletes the Shipkit row when it survives the Payload delete", async () => {
      withPayload();
      mocks.dbFindFirst.mockResolvedValue({ id: "u1" });

      await AuthService.deleteUserSynchronized("u1");

      expect(mocks.dbDeleteWhere).toHaveBeenCalledTimes(1);
    });

    it("continues to the Shipkit check when the Payload delete throws", async () => {
      withPayload();
      mocks.payload.delete.mockRejectedValue(new Error("nope"));
      mocks.dbFindFirst.mockResolvedValue({ id: "u1" });

      await AuthService.deleteUserSynchronized("u1");

      expect(mocks.dbDeleteWhere).toHaveBeenCalledTimes(1);
    });
  });

  describe("validateCredentials", () => {
    const good = { email: "user@example.com", password: "password123" };

    it("throws CREDENTIALS when schema validation fails", async () => {
      await expect(
        AuthService.validateCredentials({ email: "not-an-email", password: "" })
      ).rejects.toThrow(CREDENTIALS_MSG);
    });

    it("throws CREDENTIALS for non-object credentials", async () => {
      await expect(AuthService.validateCredentials(null)).rejects.toThrow(CREDENTIALS_MSG);
    });

    it("throws CREDENTIALS for a missing password", async () => {
      await expect(AuthService.validateCredentials({ email: "user@example.com" })).rejects.toThrow(
        CREDENTIALS_MSG
      );
    });

    it("rejects passwords shorter than 4 characters before touching Payload", async () => {
      withPayload();
      await expect(
        AuthService.validateCredentials({ email: good.email, password: "abc" })
      ).rejects.toThrow(CREDENTIALS_MSG);
      expect(mocks.payload.find).not.toHaveBeenCalled();
    });

    it("throws AUTH_ERROR when Payload is not initialized", async () => {
      await expect(AuthService.validateCredentials(good)).rejects.toThrow(AUTH_ERROR_MSG);
    });

    // There is no existence pre-check any more (LAC-4776 part 3). `payload.login`
    // is reached for every email, so the unknown-email path still pays for a
    // password comparison and is not measurably faster than a wrong password.
    it("throws CREDENTIALS for an unknown email without short-circuiting ahead of payload.login", async () => {
      withPayload();
      mocks.payload.login.mockRejectedValue(new Error("no such user"));

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(CREDENTIALS_MSG);
      expect(mocks.payload.login).toHaveBeenCalledTimes(1);
      expect(mocks.payload.find).not.toHaveBeenCalled();
    });

    it("logs the real cause when login fails, while still reporting only CREDENTIALS", async () => {
      withPayload();
      const cause = new Error("Client network socket disconnected before secure TLS connection");
      mocks.payload.login.mockRejectedValue(cause);

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(CREDENTIALS_MSG);
      expect(logger.error).toHaveBeenCalledWith(
        "Credentials login failed",
        expect.objectContaining({ email: good.email, error: cause })
      );
    });

    // LAC-5021 traced a dead database to "Invalid email or password." because the
    // catch around payload.login also covered the Shipkit sync that follows it.
    it("maps a post-login sync failure to AUTH_ERROR, not CREDENTIALS", async () => {
      withPayload();
      mocks.payload.login.mockResolvedValue({ user: { id: 1, email: good.email }, token: "t" });
      mocks.ensureUserExists.mockRejectedValue(new Error("ECONNRESET"));

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(AUTH_ERROR_MSG);
    });

    it("throws CREDENTIALS when Payload login rejects (wrong password)", async () => {
      withPayload();
      mocks.payload.login.mockRejectedValue(new Error("bad password"));

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(CREDENTIALS_MSG);
      expect(mocks.ensureUserExists).not.toHaveBeenCalled();
    });

    it("throws CREDENTIALS when login returns no user", async () => {
      withPayload();
      mocks.payload.login.mockResolvedValue({});

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(CREDENTIALS_MSG);
    });

    it("returns the Shipkit account id, not Payload's, and syncs the row on success", async () => {
      withPayload();
      mocks.payload.login.mockResolvedValue({ user: { id: 7, email: good.email }, token: "jwt" });
      mocks.findUsersByEmail.mockResolvedValue([{ id: "shipkit-7" }]);
      mocks.ensureUserExists.mockResolvedValue({ id: "shipkit-7", email: good.email });

      const user = await AuthService.validateCredentials(good);

      // `id` is the Shipkit account's, not Payload's 7. Returning Payload's id
      // put a foreign id into the session and, via `ensureUserExists`, minted
      // `shipkit_user` rows keyed on it (LAC-5087).
      expect(user).toEqual({
        id: "shipkit-7",
        name: good.email,
        email: good.email,
        emailVerified: null,
        image: null,
        payloadToken: "jwt",
      });
      // Exactly two keys, and the id is a fresh uuid rather than Payload's 7.
      //
      // `ensureUserExists` writes any defined `name` or `image` onto the row it
      // finds, and the only values this call site has are the email address and
      // `null`, so passing them rewrote `users.name` to the email and cleared
      // the avatar on every sign-in. Harmless until this branch keyed the
      // update on the row instead of on `authUser.id`, which armed it.
      //
      // The id is only read on the create branch, and offering Payload's id
      // there is the provenance of the production rows "1" and "2" (LAC-5087).
      // Nothing correlates the two tables by id, so it is a uuid now.
      expect(mocks.ensureUserExists).toHaveBeenCalledWith({
        id: expect.stringMatching(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/),
        email: good.email,
      });
      expect(mocks.ensureUserExists).not.toHaveBeenCalledWith(expect.objectContaining({ id: "7" }));
    });

    it("refuses to sign in when the email matches more than one Shipkit account", async () => {
      // Four emails on production have duplicate rows (LAC-5087). Nothing in a
      // Payload login says which of them it should authenticate as, and the row
      // chosen would carry that account's payments, teams and files.
      withPayload();
      mocks.payload.login.mockResolvedValue({ user: { id: 7, email: good.email }, token: "jwt" });
      mocks.findUsersByEmail.mockResolvedValue([{ id: "row-a" }, { id: "row-b" }]);

      await expect(AuthService.validateCredentials(good)).rejects.toThrow(CREDENTIALS_MSG);
      expect(mocks.ensureUserExists).not.toHaveBeenCalled();
    });
  });

  describe("signInWithCredentials / signUpWithCredentials", () => {
    it("signUp throws when Payload is unavailable", async () => {
      await expect(
        AuthService.signUpWithCredentials({ email: "a@example.com", password: "password123" })
      ).rejects.toThrow("Authentication service unavailable");
    });

    it("signUp rejects an email that already exists in Payload and creates nothing", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "x" }] });

      await expect(
        AuthService.signUpWithCredentials({ email: "a@example.com", password: "password123" })
      ).rejects.toThrow("User already exists with this email");
      expect(mocks.payload.create).not.toHaveBeenCalled();
    });

    it("signUp (no redirect) creates in both stores with the same generated id and signs in", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });
      mocks.payload.create.mockImplementation(async ({ data }) => ({
        id: data.id,
        email: data.email,
      }));
      mocks.signIn.mockResolvedValue({ ok: true, url: "/dash" });

      const result = await AuthService.signUpWithCredentials({
        email: "a@example.com",
        password: "password123",
        redirect: false,
      });

      const createdId = mocks.payload.create.mock.calls[0]?.[0].data.id;
      expect(createdId).toMatch(UUID_V4);
      // LAC-5082: registration must not hand out a /cms login
      expect(mocks.payload.create.mock.calls[0]?.[0].data.role).toBe("user");
      expect(mocks.ensureUserExists).toHaveBeenCalledWith(
        expect.objectContaining({ id: createdId })
      );
      expect(mocks.signIn).toHaveBeenCalledWith(
        "credentials",
        expect.objectContaining({ email: "a@example.com", redirect: false })
      );
      expect(result).toEqual({ ok: true, user: { id: createdId, email: "a@example.com" } });
    });

    /*
     * This used to mock `signIn` as resolving `{ ok: false, error: "nope" }`
     * and assert that shape came back out. Auth.js v5 never produces it on the
     * server-action path: a refusal throws an AuthError and a success resolves
     * to a plain destination string. The old assertion documented a contract
     * that cannot occur, which is part of how the LAC-5021 class survived in
     * two services at once. The real contract is that the throw propagates.
     */
    it("signUp (no redirect) propagates a sign-in failure after creation", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });
      mocks.payload.create.mockResolvedValue({ id: "i", email: "a@example.com" });
      mocks.signIn.mockRejectedValue(new Error("nope"));

      await expect(
        AuthService.signUpWithCredentials({
          email: "a@example.com",
          password: "password123",
          redirect: false,
        })
      ).rejects.toThrow("nope");
    });

    it("signUp throws when Payload create returns nothing", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });
      mocks.payload.create.mockResolvedValue(null);

      await expect(
        AuthService.signUpWithCredentials({ email: "a@example.com", password: "password123" })
      ).rejects.toThrow("Failed to create Payload CMS user");
    });

    it("signIn (no redirect) rejects malformed credentials without calling NextAuth", async () => {
      await expect(
        AuthService.signInWithCredentials({ email: "bad", password: "x", redirect: false })
      ).rejects.toThrow(CREDENTIALS_MSG);
      expect(mocks.signIn).not.toHaveBeenCalled();
    });

    /*
     * Regression cover for the LAC-5021 root cause QA caught on LAC-5023.
     *
     * Auth.js v4 named this option `callbackUrl`; v5 named it `redirectTo` and
     * spreads anything else into the POST body, then computes
     * `callbackUrl = redirectTo ?? headers.get("Referer") ?? "/"` and lets that
     * win (`next-auth/lib/actions.js`). Passing the v4 name therefore sent every
     * user back to whatever page they submitted from, which for /sign-in meant
     * signing in and landing on /sign-in again. The option name is the contract.
     */
    const signInOptions = () => mocks.signIn.mock.calls[0]?.[1] ?? {};

    it("signIn passes the destination as redirectTo, never as callbackUrl", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "1", email: "a@example.com" }] });
      mocks.payload.login.mockResolvedValue({
        user: { id: "1", email: "a@example.com" },
        token: "t",
      });
      mocks.signIn.mockResolvedValue("http://localhost:3000/dashboard");

      const result = await AuthService.signInWithCredentials({
        email: "a@example.com",
        password: "password123",
        redirect: false,
        redirectTo: "/dashboard",
      });

      expect(signInOptions()).toMatchObject({ redirectTo: "/dashboard" });
      expect(signInOptions()).not.toHaveProperty("callbackUrl");
      // And the string Auth.js returns is the destination, not an object to
      // read `.url` off. Reading `.url` yielded undefined and fell back home.
      expect(result).toEqual({ ok: true, url: "http://localhost:3000/dashboard" });
    });

    it("signIn uses redirectTo on the redirecting path too", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "1", email: "a@example.com" }] });
      mocks.payload.login.mockResolvedValue({
        user: { id: "1", email: "a@example.com" },
        token: "t",
      });

      await AuthService.signInWithCredentials({
        email: "a@example.com",
        password: "password123",
        redirect: true,
        redirectTo: "/dashboard",
      });

      expect(signInOptions()).toMatchObject({ redirect: true, redirectTo: "/dashboard" });
      expect(signInOptions()).not.toHaveProperty("callbackUrl");
    });
  });

  describe("forgotPassword", () => {
    it("throws when Payload is not initialized", async () => {
      await expect(AuthService.forgotPassword("user@example.com")).rejects.toThrow(
        "Authentication service unavailable"
      );
    });

    it("returns ok without sending mail for an unknown email (anti-enumeration)", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });

      await expect(AuthService.forgotPassword("ghost@example.com")).resolves.toEqual({ ok: true });
      expect(mocks.payload.forgotPassword).not.toHaveBeenCalled();
    });

    it("asks Payload to send the reset mail for a known email", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.forgotPassword.mockResolvedValue("token");

      await expect(AuthService.forgotPassword("u@example.com")).resolves.toEqual({ ok: true });
      expect(mocks.payload.forgotPassword).toHaveBeenCalledWith({
        collection: "users",
        data: { email: "u@example.com" },
      });
    });

    // LAC-4776 part 1. A send failure only reaches this branch when the account
    // exists, so reporting it to the caller is a direct existence oracle.
    it("returns ok:true when the reset mail fails to send, so a transport failure cannot probe existence", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.forgotPassword.mockRejectedValue(new Error("SMTP 554 relay denied"));

      await expect(AuthService.forgotPassword("u@example.com")).resolves.toEqual({ ok: true });
    });

    it("still records a failed send server-side", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      const cause = new Error("SMTP 554 relay denied");
      mocks.payload.forgotPassword.mockRejectedValue(cause);

      await AuthService.forgotPassword("u@example.com");

      expect(logger.error).toHaveBeenCalledWith(expect.stringContaining("reset email"), cause);
    });

    // LAC-4776 part 2. Different log levels for the two branches make the log
    // itself an existence oracle, and the address is unauthenticated input.
    it("logs both branches at the same level and never writes the address", async () => {
      withPayload();

      mocks.payload.find.mockResolvedValue({ docs: [] });
      await AuthService.forgotPassword("ghost@example.com");

      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.forgotPassword.mockResolvedValue("token");
      await AuthService.forgotPassword("real@example.com");

      expect(logger.warn).not.toHaveBeenCalled();
      const logged = JSON.stringify(vi.mocked(logger.debug).mock.calls);
      expect(logged).not.toContain("ghost@example.com");
      expect(logged).not.toContain("real@example.com");
    });
  });

  describe("resetPassword", () => {
    it("throws when Payload is not initialized", async () => {
      await expect(AuthService.resetPassword("t", "newpass")).rejects.toThrow(
        "Authentication service unavailable"
      );
    });

    it("passes token and password to Payload with overrideAccess", async () => {
      withPayload();
      mocks.payload.resetPassword.mockResolvedValue({});

      await expect(AuthService.resetPassword("tok", "newpass")).resolves.toEqual({ ok: true });
      expect(mocks.payload.resetPassword).toHaveBeenCalledWith({
        collection: "users",
        data: { token: "tok", password: "newpass" },
        overrideAccess: true,
      });
    });

    it("propagates an invalid-token error", async () => {
      withPayload();
      mocks.payload.resetPassword.mockRejectedValue(
        new Error("Token is either invalid or has expired.")
      );
      await expect(AuthService.resetPassword("bad", "newpass")).rejects.toThrow(
        "invalid or has expired"
      );
    });
  });

  describe("verifyEmail", () => {
    it("returns ok:false when the Payload feature flag is off", async () => {
      const result = await AuthService.verifyEmail("tok");
      expect(result).toEqual({ ok: false, message: "Email verification not available" });
      expect(mocks.getPayloadClient).not.toHaveBeenCalled();
    });

    it("returns ok:false when the flag is on but Payload is unavailable", async () => {
      mocks.envFlags.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED = true;
      expect(await AuthService.verifyEmail("tok")).toEqual({
        ok: false,
        message: "Payload not available",
      });
    });

    it("returns ok:true when Payload accepts the token", async () => {
      mocks.envFlags.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED = true;
      withPayload();
      mocks.payload.verifyEmail.mockResolvedValue(true);

      expect(await AuthService.verifyEmail("tok")).toEqual({
        ok: true,
        message: "Email verified successfully",
      });
      expect(mocks.payload.verifyEmail).toHaveBeenCalledWith({ collection: "users", token: "tok" });
    });

    it("returns ok:false instead of throwing when Payload rejects the token", async () => {
      mocks.envFlags.NEXT_PUBLIC_FEATURE_PAYLOAD_ENABLED = true;
      withPayload();
      mocks.payload.verifyEmail.mockRejectedValue(new Error("bad token"));

      expect(await AuthService.verifyEmail("tok")).toEqual({
        ok: false,
        message: "Failed to verify email",
      });
    });
  });

  describe("deleteUserAccount", () => {
    it("returns 'User not found' without calling Payload when the row is missing", async () => {
      withPayload();
      mocks.dbFindFirst.mockResolvedValue(undefined);

      expect(await AuthService.deleteUserAccount("u1")).toEqual({
        ok: false,
        message: "User not found",
      });
      expect(mocks.payload.delete).not.toHaveBeenCalled();
    });

    // LAC-4776 part 4a. The Payload record holds the credentials. Reporting
    // success while it survives tells the user their account is gone when it is
    // still signable-in, and userService.ensureUserExists would recreate the
    // Shipkit row on the next login.
    it("reports failure and keeps the Shipkit row when the Payload delete fails", async () => {
      withPayload();
      mocks.dbFindFirst.mockResolvedValue({ id: "u1" });
      mocks.payload.delete.mockRejectedValue(new Error("payload"));

      expect(await AuthService.deleteUserAccount("u1")).toEqual({
        ok: false,
        message: "Failed to delete user account",
      });
      expect(mocks.dbDeleteWhere).not.toHaveBeenCalled();
    });

    it("deletes from both stores when Payload succeeds", async () => {
      withPayload();
      mocks.dbFindFirst.mockResolvedValue({ id: "u1" });
      mocks.payload.delete.mockResolvedValue({ id: "u1" });

      expect(await AuthService.deleteUserAccount("u1")).toEqual({
        ok: true,
        message: "Account deleted successfully",
      });
      expect(mocks.dbDeleteWhere).toHaveBeenCalledTimes(1);
    });

    it("returns a generic failure when the Shipkit delete throws", async () => {
      mocks.dbFindFirst.mockResolvedValue({ id: "u1" });
      mocks.dbDeleteWhere.mockRejectedValue(new Error("fk"));

      expect(await AuthService.deleteUserAccount("u1")).toEqual({
        ok: false,
        message: "Failed to delete user account",
      });
    });
  });

  describe("signInViaCMS", () => {
    it("returns 'Authentication not available' without Payload", async () => {
      expect(await AuthService.signInViaCMS("a@example.com", "pw")).toEqual({
        error: "Authentication not available",
      });
    });

    it("returns the same 'Invalid credentials' for unknown email and wrong password", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValueOnce({ docs: [] });
      const unknown = await AuthService.signInViaCMS("a@example.com", "pw");

      mocks.payload.find.mockResolvedValueOnce({ docs: [{ id: "u1" }] });
      mocks.payload.login.mockRejectedValueOnce(new Error("bad"));
      const wrong = await AuthService.signInViaCMS("a@example.com", "pw");

      expect(unknown).toEqual({ error: "Invalid credentials" });
      expect(wrong).toEqual(unknown);
    });

    it("returns the user with token and syncs Shipkit on success", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.login.mockResolvedValue({
        user: { id: 3, email: "a@example.com" },
        token: "jwt",
      });

      const result = await AuthService.signInViaCMS("a@example.com", "pw");

      expect(result.user).toEqual({
        id: "3",
        name: "a@example.com",
        email: "a@example.com",
        token: "jwt",
      });
      expect(mocks.ensureUserExists).toHaveBeenCalledTimes(1);
    });

    it("rejects a login result that lacks a token", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.login.mockResolvedValue({ user: { id: 1, email: "a@example.com" } });

      expect(await AuthService.signInViaCMS("a@example.com", "pw")).toEqual({
        error: "Invalid credentials",
      });
    });
  });

  describe("createUserViaCMS", () => {
    const input = { email: "n@example.com", password: "password123", name: "N" };

    it("returns an error without Payload", async () => {
      expect(await AuthService.createUserViaCMS(input)).toEqual({ error: "Payload not available" });
    });

    it("refuses a duplicate email", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "x" }] });

      expect(await AuthService.createUserViaCMS(input)).toEqual({
        error: "User with this email already exists",
      });
      expect(mocks.payload.create).not.toHaveBeenCalled();
    });

    it("creates the Payload user and the Shipkit row with a shared id", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });
      mocks.payload.create.mockImplementation(async ({ data }) => ({
        id: data.id,
        email: data.email,
      }));

      const result = await AuthService.createUserViaCMS(input);

      const id = mocks.payload.create.mock.calls[0]?.[0].data.id;
      expect(id).toMatch(UUID_V4);
      // LAC-5082: registration must not hand out a /cms login
      expect(mocks.payload.create.mock.calls[0]?.[0].data.role).toBe("user");
      expect(result.user).toEqual({ id, email: input.email });
      expect(mocks.ensureUserExists).toHaveBeenCalledWith({
        id,
        email: input.email,
        name: "N",
        image: null,
      });
    });

    it("returns a generic error when the Shipkit insert fails", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });
      mocks.payload.create.mockResolvedValue({ id: "i", email: input.email });
      mocks.ensureUserExists.mockRejectedValue(new Error("db"));

      expect(await AuthService.createUserViaCMS(input)).toEqual({ error: "Failed to create user" });
    });
  });

  describe("forgotPasswordViaCMS", () => {
    // LAC-4776 part 4b. `ok` already matched on both branches; the `message` did
    // not, so surfacing it anywhere was a direct oracle. Both branches now return
    // byte-identical text.
    it("returns ok:true for an unknown email without sending mail", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [] });

      const result = await AuthService.forgotPasswordViaCMS("ghost@example.com");
      expect(result).toEqual({
        ok: true,
        message: "Password reset email sent if account exists",
      });
      expect(mocks.payload.forgotPassword).not.toHaveBeenCalled();
    });

    it("returns an identical response for a known email", async () => {
      withPayload();
      mocks.payload.find.mockResolvedValue({ docs: [{ id: "u1" }] });
      mocks.payload.forgotPassword.mockResolvedValue("token");

      const known = await AuthService.forgotPasswordViaCMS("real@example.com");

      expect(known).toEqual({
        ok: true,
        message: "Password reset email sent if account exists",
      });
      expect(mocks.payload.forgotPassword).toHaveBeenCalledTimes(1);
    });

    it("returns a generic failure when Payload throws", async () => {
      withPayload();
      mocks.payload.find.mockRejectedValue(new Error("boom"));
      expect(await AuthService.forgotPasswordViaCMS("a@example.com")).toEqual({
        ok: false,
        message: "An error occurred",
      });
    });
  });
});
