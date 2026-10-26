import { afterEach, describe, expect, it, vi } from "vitest";

import {
  isLiveEntitlementOnly,
  isTestModeOrder,
  orderGrantsEntitlement,
  paymentMetadataGrantsEntitlement,
} from "@/lib/payments/test-mode";

/**
 * The test-mode policy itself, with no database or provider in the way.
 *
 * Two properties matter and both are asserted in production and in dev:
 * a truthy `test_mode` never grants on production, and an absent `test_mode`
 * always grants. The second is what keeps Stripe, Polar, admin imports and
 * every pre-LAC-4890 row working.
 */

afterEach(() => {
  vi.unstubAllEnvs();
});

describe("isLiveEntitlementOnly", () => {
  it("is on in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(isLiveEntitlementOnly()).toBe(true);
  });

  it.each(["development", "test"])("is off in %s", (nodeEnv) => {
    vi.stubEnv("NODE_ENV", nodeEnv);
    expect(isLiveEntitlementOnly()).toBe(false);
  });
});

describe("isTestModeOrder", () => {
  it("is true only for an explicit boolean true", () => {
    expect(isTestModeOrder({ test_mode: true })).toBe(true);
  });

  // A string "true" is what a query string would carry. It is not what the
  // verified webhook writes, and treating it as test mode would let a
  // malformed row silently lose entitlement.
  it.each([
    ["absent", {}],
    ["false", { test_mode: false }],
    ["the string true", { test_mode: "true" }],
    ["null", { test_mode: null }],
    ["undefined", { test_mode: undefined }],
  ])("is false when test_mode is %s", (_label, attributes) => {
    expect(isTestModeOrder(attributes)).toBe(false);
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", "test_mode"],
    ["a number", 1],
  ])("is false for %s instead of an object", (_label, attributes) => {
    expect(isTestModeOrder(attributes)).toBe(false);
  });
});

describe("orderGrantsEntitlement", () => {
  it("refuses a test-mode order in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(orderGrantsEntitlement({ test_mode: true, status: "paid" })).toBe(false);
  });

  it("allows a test-mode order outside production", () => {
    vi.stubEnv("NODE_ENV", "development");
    expect(orderGrantsEntitlement({ test_mode: true, status: "paid" })).toBe(true);
  });

  it("allows a live order in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(orderGrantsEntitlement({ test_mode: false, status: "paid" })).toBe(true);
  });

  it("allows an order with no test_mode key in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(orderGrantsEntitlement({ status: "paid" })).toBe(true);
  });
});

describe("paymentMetadataGrantsEntitlement", () => {
  it("refuses a row whose metadata records test mode, in production", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(paymentMetadataGrantsEntitlement({ test_mode: true, variant_id: "1" })).toBe(false);
  });

  // custom_data is copied verbatim from the checkout query string. A buyer who
  // plants test_mode in there must not be able to flip the row's own flag, and
  // equally must not be able to fake a test row into looking live.
  it("ignores test_mode nested inside buyer-supplied custom_data", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(
      paymentMetadataGrantsEntitlement({ test_mode: true, custom_data: { test_mode: false } })
    ).toBe(false);
    expect(
      paymentMetadataGrantsEntitlement({ custom_data: { test_mode: true }, variant_id: "1" })
    ).toBe(true);
  });

  it("allows a legacy row with no recorded test_mode", () => {
    vi.stubEnv("NODE_ENV", "production");
    expect(paymentMetadataGrantsEntitlement({ variant_id: "1" })).toBe(true);
  });
});
