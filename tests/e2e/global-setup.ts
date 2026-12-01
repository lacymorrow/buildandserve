/**
 * Playwright globalSetup: boot a Postgres testcontainer, push the
 * Drizzle schema via the CLI, and stash the connection URL in
 * process.env so the webServer (`next start` in CI, `bun dev` locally)
 * inherits it.
 *
 * Reuses the helpers from tests/helpers/test-db.ts.
 */

import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { startTestDb } from "../helpers/test-db";
import { credentialsAuthEnabled, TEST_USER } from "./fixtures";

const __dirname = path.dirname(fileURLToPath(import.meta.url));

function ensureDockerHost() {
  if (process.env.DOCKER_HOST) return;
  const candidates = [
    `${homedir()}/.docker/run/docker.sock`,
    "/var/run/docker.sock",
    `${homedir()}/.colima/default/docker.sock`,
  ];
  const found = candidates.find((p) => existsSync(p));
  if (found) {
    process.env.DOCKER_HOST = `unix://${found}`;
  }
}

const LOCAL_HOSTS = new Set(["localhost", "127.0.0.1", "::1", "[::1]", "host.docker.internal"]);

/**
 * Seeding creates a known-password user (and resets its password if it
 * exists), so refuse any database that is not local unless the caller opts in.
 */
function assertSafeToSeed() {
  if (process.env.E2E_ALLOW_REMOTE_SEED === "1") return;
  let host = "";
  try {
    host = new URL(process.env.DATABASE_URL ?? "").hostname;
  } catch {
    // Unparseable or missing URL falls through to the refusal below.
  }
  if (!LOCAL_HOSTS.has(host)) {
    throw new Error(
      `[e2e] Refusing to seed ${TEST_USER.email} into non-local database host "${host || "unknown"}". ` +
        "Point DATABASE_URL at a local Postgres, or set E2E_ALLOW_REMOTE_SEED=1 to accept the risk."
    );
  }
}

/**
 * Seed TEST_USER into Payload so the login-flow specs exercise real
 * sign-in instead of skipping. Runs in a subprocess (same pattern as
 * db:seed) so Payload's module state never leaks into this process.
 */
function seedTestUser(): Promise<void> {
  return new Promise((resolve, reject) => {
    const proc = spawn("bunx", ["tsx", "scripts/e2e-seed-user.ts"], {
      cwd: path.join(__dirname, "../.."),
      env: {
        ...process.env,
        E2E_TEST_EMAIL: TEST_USER.email,
        E2E_TEST_PASSWORD: TEST_USER.password,
      },
      stdio: "inherit",
    });
    proc.once("error", reject);
    proc.once("close", (code) => {
      if (code === 0) resolve();
      else reject(new Error(`e2e-seed-user exited ${code}`));
    });
  });
}

async function globalSetup() {
  if (process.env.E2E_SKIP_DB_SETUP === "1") {
    console.log("[e2e] E2E_SKIP_DB_SETUP=1 → trusting external DATABASE_URL");
  } else {
    ensureDockerHost();
    const { url } = await startTestDb();
    process.env.DATABASE_URL = url;
    console.log(`[e2e] Testcontainers Postgres ready at ${url}`);
  }

  if (credentialsAuthEnabled()) {
    assertSafeToSeed();
    console.log("[e2e] Payload secret present → seeding credentials-auth test user");
    await seedTestUser();
  } else {
    console.log(
      "[e2e] No PAYLOAD_SECRET/APP_SECRET → credentials auth disabled, login specs will skip"
    );
  }
}

export default globalSetup;
