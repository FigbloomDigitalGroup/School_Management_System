/**
 * Runs billing runs through the API on a local throwaway stack and prints how long each took (scripts/load/seed-billing.ts
 * makes the school). Signs in as the principal (two-step code from api-seed.json).
 *
 *   npx tsx scripts/load/billing-run.ts main special main     # "main" and "special" are the two terms seed-billing.ts wrote
 *
 * Prints one JSON line per run: { term, status, ms, billing_run }. Refuses any host that is not 127.0.0.1 / localhost.
 */
import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { createApiClient, createMemoryTokenStore, isApiError } from "../../packages/shared/src/api/index";
import { computeTotpCode } from "../api-seed/totp";
import { assertLoopback } from "./util";

const STATE_DIR = resolve(process.cwd(), "test-results/load");
const stack = existsSync(resolve(STATE_DIR, "stack.json")) ? JSON.parse(readFileSync(resolve(STATE_DIR, "stack.json"), "utf8")) : {};
const API_URL = (process.env.API_URL ?? stack.apiUrl ?? "http://127.0.0.1:4353").replace(/\/+$/, "");
assertLoopback(API_URL);
const SEED = JSON.parse(readFileSync(resolve(process.cwd(), process.env.API_SEED_OUTPUT ?? "test-results/api-seed.json"), "utf8"));
const SCHOOL = JSON.parse(readFileSync(resolve(STATE_DIR, "billing-school.json"), "utf8"));
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const client = createApiClient({ baseUrl: API_URL, store: createMemoryTokenStore() }) as any;
  const login = await client.post("/v1/auth/login/email", { body: { email: SEED.admin.email, password: SEED.admin.password }, auth: false, tenantId: null });
  client.store.set({ token: login.token, expiresAt: login.expiresAt, userId: login.user.id });
  for (let attempt = 0; ; attempt++) {
    try {
      await client.post("/v1/auth/mfa/challenge", { body: { code: computeTotpCode(SEED.admin.totpSecret, Date.now(), 0) }, tenantId: null, keepSessionOn401: true });
      break;
    } catch (e) {
      if (attempt === 0 && isApiError(e) && (e as any).code === "unauthorized") { await sleep(30_000 - (Date.now() % 30_000) + 750); continue; }
      throw e;
    }
  }
  client.setActiveTenant(SCHOOL.tenantId);
  for (const which of process.argv.slice(2)) {
    const termId = which === "special" ? SCHOOL.specialTermId : SCHOOL.termId;
    const t0 = Date.now();
    try {
      const run = await client.post("/v1/tenants/{tenantId}/finance/billing-runs", {
        path: { tenantId: SCHOOL.tenantId }, tenantId: SCHOOL.tenantId, body: { term_id: termId, due_on: "2026-03-31" }, timeoutMs: 900_000,
      });
      console.log(JSON.stringify({ term: which, status: 201, ms: Date.now() - t0, billing_run: run.billing_run }));
    } catch (e) {
      console.log(JSON.stringify({ term: which, ms: Date.now() - t0, error: isApiError(e) ? `${(e as any).status} ${(e as any).code}` : String(e) }));
    }
  }
}
main().catch((e) => { console.error("failed:", isApiError(e) ? `${(e as any).code}: ${(e as any).message}` : e); process.exit(1); });
