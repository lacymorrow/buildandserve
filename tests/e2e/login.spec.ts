import { expect, test } from "@playwright/test";
import { hasCredentialsForm, login, STORAGE_STATE, TEST_USER } from "./fixtures";

test.describe("Login", () => {
  test("sign-in page loads", async ({ page }) => {
    const response = await page.goto("/sign-in");
    expect(response?.status()).toBe(200);

    // The form only renders when credentials auth is enabled (PAYLOAD_SECRET
    // or APP_SECRET). hasCredentialsForm() skips only when the env says it
    // is off, and throws when the env says on but the form is missing.
    const hasForm = await hasCredentialsForm(page);
    test.skip(
      !hasForm,
      "Credentials auth not enabled — set NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED"
    );

    // Heading copy is "Welcome" (see sign-in.tsx). Assert on the form
    // (the load-bearing UI) rather than the marketing wording.
    await expect(page.getByLabel(/email/i)).toBeVisible({ timeout: 15_000 });
  });

  /*
   * This spec used to assert `/(dashboard|app)/` here. Nothing in the app sends
   * a bare sign-in there: every path defaults to `routes.home` ("/"), the
   * credentials form passes `redirectTo: nextUrl ?? routes.home`, and
   * `signInWithOAuth` does the same. The assertion was written while credentials
   * login was broken (LAC-5021), so the real destination could not be observed
   * at the time. Asserting the default destination instead, and covering the
   * dashboard through the `next` round-trip below, which is the flow that
   * actually lands there. Whether a bare sign-in *should* land on the dashboard
   * is a product question, not something to settle inside a bug fix.
   */
  test("login with valid credentials leaves sign-in for the default destination", async ({
    page,
  }) => {
    // login() navigates to /sign-in itself and returns false only when the
    // form is absent. A form that rejects the sign-in throws, so a broken
    // login fails here instead of skipping.
    const loggedIn = await login(page, TEST_USER.email, TEST_USER.password);
    test.skip(!loggedIn, "Credentials auth not enabled");

    await expect(page).toHaveURL(/localhost:\d+\/$|\/$/, { timeout: 15000 });

    await page.context().storageState({ path: STORAGE_STATE });
  });

  /*
   * The `next` round-trip is what carries a user to a protected page after
   * sign-in, and it is what LAC-5021's acceptance criterion means by "reaches
   * the dashboard". It was dead until that fix: Auth.js v5 takes the
   * destination as `redirectTo`, the service passed v4's `callbackUrl`, and the
   * ignored option made Auth.js fall back to the `Referer`, which is /sign-in.
   */
  test("login honours the next param and reaches the dashboard", async ({ page }) => {
    await page.goto(`/sign-in?next=${encodeURIComponent("/dashboard")}`);
    await page.waitForLoadState("networkidle");

    const hasForm = await hasCredentialsForm(page);
    test.skip(!hasForm, "Credentials auth not enabled");

    await page.getByLabel("Email").fill(TEST_USER.email);
    await page.getByLabel("Password").fill(TEST_USER.password);
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15000 });
    await expect(page.locator("body")).not.toContainText(/sign in/i);
  });

  test("login with invalid credentials shows error", async ({ page }) => {
    await page.goto("/sign-in");

    const hasForm = await hasCredentialsForm(page);
    test.skip(!hasForm, "Credentials auth not enabled");

    await page.getByLabel("Email").fill("wrong@example.com");
    await page.getByLabel("Password").fill("wrongpassword");
    await page.getByRole("button", { name: /sign in/i }).click();

    await expect(page).toHaveURL(/\/sign-in/, { timeout: 10000 });

    const errorToast = page.locator('[data-sonner-toast][data-type="error"]');
    await expect(errorToast).toBeVisible({ timeout: 10000 });
  });

  test("authenticated user can access dashboard", async ({ page, context }) => {
    const loggedIn = await login(page, TEST_USER.email, TEST_USER.password);
    test.skip(!loggedIn, "Credentials auth not enabled");

    await page.goto("/dashboard");
    await expect(page).toHaveURL(/\/dashboard/, { timeout: 15000 });
    await expect(page.locator("body")).not.toContainText(/sign in/i);
  });
});
