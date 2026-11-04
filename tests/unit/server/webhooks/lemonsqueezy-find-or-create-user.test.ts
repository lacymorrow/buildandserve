import { afterEach, describe, expect, it, vi } from "vitest";

const mockFindFirst = vi.fn();
const mockFindOrCreateByEmail = vi.fn();

vi.mock("@/server/db", () => ({
  db: {
    query: {
      users: {
        findFirst: (...args: any[]) => mockFindFirst(...args),
      },
    },
  },
}));

vi.mock("@/server/services/user-service", () => ({
  userService: {
    findOrCreateUserByEmail: (...args: any[]) => mockFindOrCreateByEmail(...args),
  },
}));

vi.mock("@/lib/logger", () => ({
  logger: { info: vi.fn(), debug: vi.fn(), warn: vi.fn(), error: vi.fn() },
}));

vi.mock("@/env", () => ({
  env: { LEMONSQUEEZY_WEBHOOK_SECRET: "test-secret" },
}));

vi.mock("@/server/services/payment-service", () => ({
  PaymentService: class {},
}));

// Import after mocking
import { findOrCreateUser } from "@/app/(app)/webhooks/lemonsqueezy/route";

describe("findOrCreateUser", () => {
  afterEach(() => {
    vi.resetAllMocks();
  });

  it("honors custom_data.user_id when email matches", async () => {
    mockFindFirst.mockResolvedValue({
      id: "user-alice",
      email: "alice@example.com",
    });

    const result = await findOrCreateUser("alice@example.com", "Alice", { user_id: "user-alice" });

    expect(result).toBe("user-alice");
    expect(mockFindOrCreateByEmail).not.toHaveBeenCalled();
  });

  it("ignores custom_data.user_id when email does not match", async () => {
    mockFindFirst.mockResolvedValue({
      id: "user-attacker",
      email: "attacker@evil.com",
    });
    mockFindOrCreateByEmail.mockResolvedValue({
      user: { id: "user-alice" },
      created: false,
    });

    const result = await findOrCreateUser("alice@example.com", "Alice", {
      user_id: "user-attacker",
    });

    expect(result).toBe("user-alice");
    expect(mockFindOrCreateByEmail).toHaveBeenCalledWith("alice@example.com", { name: "Alice" });
  });

  it("honors custom_data.user_id when the email differs only by case", async () => {
    mockFindFirst.mockResolvedValue({
      id: "user-alice",
      email: "Alice@Example.com",
    });

    const result = await findOrCreateUser("alice@example.com", "Alice", { user_id: "user-alice" });

    expect(result).toBe("user-alice");
    expect(mockFindOrCreateByEmail).not.toHaveBeenCalled();
  });

  it("ignores custom_data.user_id when no such user exists", async () => {
    mockFindFirst.mockResolvedValue(undefined);
    mockFindOrCreateByEmail.mockResolvedValue({
      user: { id: "user-alice" },
      created: false,
    });

    const result = await findOrCreateUser("alice@example.com", "Alice", { user_id: "ghost" });

    expect(result).toBe("user-alice");
    expect(mockFindOrCreateByEmail).toHaveBeenCalledWith("alice@example.com", { name: "Alice" });
  });

  it("works when custom_data is absent", async () => {
    mockFindOrCreateByEmail.mockResolvedValue({
      user: { id: "user-alice" },
      created: false,
    });

    const result = await findOrCreateUser("alice@example.com", undefined, undefined);

    expect(result).toBe("user-alice");
    expect(mockFindFirst).not.toHaveBeenCalled();
  });
});
