import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { Page } from "@playwright/test";
import { expect } from "@playwright/test";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

export const TEST_USER = {
  email: "test@shipkit.io",
  password: "shipkit",
};

export const STORAGE_STATE = path.join(__dirname, "../../test-results/.auth/user.json");

/**
 * Check if the storage state file contains real auth cookies (i.e. setup succeeded).
 */
export function isAuthenticated(): boolean {
  try {
    const data = JSON.parse(fs.readFileSync(STORAGE_STATE, "utf-8"));
    return data.cookies && data.cookies.length > 0;
  } catch {
    return false;
  }
}

/**
 * Whether the environment says credentials auth (email/password) is on.
 * Mirrors the PAYLOAD_ENABLED / AUTH_CREDENTIALS_ENABLED detection in
 * src/config/features-config.ts. This is the expectation; the rendered
 * page is the observation.
 */
export function credentialsAuthEnabled(): boolean {
  const hasSecret = !!(process.env.PAYLOAD_SECRET || process.env.APP_SECRET);
  const disabled =
    process.env.DISABLE_PAYLOAD === "true" || process.env.DISABLE_AUTH_CREDENTIALS === "true";
  return hasSecret && !disabled;
}

/**
 * Check if the credentials form (email/password) is available on the sign-in page.
 * Returns false only when the environment also says credentials auth is off
 * (a legitimate skip). If the environment says it is on and the form is
 * missing, this throws: expectation and observation disagree, which is a defect.
 */
export async function hasCredentialsForm(page: Page): Promise<boolean> {
  const emailField = page.getByLabel("Email");
  try {
    await emailField.waitFor({ state: "visible", timeout: 10000 });
    return true;
  } catch (error) {
    if (credentialsAuthEnabled()) {
      throw new Error(
        "Credentials auth is enabled by the environment (PAYLOAD_SECRET/APP_SECRET set) " +
          `but the email field is not visible at ${page.url()}.`,
        { cause: error }
      );
    }
    return false;
  }
}

/**
 * Login helper: navigates to /sign-in, fills credentials, and waits for redirect.
 * Returns true if login succeeded, false ONLY if the credentials form isn't
 * rendered (feature off). If the form is there and sign-in does not navigate
 * away, this throws: that is a failure, never a skip.
 */
export async function login(page: Page, email: string, password: string): Promise<boolean> {
  await page.goto("/sign-in");

  // Wait for page to settle
  await page.waitForLoadState("networkidle");

  const hasForm = await hasCredentialsForm(page);
  if (!hasForm) {
    console.warn(
      "Credentials form not found on /sign-in. " +
        "Ensure NEXT_PUBLIC_FEATURE_AUTH_CREDENTIALS_ENABLED is true " +
        "(requires DATABASE_URL + PAYLOAD_SECRET)."
    );
    return false;
  }

  await page.getByLabel("Email").fill(email);
  await page.getByLabel("Password").fill(password);
  await page.getByRole("button", { name: /sign in/i }).click();

  // Wait for navigation away from sign-in
  try {
    await expect(page).not.toHaveURL(/\/sign-in/, { timeout: 15000 });
  } catch (error) {
    throw new Error(
      `Credentials sign-in for ${email} did not leave /sign-in (still at ${page.url()}). ` +
        "The form is enabled, so this is a real login failure.",
      { cause: error }
    );
  }
  return true;
}

export const TEST_PROJECT_PREFIX = "e2e-test";

export function generateProjectName(): string {
  return `${TEST_PROJECT_PREFIX}-${Date.now()}`;
}
