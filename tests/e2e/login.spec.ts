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

  test("login with valid credentials redirects to dashboard", async ({ page }) => {
    // login() navigates to /sign-in itself and returns false only when the
    // form is absent. A form that rejects the sign-in throws, so a broken
    // login fails here instead of skipping.
    const loggedIn = await login(page, TEST_USER.email, TEST_USER.password);
    test.skip(!loggedIn, "Credentials auth not enabled");

    await expect(page).toHaveURL(/\/(dashboard|app)/, { timeout: 15000 });

    await page.context().storageState({ path: STORAGE_STATE });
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
