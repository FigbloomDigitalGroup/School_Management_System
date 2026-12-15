import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "./backend";

// askWhoIsSignedIn on an API build: the login is the API's own, so the answer comes from GET /v1/auth/me, not from Supabase.
const apiMe = vi.fn();
const stored = vi.fn();
vi.mock("./api/authApi", () => ({ apiMe: () => apiMe(), apiLoginWithEmail: vi.fn(), apiLogout: vi.fn() }));
vi.mock("./api/client", () => ({ apiClient: () => ({ session: () => stored() }) }));

import { askWhoIsSignedIn } from "./session";

beforeEach(() => {
  initBackend({ kind: "api", apiUrl: "https://api.example.com" });
  apiMe.mockReset();
  stored.mockReset();
});
afterEach(() => initBackend({ kind: "supabase" }));

describe("askWhoIsSignedIn on the API", () => {
  it("answers signed-out without asking the server when no login is kept", async () => {
    stored.mockReturnValue(null);
    expect(await askWhoIsSignedIn()).toBe("signed-out");
    expect(apiMe).not.toHaveBeenCalled();
  });

  it("answers the id the server gives for the kept login", async () => {
    stored.mockReturnValue({ token: "t" });
    apiMe.mockResolvedValue({ user: { id: "u9" } });
    expect(await askWhoIsSignedIn()).toEqual({ id: "u9" });
  });

  it("answers signed-out when the server refuses the login, and no-signal when it could not be reached", async () => {
    stored.mockReturnValue({ token: "t" });
    apiMe.mockRejectedValue({ code: "unauthorized" });
    expect(await askWhoIsSignedIn()).toBe("signed-out");
    apiMe.mockRejectedValue(new TypeError("Network request failed"));
    expect(await askWhoIsSignedIn()).toBe("no-signal");
  });
});
