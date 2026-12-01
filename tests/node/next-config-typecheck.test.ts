import { describe, expect, it } from "vitest";

/**
 * `typescript.ignoreBuildErrors: true` lets `next build` finish green while the
 * project has type errors, so a broken type ships to production and every
 * downstream fork inherits the same blind spot. The flag was removed in
 * LAC-2368; this test is what keeps it removed.
 *
 * It asserts on the *exported* config, after every plugin wrapper, because
 * that object is what Next.js actually reads. `eslint.ignoreDuringBuilds` is
 * checked alongside it for the same reason.
 */
describe("next.config.ts build-error gates", () => {
  it("does not disable type checking during the build", async () => {
    const config = (await import("../../next.config")).default;

    expect(config.typescript?.ignoreBuildErrors).not.toBe(true);
  });

  it("does not disable linting during the build", async () => {
    const config = (await import("../../next.config")).default;

    expect(config.eslint?.ignoreDuringBuilds).not.toBe(true);
  });
});
