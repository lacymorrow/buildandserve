import { describe, expect, it } from "vitest";
import {
  compareStatus,
  selectSubscriptionRow,
} from "../../../scripts/backfill-subscription-select";

describe("selectSubscriptionRow", () => {
  it("includes a sub- row with no webhook_event", () => {
    expect(selectSubscriptionRow("sub-123", {})).toEqual({
      subscriptionId: "123",
      metaDisagrees: null,
    });
  });
  it("excludes a bare numeric order row", () => {
    expect(selectSubscriptionRow("456", { webhook_event: "order_created" })).toBeNull();
    expect(selectSubscriptionRow("456", {})).toBeNull();
    expect(
      selectSubscriptionRow("456", { webhook_event: "order_created", subscription_id: "456" })
    ).toBeNull();
  });
  it("includes a bare numeric row with a subscription_ event", () => {
    expect(
      selectSubscriptionRow("456", { webhook_event: "subscription_updated" })?.subscriptionId
    ).toBe("456");
  });
  it("excludes a bare numeric row with a subscription_payment_ event", () => {
    expect(
      selectSubscriptionRow("456", { webhook_event: "subscription_payment_success" })
    ).toBeNull();
  });
  it("includes a bare numeric row whose metadata.subscription_id matches", () => {
    expect(selectSubscriptionRow("456", { subscription_id: 456 })?.subscriptionId).toBe("456");
    expect(selectSubscriptionRow("456", { subscription_id: "999" })).toBeNull();
  });
  it("excludes invoice rows even with a subscription_ webhook_event", () => {
    expect(
      selectSubscriptionRow("123-998877", { webhook_event: "subscription_payment_success" })
    ).toBeNull();
    expect(selectSubscriptionRow("sub-123-998877", {})).toBeNull();
  });
  it("excludes null and other order ids", () => {
    expect(selectSubscriptionRow(null, {})).toBeNull();
    expect(selectSubscriptionRow("pi_abc", {})).toBeNull();
  });
  it("takes the id from order_id and flags a metadata disagreement", () => {
    expect(selectSubscriptionRow("sub-123", { subscription_id: 999 })).toEqual({
      subscriptionId: "123",
      metaDisagrees: "999",
    });
    expect(selectSubscriptionRow("sub-123", { subscription_id: "123" })?.metaDisagrees).toBeNull();
  });
});

describe("compareStatus", () => {
  it("matches equal statuses", () => {
    expect(
      compareStatus({ subscription_status: "active" }, { status: "active", cancelled: false })
        .mismatch
    ).toBe(false);
  });
  it("flags a lost webhook", () => {
    expect(
      compareStatus({ subscription_status: "active" }, { status: "cancelled", cancelled: true })
        .mismatch
    ).toBe(true);
  });
  it("flags a missing stored status", () => {
    expect(compareStatus({}, { status: "active", cancelled: false }).mismatch).toBe(true);
  });
});
