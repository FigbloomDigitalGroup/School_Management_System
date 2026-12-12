import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { buildApp } from "../src/app.js";
import {
  LOOKUP_SCHOOL_STATUSES,
  SCHOOL_SEARCH_LIMIT,
  SCHOOL_SEARCH_MAX_LEN,
} from "../src/modules/tenancy/publicSchoolLookup.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";
import { createTestApp } from "./support.js";

const PASSWORD = "correct-horse-battery";
const PATH = "/v1/public/schools";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;
type App = Ctx["app"];

describe("public school name search", () => {
  let ctx: Ctx;
  const spec = loadSpec();
  const owner = async (sql: string, p: unknown[] = []) => (await ctx.pool.query(sql, p)).rows;
  const search = (
    query: string,
    opts: { app?: App; headers?: Record<string, string>; ip?: string } = {},
  ) =>
    (opts.app ?? ctx.app).inject({
      method: "GET",
      url: query ? `${PATH}?${query}` : PATH,
      headers: opts.headers ?? {},
      ...(opts.ip ? { remoteAddress: opts.ip } : {}),
    });

  const clearBuckets = async () => {
    await owner(`DELETE FROM auth_rate_buckets WHERE bucket_key LIKE 'school_search:%'`);
  };

  function conforms(status: number, body: unknown) {
    let schema = responseSchema(spec, "GET", PATH, status);
    if (typeof schema === "string") {
      const ref = spec.paths[PATH].get.responses[String(status)]?.$ref as string | undefined;
      schema = ref ? spec.components.responses[ref.split("/").pop()!]?.content?.["application/json"]?.schema : schema;
    }
    expect(typeof schema, `GET ${PATH} ${status}`).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${PATH} ${status}: ${errs.join("; ")}`).toEqual([]);
  }

  const byStatus: Record<string, { id: string; slug: string; name: string }> = {};
  const ALL_STATUSES = ["active", "trial", "overdue", "onboarding", "setup_stalled", "suspended"] as const;
  const CLOSED = ALL_STATUSES.filter((s) => !(LOOKUP_SCHOOL_STATUSES as readonly string[]).includes(s));

  beforeAll(async () => {
    ctx = await createTestApp();
    for (const status of ALL_STATUSES) {
      const id = randomUUID();
      const slug = `srch-${status.replace("_", "-")}`;
      const name = `Searchable ${status} Academy`;
      await owner(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, $3, $4, $5)`, [
        id,
        ctx.ids.orgB,
        name,
        slug,
        status,
      ]);
      byStatus[status] = { id, slug, name };
    }
    // Insert 12 active schools sharing a unique prefix to verify the hard 10-row cap.
    for (let i = 1; i <= 12; i++) {
      const n = String(i).padStart(2, "0");
      await owner(`INSERT INTO tenants (id, organization_id, name, slug, status) VALUES ($1, $2, $3, $4, 'active')`, [
        randomUUID(),
        ctx.ids.orgB,
        `Captest School ${n}`,
        `captest-${n}`,
      ]);
    }
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("negative controls (refused before the database, wildcards escaped, closed schools hidden)", () => {
    it("missing, too short, too long, control chars, array q, or extra query params return 400 without consuming tokens", async () => {
      await clearBuckets();
      const badQueries = [
        "",
        "q=",
        "q=a",
        "q=%20%20a%20",
        `q=${"a".repeat(SCHOOL_SEARCH_MAX_LEN + 1)}`,
        "q=school%00a",
        "q=school%0a",
        "q=al&extra=1",
        "q=al&q=be",
      ];
      for (const qs of badQueries) {
        const r = await search(qs);
        expect(r.statusCode, qs).toBe(400);
        expect(r.json().error.code, qs).toBe("validation_error");
        conforms(400, r.json());
      }
      expect(await owner(`SELECT bucket_key FROM auth_rate_buckets WHERE bucket_key LIKE 'school_search:%'`)).toEqual([]);
    });

    it("LIKE wildcards (% and _) and SQL metacharacters are escaped and never list the directory", async () => {
      for (const q of ["%%", "__", "%_", "x'; DROP TABLE tenants; --"]) {
        const r = await search(`q=${encodeURIComponent(q)}`);
        expect(r.statusCode, q).toBe(200);
        expect(r.json().schools, q).toEqual([]);
      }
    });

    it("onboarding, setup_stalled, and suspended schools never appear in results", async () => {
      const r = await search(`q=${encodeURIComponent("Searchable")}`);
      expect(r.statusCode).toBe(200);
      const slugs = (r.json().schools as Array<{ slug: string }>).map((s) => s.slug);
      for (const status of LOOKUP_SCHOOL_STATUSES) {
        expect(slugs).toContain(byStatus[status]!.slug);
      }
      for (const status of CLOSED) {
        expect(slugs).not.toContain(byStatus[status]!.slug);
      }
    });

    it("returns at most 10 matches even when more open schools match", async () => {
      const r = await search("q=Captest");
      expect(r.statusCode).toBe(200);
      expect(r.json().schools).toHaveLength(SCHOOL_SEARCH_LIMIT);
      conforms(200, r.json());
    });

    it("ignores caller session/tenant headers so anonymous and authenticated callers get identical results", async () => {
      const signIn = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/email",
        payload: { email: "admin-a@example.com", password: PASSWORD },
      });
      expect(signIn.statusCode).toBe(200);
      const token = signIn.json().token as string;
      const anon = await search("q=School");
      const authed = await search("q=School", {
        headers: { authorization: `Bearer ${token}`, "x-tenant-id": ctx.ids.tenantB },
      });
      expect(authed.statusCode).toBe(200);
      expect(authed.json()).toEqual(anon.json());
    });
  });

  describe("positive search and login-id compatibility", () => {
    it("matches by name substring or slug, ranks exact slug first, returns only tenant_id/slug/name, and works with login-id", async () => {
      const r = await search("q=school-b");
      expect(r.statusCode).toBe(200);
      const schools = r.json().schools as Array<{ tenant_id: string; slug: string; name: string }>;
      expect(schools.length).toBeGreaterThanOrEqual(1);
      expect(schools[0]).toEqual({ tenant_id: ctx.ids.tenantB, slug: "school-b", name: "School B" });
      expect(Object.keys(schools[0]!).sort()).toEqual(["name", "slug", "tenant_id"]);
      conforms(200, r.json());

      const login = await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/login-id",
        payload: { tenantId: schools[0]!.tenant_id, loginId: "TC-0001", password: PASSWORD },
      });
      expect(login.statusCode).toBe(200);
    });
  });

  describe("rate limit (per caller IP and IPv6 /64)", () => {
    let limited: App;
    beforeAll(async () => {
      limited = await buildApp(
        { ...ctx.config, authRateCapacity: 5, authRateRefill: 2, authRateIntervalMs: 60_000 },
        ctx.runtimePool,
      );
      await limited.ready();
      await clearBuckets();
    });
    afterAll(async () => {
      await limited.close();
      await clearBuckets();
    });

    it("allows 5 searches per IPv4/IPv6 /64 then answers 429 with Retry-After", async () => {
      const ip = "203.0.113.55";
      for (let i = 0; i < 5; i++) {
        expect((await search("q=School", { app: limited, ip })).statusCode).toBe(200);
      }
      const blocked = await search("q=School", { app: limited, ip });
      expect(blocked.statusCode).toBe(429);
      expect(blocked.json().error.code).toBe("rate_limited");
      expect(Number(blocked.headers["retry-after"])).toBeGreaterThanOrEqual(1);
      conforms(429, blocked.json());

      for (let i = 1; i <= 5; i++) {
        expect((await search("q=School", { app: limited, ip: `2001:db8:55:1::${i}` })).statusCode).toBe(200);
      }
      expect((await search("q=School", { app: limited, ip: "2001:db8:55:1:abcd::1" })).statusCode).toBe(429);
      expect((await search("q=School", { app: limited, ip: "2001:db8:55:2::1" })).statusCode).toBe(200);
    });
  });
});
