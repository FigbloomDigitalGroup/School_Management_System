import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { createTestApp } from "./support.js";
import { createPool, runtimePoolOptions } from "../src/db/pool.js";
import { withIdentityAccess, withIdentityUserScope } from "../src/db/identityAccess.js";
import { withTenantTransaction } from "../src/db/tenantTransaction.js";
import { forbidden } from "../src/http/errors.js";

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

const APP_NAME = "figbloom-abort-pool-test";

/**
 * A client abort (F-C3) cancels the NEXT statement of the request's transaction, and any statement can
 * fail for other reasons (statement or lock timeout). If that statement is one of the context statements
 * that run between BEGIN and the caller's work, the transaction is left open and ABORTED. These tests
 * fail such a statement with a real server-side cancel (SQLSTATE 57014, the exact error an abort
 * produces) and prove the connection is rolled back before it returns to the pool: the next request on
 * the same single pooled connection must work, in its own scope, and no backend may be left in
 * "idle in transaction (aborted)". Before the fix the next request failed with 25P02, and so did every
 * request after it, until PostgreSQL's idle-in-transaction timeout killed the backend.
 */
describe("a failed context statement never returns an aborted transaction to the pool", () => {
  let ctx: Ctx;
  let pool: pg.Pool;
  /** The next statement whose text matches is replaced by a statement that cancels itself (57014). */
  let armed: RegExp | null = null;

  beforeAll(async () => {
    ctx = await createTestApp();
    // Pool size 1: the connection that failed is the only one the next request can get.
    pool = createPool({
      ...runtimePoolOptions(ctx.config, { connectionString: ctx.runtimeUrl, applicationName: APP_NAME }),
      max: 1,
      connectionTimeoutMillis: 3000,
    });
    const target = pool as unknown as { connect: () => Promise<pg.PoolClient> };
    const realConnect = target.connect.bind(pool);
    const patched = new WeakSet<object>();
    target.connect = async () => {
      const client = await realConnect();
      if (!patched.has(client)) {
        patched.add(client);
        const realQuery = client.query.bind(client) as (...args: unknown[]) => unknown;
        (client as unknown as { query: (...args: unknown[]) => unknown }).query = (...args: unknown[]) => {
          const first = args[0];
          const text = typeof first === "string" ? first : String((first as { text?: string } | undefined)?.text ?? "");
          if (armed && armed.test(text)) {
            armed = null;
            // A real cancel of this backend's running statement: the server reports 57014 and the
            // transaction becomes aborted, exactly as when an abort's pg_cancel_backend lands.
            return realQuery("SELECT pg_cancel_backend(pg_backend_pid()), pg_sleep(5)");
          }
          return realQuery(...args);
        };
      }
      return client;
    };
  }, 120_000);

  beforeEach(() => {
    armed = null;
  });

  afterAll(async () => {
    await pool.end().catch(() => undefined);
    await ctx.app.close();
    await ctx.pool.end();
  });

  async function backendStates(): Promise<string[]> {
    const r = await ctx.pool.query<{ state: string | null }>(
      `SELECT state FROM pg_stat_activity WHERE datname = current_database() AND application_name = $1`,
      [APP_NAME],
    );
    return r.rows.map((row) => row.state ?? "null");
  }

  async function expectPoolHealthyAndUnscoped(): Promise<void> {
    // Nothing left open or aborted on the server.
    for (const state of await backendStates()) expect(state).toBe("idle");
    // The next request on the same connection works and gets ITS OWN scope (another school, another user).
    const seen = await withTenantTransaction(
      pool,
      { userId: ctx.ids.teacherB, requestedTenantId: ctx.ids.tenantB, authorize: async () => undefined },
      async (tx) => {
        const r = await tx.query<{ t: string; u: string }>(
          `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.user_id', true) AS u`,
        );
        return r.rows[0]!;
      },
    );
    expect(seen).toEqual({ t: ctx.ids.tenantB, u: ctx.ids.teacherB });
    // And once that transaction ended, the connection carries no scope at all (nothing from the failed one either).
    const after = await withIdentityAccess(pool, async (db) => {
      const r = await db.query<{ t: string | null; u: string | null }>(
        `SELECT current_setting('app.tenant_id', true) AS t, current_setting('app.user_id', true) AS u`,
      );
      return r.rows[0]!;
    });
    expect([null, ""]).toContain(after.t);
    expect([null, ""]).toContain(after.u);
    for (const state of await backendStates()) expect(state).toBe("idle");
  }

  const contextStatements: Array<[string, RegExp]> = [
    ["the per-transaction limits", /set_config\('statement_timeout'/],
    ["the user scope (app.user_id)", /set_config\('app\.user_id'/],
    ["the tenant scope (app.tenant_id)", /set_config\('app\.tenant_id'/],
  ];

  for (const [label, pattern] of contextStatements) {
    it(`withTenantTransaction: a failure of ${label} rolls back and the connection is reusable`, async () => {
      armed = pattern;
      let ran = false;
      await expect(
        withTenantTransaction(
          pool,
          { userId: ctx.ids.adminA, requestedTenantId: ctx.ids.tenantA, authorize: async () => undefined },
          async () => {
            ran = true;
          },
        ),
      ).rejects.toMatchObject({ code: "57014" });
      expect(ran).toBe(false); // the caller's work never started
      await expectPoolHealthyAndUnscoped();
    });
  }

  it("withTenantTransaction: a refused authorisation still rolls back once and the connection is reusable", async () => {
    await expect(
      withTenantTransaction(
        pool,
        {
          userId: ctx.ids.adminA,
          requestedTenantId: ctx.ids.tenantA,
          authorize: async () => {
            throw forbidden("No membership for this school");
          },
        },
        async () => undefined,
      ),
    ).rejects.toMatchObject({ statusCode: 403 });
    await expectPoolHealthyAndUnscoped();
  });

  it("withTenantTransaction: a failure inside the caller's work still rolls back (unchanged behaviour)", async () => {
    await expect(
      withTenantTransaction(
        pool,
        { userId: ctx.ids.adminA, requestedTenantId: ctx.ids.tenantA, authorize: async () => undefined },
        async (tx) => {
          await tx.query("SELECT 1/0");
        },
      ),
    ).rejects.toMatchObject({ code: "22012" });
    await expectPoolHealthyAndUnscoped();
  });

  it("withIdentityUserScope: a failure of the user-scope statement rolls back and the connection is reusable", async () => {
    armed = /set_config\('app\.user_id'/;
    await expect(
      withIdentityUserScope(pool, ctx.ids.adminA, async (db) => {
        await db.query("SELECT 1");
      }),
    ).rejects.toMatchObject({ code: "57014" });
    await expectPoolHealthyAndUnscoped();
    // The identity path (session lookup runs on it for every request) is fine too.
    const one = await withIdentityAccess(pool, (db) => db.query<{ n: number }>("SELECT 1 AS n"));
    expect(one.rows[0]!.n).toBe(1);
  });
});
