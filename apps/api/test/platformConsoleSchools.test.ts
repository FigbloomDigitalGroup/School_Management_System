import { afterEach, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import type { AppPool } from "../src/db/pool.js";
import { constantTimeSecretMatch } from "../src/http/routes/platformConsoleSchools.js";

const SECRET = "a_very_strong_console_secret_at_least_32_chars";

describe("platform-schools server-to-server route", () => {
  const apps: Array<Awaited<ReturnType<typeof buildApp>>> = [];

  afterEach(async () => {
    while (apps.length) {
      await apps.pop()!.close();
    }
  });

  it("enforces constant-time secret length >= 32", () => {
    expect(constantTimeSecretMatch(undefined, SECRET)).toBe(false);
    expect(constantTimeSecretMatch(SECRET, "short")).toBe(false);
    expect(constantTimeSecretMatch("wrong_secret_with_same_length_000000000000000", SECRET)).toBe(false);
    expect(constantTimeSecretMatch(SECRET, SECRET)).toBe(true);
  });

  it("rejects missing/wrong x-platform-secret with 401 and handles list & set_status", async () => {
    const cfg = loadConfig({
      DATABASE_URL: "postgresql://figbloom_app:pw@127.0.0.1:5432/figbloom_test",
      PLATFORM_CONSOLE_SECRET: SECRET,
    });
    const queries: string[] = [];
    const fakePool = {
      connect: async () => ({
        query: async (sql: string, params: unknown[] = []) => {
          queries.push(sql);
          if (sql.includes("platform_console_list_schools")) {
            return {
              rowCount: 1,
              rows: [
                {
                  schools: [
                    {
                      id: "11111111-1111-4111-8111-111111111111",
                      name: "Kijani High",
                      slug: "kijani-high",
                      status: "active",
                      status_reason: null,
                      organization: { id: "22222222-2222-4222-8222-222222222222", name: "Kijani Group" },
                      created_at: "2026-01-01T00:00:00Z",
                      admin_email: "head@kijani.ke",
                      admins: [{ email: "head@kijani.ke", name: "Head Teacher", role: "school_admin" }],
                      students: 420,
                      teachers: 18,
                      parents: 380,
                      last_activity_at: null,
                      hr_requested_at: null,
                    },
                  ],
                },
              ],
            };
          }
          if (sql.includes("platform_console_set_school_status")) {
            return {
              rowCount: 1,
              rows: [
                {
                  result: {
                    outcome: "ok",
                    school: {
                      id: params[0],
                      name: "Kijani High",
                      slug: "kijani-high",
                      status: params[1],
                      status_reason: params[2],
                      organization: { id: "22222222-2222-4222-8222-222222222222", name: "Kijani Group" },
                      created_at: "2026-01-01T00:00:00Z",
                      admin_email: "head@kijani.ke",
                      admins: [{ email: "head@kijani.ke", name: "Head Teacher", role: "school_admin" }],
                      students: 420,
                      teachers: 18,
                      parents: 380,
                      last_activity_at: null,
                      hr_requested_at: null,
                    },
                  },
                },
              ],
            };
          }
          return { rowCount: 0, rows: [] };
        },
        release: () => undefined,
      }),
    } as unknown as AppPool;

    const app = await buildApp(cfg, fakePool);
    apps.push(app);

    const unauth = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-schools",
      payload: { action: "list" },
    });
    expect(unauth.statusCode).toBe(401);
    expect(unauth.json().error.code).toBe("unauthorized");

    const listRes = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-schools",
      headers: { "x-platform-secret": SECRET },
      payload: { action: "list" },
    });
    expect(listRes.statusCode).toBe(200);
    expect(listRes.json().schools).toHaveLength(1);
    expect(listRes.json().schools[0].slug).toBe("kijani-high");

    const badStatus = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-schools",
      headers: { "x-platform-secret": SECRET },
      payload: {
        action: "set_status",
        school_id: "11111111-1111-4111-8111-111111111111",
        status: "suspended",
        reason: "",
        actor_email: "ops@figbloom.org",
      },
    });
    expect(badStatus.statusCode).toBe(400);
    expect(badStatus.json().error.code).toBe("reason_required");

    const setRes = await app.inject({
      method: "POST",
      url: "/v1/internal/platform-schools",
      headers: { "x-platform-secret": SECRET },
      payload: {
        action: "set_status",
        school_id: "11111111-1111-4111-8111-111111111111",
        status: "suspended",
        reason: "Billing overdue",
        actor_email: "ops@figbloom.org",
      },
    });
    expect(setRes.statusCode).toBe(200);
    expect(setRes.json().school.status).toBe("suspended");
    expect(queries.some((q) => q.includes("platform_console_set_school_status"))).toBe(true);
  });
});
