import { describe, expect, it, vi } from "vitest";
import { createApiClient } from "./client";
import { ApiError } from "./errors";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const INV = "22222222-2222-4222-8222-222222222222";
const PDF = "/v1/tenants/{tenantId}/finance/invoices/{invoiceId}/pdf" as const;
const session = { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" };
const BYTES = new Uint8Array([0x25, 0x50, 0x44, 0x46, 0x2d, 0x00, 0xff]);

describe("the client's getBlob (a GET whose answer is a file)", () => {
  it("returns the file's bytes untouched and sends the token, the school and a request id", async () => {
    const seen: { url: string; headers: Record<string, string> }[] = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      seen.push({ url, headers: init?.headers as Record<string, string> });
      return new Response(BYTES, { status: 200, headers: { "content-type": "application/pdf" } });
    });
    const client = createApiClient({ baseUrl: "https://api.test/", store: createMemoryTokenStore(session), fetch: fetchFn });
    client.setActiveTenant(T);
    const blob = await client.getBlob(PDF, { path: { tenantId: T, invoiceId: INV } });
    expect(new Uint8Array(await blob.arrayBuffer())).toEqual(BYTES);
    expect(seen[0]!.url).toBe(`https://api.test/v1/tenants/${T}/finance/invoices/${INV}/pdf`);
    expect(seen[0]!.headers.Authorization).toBe("Bearer tok");
    expect(seen[0]!.headers["X-Tenant-Id"]).toBe(T);
    expect(seen[0]!.headers["X-Request-Id"]).toBeTruthy();
  });

  it("throws the JSON error a refusal carries, not a file", async () => {
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: { code: "forbidden", message: "Fees area needed." } }), { status: 403, headers: { "content-type": "application/json" } }));
    const client = createApiClient({ baseUrl: "https://api.test", store: createMemoryTokenStore(session), fetch: fetchFn });
    const err = await client.getBlob(PDF, { path: { tenantId: T, invoiceId: INV } }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).status).toBe(403);
    expect((err as ApiError).message).toBe("Fees area needed.");
  });

  it("ends the session on a 401, as every other call does", async () => {
    const store = createMemoryTokenStore(session);
    const onSignedOut = vi.fn();
    const fetchFn = vi.fn(async () => new Response(JSON.stringify({ error: { code: "unauthorized", message: "Invalid or expired session" } }), { status: 401, headers: { "content-type": "application/json" } }));
    const client = createApiClient({ baseUrl: "https://api.test", store, fetch: fetchFn });
    client.setAuthHandlers({ onSignedOut });
    await expect(client.getBlob(PDF, { path: { tenantId: T, invoiceId: INV } })).rejects.toMatchObject({ status: 401 });
    expect(store.get()).toBeNull();
    expect(onSignedOut).toHaveBeenCalledWith("unauthorized");
  });

  it("does not call out at all when nobody is signed in", async () => {
    const fetchFn = vi.fn();
    const client = createApiClient({ baseUrl: "https://api.test", store: createMemoryTokenStore(), fetch: fetchFn });
    await expect(client.getBlob(PDF, { path: { tenantId: T, invoiceId: INV } })).rejects.toMatchObject({ status: 401 });
    expect(fetchFn).not.toHaveBeenCalled();
  });
});
