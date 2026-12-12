import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { AppPool } from "../src/db/pool.js";
import { PlatformTokenClient } from "../src/platform/platformClient.js";
import { processPlatformSyncQueue, verifyPlatformWebhookSignature, type SyncDb } from "../src/platform/platformSync.js";

const WEBHOOK_SECRET = "webhook_secret_for_platform_tests_at_least_32_chars";
const SYNC_KEY = "sync_key_for_platform_tests_at_least_32_characters";

function signWebhook(rawBody: string, tsSec: number): string {
  return "sha256=" + createHmac("sha256", WEBHOOK_SECRET).update(`${tsSec}.${rawBody}`).digest("hex");
}

describe("platform-sync, platform-decisions and platform-events", () => {
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
  });

  it("verifies HMAC-SHA256 webhook signatures and rejects stale timestamps", () => {
    const nowMs = 1_796_640_000_000;
    const tsSec = Math.floor(nowMs / 1000);
    const body = JSON.stringify({ hello: "world" });
    const sig = signWebhook(body, tsSec);

    expect(
      verifyPlatformWebhookSignature({
        secret: WEBHOOK_SECRET,
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: String(tsSec),
        nowMs,
      }),
    ).toBe(true);

    expect(
      verifyPlatformWebhookSignature({
        secret: WEBHOOK_SECRET,
        rawBody: body,
        signatureHeader: sig,
        timestampHeader: String(tsSec - 301),
        nowMs,
      }),
    ).toBe(false);
  });

  it("drains organization and school rows from platform_sync_queue via PlatformTokenClient", async () => {
    const marked: Array<{ sql: string; params: unknown[] }> = [];
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("platform_sync_claim_due")) {
          return {
            rows: [
              {
                id: "q1",
                kind: "organization",
                organization_id: "org-1",
                tenant_id: null,
                payload: {},
                attempts: 1,
              },
              {
                id: "q2",
                kind: "school",
                organization_id: null,
                tenant_id: "ten-1",
                payload: {},
                attempts: 1,
              },
            ],
          };
        }
        if (sql.includes("FROM organizations WHERE id")) {
          return { rows: [{ id: "org-1", name: "Kijani Group", status: "pending", created_at: new Date("2026-12-01T00:00:00Z") }] };
        }
        if (sql.includes("FROM tenants WHERE id")) {
          return {
            rows: [{ id: "ten-1", name: "Kijani High", slug: "kijani-high", organization_id: "org-1", created_at: new Date("2026-12-01T00:00:00Z") }],
          };
        }
        if (sql.includes("platform_sync_mark_result")) {
          marked.push({ sql, params });
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const fetchMock = (async (url: string) => {
      if (url.includes("/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      if (url.includes("/organizations/")) {
        return new Response(JSON.stringify({ organization_id: "p-org-1", status: "active" }), { status: 200 });
      }
      if (url.includes("/tenants/")) {
        return new Response(JSON.stringify({ tenant_id: "p-ten-1" }), { status: 200 });
      }
      return new Response("{}", { status: 404 });
    }) as typeof fetch;

    const client = new PlatformTokenClient(
      {
        clientId: "cid",
        clientSecret: "csec",
        tokenUrl: "https://platform.example/oauth2/token",
        apiUrl: "https://platform.example/api",
        timeoutMs: 5000,
      },
      { fetch: fetchMock },
    );

    const report = await processPlatformSyncQueue(fakePool as unknown as SyncDb, client, { limit: 10, decisionsEnabled: true });
    expect(report.claimed).toBe(2);
    expect(report.sent).toBe(2);
    expect(report.failed).toEqual([]);
    expect(marked).toHaveLength(2);
    expect(marked.every((m) => m.sql.includes(", true,"))).toBe(true);
    expect(marked.map((m) => m.params[0])).toEqual(["q1", "q2"]);
  });

  it("verifies raw-body HMAC on platform-decisions and key auth on platform-sync", async () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgresql://figbloom_app:pw@127.0.0.1:5432/figbloom_test",
      PLATFORM_SYNC_KEY: SYNC_KEY,
      PLATFORM_WEBHOOK_SECRET: WEBHOOK_SECRET,
      PLATFORM_DECISIONS_ENABLED: "true",
    });
    const fakePool = {
      query: async (sql: string) => {
        if (sql.includes("FROM organizations")) return { rows: [{ n: 2 }] };
        if (sql.includes("FROM tenants")) return { rows: [{ n: 5 }] };
        if (sql.includes("platform_org_decision_apply")) {
          return { rows: [{ result: { outcome: "applied", status: "active" } }] };
        }
        return { rows: [] };
      },
    } as unknown as AppPool;

    const app = await buildApp(cfg, fakePool);
    apps.push(app);

    const dryRun = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-sync",
      headers: { "x-platform-sync-key": SYNC_KEY },
      payload: { action: "backfill" },
    });
    expect(dryRun.statusCode).toBe(200);
    expect(dryRun.json()).toEqual({ dry_run: true, organizations: 2, schools: 5 });

    const tsSec = Math.floor(Date.now() / 1000);
    // Intentionally non-compact spacing to prove raw body bytes (not re-stringified JSON) are signed!
    const rawPayload = `{ "organization": { "local_id": "11111111-1111-4111-8111-111111111111", "status": "active" } }`;
    const decRes = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-decisions",
      headers: {
        "content-type": "application/json",
        "x-figbloom-event": "organization.status_changed",
        "x-figbloom-delivery": "deliv-1",
        "x-figbloom-timestamp": String(tsSec),
        "x-figbloom-signature": signWebhook(rawPayload, tsSec),
      },
      payload: rawPayload,
    });
    expect(decRes.statusCode).toBe(200);
    expect(decRes.json()).toEqual({ ok: true, applied: true, outcome: "applied" });
  });

  it("drains member sync rows to PUT /tenants/{id}/members and drops 404 cleanly", async () => {
    const marked: Array<{ sql: string; params: unknown[] }> = [];
    const memberCalls: Array<{ url: string; method: string; body: unknown }> = [];
    const fakePool = {
      query: async (sql: string, params: unknown[] = []) => {
        if (sql.includes("platform_sync_claim_due")) {
          return {
            rows: [
              {
                id: "m1",
                kind: "member",
                organization_id: null,
                tenant_id: "ten-1",
                payload: { user_id: "u1", sub: "cognito-sub-1", status: "active", is_admin: true },
                attempts: 1,
              },
              {
                id: "m2",
                kind: "member",
                organization_id: null,
                tenant_id: "ten-missing",
                payload: { user_id: "u2", sub: "cognito-sub-2", status: "removed", is_admin: false },
                attempts: 1,
              },
            ],
          };
        }
        if (sql.includes("platform_sync_mark_result")) {
          marked.push({ sql, params });
          return { rows: [] };
        }
        return { rows: [] };
      },
    };

    const fetchMock = (async (url: string, init?: RequestInit) => {
      if (url.includes("/oauth2/token")) {
        return new Response(JSON.stringify({ access_token: "tok", expires_in: 3600 }), { status: 200 });
      }
      memberCalls.push({ url, method: init?.method ?? "GET", body: init?.body ? JSON.parse(String(init.body)) : null });
      if (url.includes("/tenants/ten-missing/members")) {
        return new Response(JSON.stringify({ error: { code: "not_found" } }), { status: 404 });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    }) as typeof fetch;

    const client = new PlatformTokenClient(
      {
        clientId: "cid",
        clientSecret: "csec",
        tokenUrl: "https://platform.example/oauth2/token",
        apiUrl: "https://platform.example/api",
        timeoutMs: 5000,
      },
      { fetch: fetchMock },
    );

    const report = await processPlatformSyncQueue(fakePool as unknown as SyncDb, client, { limit: 10 });
    expect(report.claimed).toBe(2);
    expect(report.sent).toBe(1);
    expect(report.failed).toEqual([]);
    expect(memberCalls).toEqual([
      {
        url: "https://platform.example/api/tenants/ten-1/members",
        method: "PUT",
        body: { sub: "cognito-sub-1", status: "active", is_admin: true },
      },
      {
        url: "https://platform.example/api/tenants/ten-missing/members",
        method: "PUT",
        body: { sub: "cognito-sub-2", status: "removed", is_admin: false },
      },
    ]);
    // Both m1 (200) and m2 (404 dropped cleanly) are marked done.
    expect(marked.map((m) => m.params[0])).toEqual(["m1", "m2"]);
    expect(marked.every((m) => m.sql.includes(", true,"))).toBe(true);
  });
});
