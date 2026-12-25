import { isDeepStrictEqual } from "node:util";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { z } from "zod";
import { buildApp } from "../src/app.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { FINANCE_REQUEST_SCHEMAS } from "../src/http/routes/finance.js";
import { createPrompt, recordPushOutcome } from "../src/modules/finance/mpesa.js";
import { SchoolDarajaSource } from "../src/modules/finance/mpesaCredentials.js";
import type { MpesaProvider } from "../src/modules/finance/mpesaProvider.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Stage 11 OpenAPI drift guard (both directions), like openapi.stage910.contract.test.ts:
 *  1. every runtime request schema deep-equals the spec's request body (both generated from zod);
 *  2. every finance operation documents a 2xx response schema; request bodies are $refs and closed;
 *  3. route parity: every registered finance and M-Pesa route is documented, and every documented
 *     finance operation is a real route;
 *  4. a tour calls every operation and validates every success body against its documented schema
 *     (an undocumented property fails), then asserts that none was skipped.
 */
type Json = any;

const spec = loadSpec();
const BASE = "/v1/tenants/{tenantId}/finance";

function financeOps(): string[] {
  const out: string[] = [];
  for (const [p, item] of Object.entries<Json>(spec.paths)) {
    for (const [m, op] of Object.entries<Json>(item)) if (op?.tags?.includes("finance")) out.push(`${m.toUpperCase()} ${p}`);
  }
  return out.sort();
}

const fakeProvider: MpesaProvider = {
  configured: true,
  async stkPush() {
    return { accepted: true, checkoutRequestId: "ws_CO_CONTRACT", merchantRequestId: "MR_CONTRACT" };
  },
  async stkQuery() {
    return { done: true, resultCode: 0 };
  },
};

describe("Stage 11 OpenAPI static contract", () => {
  it("every runtime request schema equals its OpenAPI request body", () => {
    const drift: string[] = [];
    for (const [key, schema] of Object.entries<z.ZodType>(FINANCE_REQUEST_SCHEMAS)) {
      const [method, path] = key.split(" ") as [string, string];
      const body = spec.paths[path]?.[method.toLowerCase()]?.requestBody?.content?.["application/json"]?.schema;
      if (!body?.$ref) {
        drift.push(`${key}: no $ref request body`);
        continue;
      }
      const documented = String(body.$ref).slice(2).split("/").reduce((cur: Json, k: string) => cur?.[k], spec);
      const runtime = z.toJSONSchema(schema, { unrepresentable: "any" }) as Json;
      delete runtime.$schema;
      if (!isDeepStrictEqual(documented, runtime)) drift.push(`${key}: spec and runtime schemas differ`);
    }
    expect(drift).toEqual([]);
  });

  it("every finance operation has a 2xx schema and a $ref request body; only the provider callback is open", () => {
    const bad: string[] = [];
    for (const key of financeOps()) {
      const [method, path] = key.split(" ") as [string, string];
      const op = spec.paths[path][method.toLowerCase()];
      const ok = Object.entries<Json>(op.responses).filter(([c]) => c.startsWith("2"));
      if (ok.length === 0 || !ok.every(([, r]) => r.content?.["application/json"]?.schema)) bad.push(`${key}: 2xx schema missing`);
      const rb = op.requestBody?.content?.["application/json"]?.schema;
      if (rb && !rb.$ref) bad.push(`${key}: inline request body`);
      if (rb && !path.startsWith("/v1/mpesa/") && !FINANCE_REQUEST_SCHEMAS[key as keyof typeof FINANCE_REQUEST_SCHEMAS]) bad.push(`${key}: no runtime schema registered`);
      if (rb?.$ref && !path.startsWith("/v1/mpesa/")) {
        const target = String(rb.$ref).slice(2).split("/").reduce((cur: Json, k: string) => cur?.[k], spec);
        if (target.additionalProperties !== false) bad.push(`${key}: request body is not closed`);
      }
    }
    expect(bad).toEqual([]);
    expect(financeOps().length).toBe(100); // 44 + FIG-1883 arrears carry-forward & bulk import + the school's own M-Pesa connection (get, put, delete, test) + the fee structure (migration 183: categories, fees, choices, billing preview, billed report) + transport fare bands (migration 184: list, create, change) + the transport report + uniform (migration 186: price list get/post/patch, sales list/sell/void, report) + the activities report + add missed fees (migration 195: preview, run) + uniform orders (migration 191: list, set a learner's, bill now, cancel) + fee discounts (migration 198: give one, the report) + take a fee off invoices (migration 205: preview, run) + edit a fee on an invoice (migration 209) + put a fee back (migration 210) + expenses and other income (migration 213: categories list/add/change, expenses list/record/correct/cancel, other income list/record/correct/cancel) + the income and expenditure report and the periods it is chosen from + the expense budget (migration 214: get, put)
    expect(spec.paths["/v1/mpesa/callback"].post["x-figbloom-authz"]).toBe("public");
  });

  it("no finance schema or example carries a storage key, secret, or full phone number", () => {
    const text = JSON.stringify(Object.fromEntries(Object.entries<Json>(spec.paths).filter(([p]) => p.includes("/finance") || p.startsWith("/v1/mpesa"))));
    expect(text).not.toMatch(/storage_key|passkey|consumer_secret|callback_secret/i);
  });
});

describe("Stage 11 OpenAPI runtime conformance", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let app: Awaited<ReturnType<typeof buildApp>>;
  let token: string;
  const covered = new Set<string>();
  const problems: string[] = [];
  const SECRET = "contract-callback-secret-0123456789abcdef";

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    app = await buildApp({ ...ctx.config, mpesaCallbackSecret: SECRET, mpesaCallbackUrl: "http://localhost/v1/mpesa/callback" }, ctx.runtimePool, { mpesaProvider: fakeProvider });
    await app.ready();
    const login = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: "correct-horse-battery" } });
    token = login.json().token as string;
  }, 120_000);

  afterAll(async () => {
    await app.close();
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("route parity: every finance and M-Pesa route is documented and every documented finance operation is routed", () => {
    const routed = new Set<string>();
    for (const r of app.routeTable) {
      const method = r.method.toUpperCase();
      if (method === "HEAD" || method === "OPTIONS") continue;
      if (r.url.startsWith("/v1/tenants/:tenantId/finance") || r.url.startsWith("/v1/mpesa/")) routed.add(`${method} ${r.url.replace(/:([A-Za-z]+)/g, "{$1}")}`);
    }
    expect([...routed].sort()).toEqual(financeOps());
  });

  async function call(method: "GET" | "POST" | "PUT" | "PATCH", template: string, vars: Record<string, string>, payload?: unknown, query = "") {
    const url = template.replace(/\{(\w+)\}/g, (_, k: string) => vars[k] ?? `MISSING_${k}`) + query;
    const res = await app.inject({
      method,
      url,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
    const key = `${method} ${template}`;
    if (res.statusCode >= 200 && res.statusCode < 300) {
      const schema = responseSchema(spec, method, template, res.statusCode);
      if (typeof schema === "string") problems.push(schema);
      else {
        const errs = validate(spec, schema, res.json());
        if (errs.length) problems.push(`${key} ${res.statusCode}: ${errs.slice(0, 5).join("; ")}`);
        else covered.add(key);
      }
    } else {
      problems.push(`${key}: unexpected ${res.statusCode} ${res.body.slice(0, 200)}`);
    }
    return res.json() as Json;
  }

  it("every finance operation answers with a body that matches its documented schema", async () => {
    const F = BASE;
    const v: Record<string, string> = { tenantId: ids.tenantA };
    const plain = async (url: string, payload: unknown) =>
      (await app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}${url}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA }, payload: payload as Json })).json();

    const year = (await plain("/academic-years", { label: "Contract", starts_on: "2020-01-01", ends_on: "2035-12-31" })).academic_year.id;
    v.termId = (await plain("/academic-terms", { academic_year_id: year, index: 1, label: "C T1", starts_on: "2020-01-01", ends_on: "2035-12-31" })).term.id;
    await plain(`/academic-terms/${v.termId}/set-current`, {});
    const cls = (await plain("/classes", { academic_year_id: year, name: "C F1", form_level: 1 })).school_class.id;
    const learner = (await plain("/learners", { admission_no: "CT1", full_name: "Contract Learner", gender: "female", boarding: true })).learner.id;
    await plain("/class-memberships", { learner_id: learner, class_id: cls });

    v.feeItemId = (await call("POST", `${F}/fee-items`, v, { term_id: v.termId, name: "Tuition", amount_minor: 5_000_000, applies_to: "all" })).fee_item.id;
    await call("GET", `${F}/fee-items`, v, undefined, `?termId=${v.termId}`);
    await call("GET", `${F}/fee-items/{feeItemId}`, v);
    await call("PATCH", `${F}/fee-items/{feeItemId}`, v, { name: "Tuition fee" });
    const extra = (await call("POST", `${F}/fee-items`, v, { term_id: v.termId, name: "Extra", amount_minor: 100_000, applies_to: "form_level", form_level: 3 })).fee_item.id;
    await call("POST", `${F}/fee-items/{feeItemId}/archive`, { ...v, feeItemId: extra }, {});
    // fee structure (migration 183): categories, fees, choices and the billing preview; the fee is archived again before the term is billed, so the figures below are unchanged
    const heading = (await call("POST", `${F}/fee-categories`, v, { name: "Contract heading" })).fee_category.id as string;
    await call("GET", `${F}/fee-categories`, v);
    await call("PATCH", `${F}/fee-categories/{categoryId}`, { ...v, categoryId: heading }, { sort_order: 5 });
    const optionalFee = (await call("POST", `${F}/fees`, v, { name: "Contract optional", category_id: heading, optional: true, applies_to: "all", amounts: [{ term_id: v.termId, amount_minor: 50_000 }] })).fee.id as string;
    await call("GET", `${F}/fees`, v, undefined, `?academic_year_id=${year}`);
    await call("PATCH", `${F}/fees/{feeId}`, { ...v, feeId: optionalFee }, { name: "Contract optional fee" });
    await call("PUT", `${F}/fees/{feeId}/choices`, { ...v, feeId: optionalFee }, { add: [learner] });
    await call("GET", `${F}/fees/{feeId}/choices`, { ...v, feeId: optionalFee });
    // transport fare bands (migration 184): the price list; the term billed below has no transport fee, so its figures are unchanged
    const fareBand = (await call("POST", `${F}/transport/fare-bands`, v, { name: "Contract band", areas: "Kasarani, Roysambu", two_way_minor: 350_000, one_way_minor: 200_000 })).fare_band.id as string;
    await call("GET", `${F}/transport/fare-bands`, v);
    await call("PATCH", `${F}/transport/fare-bands/{bandId}`, { ...v, bandId: fareBand }, { one_way_minor: 210_000 });
    await call("GET", `${F}/terms/{termId}/billing-preview`, v);
    await call("POST", `${F}/fees/{feeId}/archive`, { ...v, feeId: optionalFee }, {});
    await call("POST", `${F}/billing-runs`, v, { term_id: v.termId, due_on: "2035-12-31" });
    await call("GET", `${F}/reports/fee-structure`, v, undefined, `?term_id=${v.termId}`);
    await call("GET", `${F}/reports/transport`, v, undefined, `?term_id=${v.termId}`);
    await call("GET", `${F}/reports/activities`, v, undefined, `?term_id=${v.termId}`);
    v.invoiceId = (await call("GET", `${F}/invoices`, v, undefined, `?termId=${v.termId}`)).invoices[0].id;
    await call("GET", `${F}/invoices`, v, undefined, `?status=unpaid&learnerId=${learner}`);
    await call("GET", `${F}/invoices/{invoiceId}`, v);
    await call("PUT", `${F}/invoices/{invoiceId}/due-date`, v, { due_on: "2035-11-30" });
    const withCharge = await call("POST", `${F}/invoices/{invoiceId}/charges`, v, { amount_minor: 200_000, reason: "Lost book" });
    expect(withCharge.invoice.charges_minor).toBe(200_000);
    const detail = await call("GET", `${F}/invoices/{invoiceId}`, v);
    v.chargeId = detail.charges[0].id;
    await call("POST", `${F}/invoices/{invoiceId}/charges/{chargeId}/void`, v, { reason: "Book found" });
    // edit a fee on an invoice (migration 209): the tuition line up by 1,000 and back again, so the figures below are unchanged
    v.lineId = detail.lines[0].id;
    const edited = await call("POST", `${F}/invoices/{invoiceId}/lines/{lineId}/amount`, v, { expected_amount_minor: 5_000_000, amount_minor: 5_100_000 });
    expect(edited.invoice.total_minor).toBe(5_100_000);
    await call("POST", `${F}/invoices/{invoiceId}/lines/{lineId}/amount`, v, { expected_amount_minor: 5_100_000, amount_minor: 5_000_000 });
    // uniform (migration 186): price list, a sale on the invoice, its void (the invoice total is back to what it was before the adjustment below) and the report
    const trackSuit = (await call("POST", `${F}/uniform/items`, v, { name: "Track suit", size_label: "32-34", price_minor: 180_000, applies_to: "all" })).uniform_item.id as string;
    await call("PATCH", `${F}/uniform/items/{itemId}`, { ...v, itemId: trackSuit }, { price_minor: 190_000 });
    await call("GET", `${F}/uniform/items`, v, undefined, "?active=true");
    const soldUniform = await call("POST", `${F}/uniform/sales`, v, { learner_id: learner, lines: [{ uniform_item_id: trackSuit, quantity: 2 }] });
    expect(soldUniform.invoice.charges_minor).toBe(380_000);
    await call("GET", `${F}/uniform/sales`, v, undefined, `?learner_id=${learner}&voided=false`);
    const voidedUniform = await call("POST", `${F}/uniform/sales/{saleId}/void`, { ...v, saleId: soldUniform.uniform_sales[0].id }, { reason: "Wrong size" });
    expect(voidedUniform.invoice.charges_minor).toBe(0);
    await call("GET", `${F}/reports/uniform`, v, undefined, "?from=2020-01-01&to=2035-12-31");
    // uniform orders (migration 191): choose, bill now (then void that sale again so the total is what the adjustment below expects), choose again, list, cancel
    const chosen = await call("PUT", `${F}/uniform/orders/learners/{learnerId}`, { ...v, learnerId: learner }, { lines: [{ uniform_item_id: trackSuit, quantity: 1 }] });
    expect(chosen.uniform_orders).toHaveLength(1);
    const billedOrders = await call("POST", `${F}/uniform/orders/learners/{learnerId}/bill`, { ...v, learnerId: learner });
    expect(billedOrders.invoice.charges_minor).toBe(190_000);
    await call("POST", `${F}/uniform/sales/{saleId}/void`, { ...v, saleId: billedOrders.uniform_sales[0].id }, { reason: "Wrong size" });
    const again = await call("PUT", `${F}/uniform/orders/learners/{learnerId}`, { ...v, learnerId: learner }, { lines: [{ uniform_item_id: trackSuit, quantity: 3 }] });
    await call("GET", `${F}/uniform/orders`, v, undefined, `?learner_id=${learner}&status=waiting`);
    await call("POST", `${F}/uniform/orders/{orderId}/cancel`, { ...v, orderId: again.uniform_orders[0].id });
    await call("POST", `${F}/invoices/{invoiceId}/adjustments`, v, { expected_total_minor: 5_000_000, new_total_minor: 4_900_000, reason: "Bursary" });
    // a discount on the fees (migration 198): 10% of 50,000 comes off; the detail marks it, and the term's discount report lists it
    const discounted = await call("POST", `${F}/invoices/{invoiceId}/discounts`, v, { expected_total_minor: 4_900_000, percent: 10, reason: "Sibling discount" });
    expect(discounted.invoice.total_minor).toBe(4_400_000);
    expect((await call("GET", `${F}/invoices/{invoiceId}`, v)).adjustments.map((a: Json) => a.kind)).toEqual([null, "discount"]);
    expect((await call("GET", `${F}/reports/discounts`, v, undefined, `?term_id=${v.termId}`)).discount_report.totals.discount_minor).toBe(500_000);

    const proof = await call("POST", `${F}/proofs`, v, { invoice_id: v.invoiceId, sms_text: "QCT1234567 Confirmed. Ksh1,000.00 paid to the school.", txn_code: "QCT1234567", txn_source: "mpesa", txn_amount_minor: 100_000 });
    v.proofId = proof.proof.id;
    await call("GET", `${F}/proofs`, v, undefined, "?status=pending");
    await call("GET", `${F}/proofs/{proofId}`, v);
    const paid = await call("POST", `${F}/payments`, v, { invoice_id: v.invoiceId, amount_minor: 100_000, method: "mpesa", reference: "QCT1234567", proof_id: v.proofId });
    v.paymentId = paid.payment.id;
    await call("GET", `${F}/payments`, v, undefined, `?invoiceId=${v.invoiceId}&status=success`);
    await call("GET", `${F}/payments/{paymentId}`, v);
    // a queued settlement job whose payment is final (the office payment above): the operator may cancel it
    await ctx.pool.query(
      `INSERT INTO jobs (tenant_id, job_type, payload, idempotency_key, run_after) VALUES ($1, 'mpesa.stk_settle', $2::jsonb, $3, now() + interval '1 day')`,
      [ids.tenantA, JSON.stringify({ paymentId: v.paymentId }), `settle:${v.paymentId}`],
    );
    await call("GET", `${F}/payments/{paymentId}/mpesa-events`, v);
    await call("POST", `${F}/payments/{paymentId}/mpesa-reconciliation`, v, { action: "refresh", note: "Contract tour: nothing to reconcile" });
    await call("POST", `${F}/payments/{paymentId}/settlement-job/cancel`, v, { reason: "Settled office payment; stop the redundant check" });
    const proof2 = await call("POST", `${F}/proofs`, v, { invoice_id: v.invoiceId, file: { file_name: "slip.png", content_type: "image/png", byte_size: 4096 } });
    await call("POST", `${F}/proofs/{proofId}/reject`, { ...v, proofId: proof2.proof.id }, { reason: "Unreadable" });

    const run = await call("POST", `${F}/reconciliation-runs`, v, { stale_after_minutes: 30 });
    await call("GET", `${F}/reconciliation-runs`, v);
    await call("GET", `${F}/reconciliation-findings`, v, undefined, `?runId=${run.run.id}`);
    // a finding to resolve: run again with a short stale window; seed one directly if the data raised none
    const findings = await call("POST", `${F}/reconciliation-runs`, v, { stale_after_minutes: 5 });
    if (findings.findings.length === 0) {
      // seed one open finding directly so the resolve operation can be exercised
      await ctx.pool.query(
        `INSERT INTO finance_reconciliation_findings (tenant_id, run_id, kind, subject_type, subject_id, detail) VALUES ($1, $2, 'overpaid_invoice', 'invoice', $3, '{}'::jsonb)`,
        [ids.tenantA, findings.run.id, v.invoiceId],
      );
    }
    const open = (await call("GET", `${F}/reconciliation-findings`, v, undefined, "?status=open")).findings[0];
    v.findingId = open.id;
    await call("POST", `${F}/reconciliation-findings/{findingId}/assign`, v, { owner_user_id: null });
    await call("POST", `${F}/reconciliation-findings/{findingId}/resolve`, v, { note: "Checked with the bursar" });
    // an unacknowledged prompt (no checkout id) to withdraw
    const unsent = (await ctx.pool.query<{ id: string }>(`INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, msisdn) VALUES ($1, $2, 100000, 'mpesa', 'pending', '254712345678') RETURNING id`, [ids.tenantA, v.invoiceId])).rows[0]!.id;
    await call("POST", `${F}/payments/{paymentId}/withdraw-unacknowledged-prompt`, { ...v, paymentId: unsent }, { reason: "STK never sent", evidence: "Portal shows no STK request for this account" });

    // an unused invoice (second term, no payments) to void
    const term2 = (await plain("/academic-terms", { academic_year_id: year, index: 2, label: "C T2", starts_on: "2020-01-01", ends_on: "2035-12-31" })).term.id;
    await call("POST", `${F}/fee-items`, { ...v, termId: term2 }, { term_id: term2, name: "T2 fee", amount_minor: 100_000, applies_to: "all" });
    await call("POST", `${F}/billing-runs`, v, { term_id: term2, due_on: "2035-12-31" });
    // add missed fees (migration 195): a fee added to term 2 after it was billed reaches its invoice (still unpaid, so the void below stands)
    const lateItem = (await call("POST", `${F}/fee-items`, { ...v, termId: term2 }, { term_id: term2, name: "T2 late fee", amount_minor: 20_000, applies_to: "all" })).fee_item.id as string;
    const lateFee = (await ctx.pool.query<{ fee_id: string }>(`SELECT fee_id FROM finance_fee_items WHERE id = $1`, [lateItem])).rows[0]!.fee_id;
    const missed = await call("GET", `${F}/terms/{termId}/missed-fees-preview`, { ...v, termId: term2 }, undefined, `?fee_ids=${lateFee}`);
    expect(missed.missed_fees_preview.lines).toBe(1);
    const added = await call("POST", `${F}/missed-fees-runs`, v, { term_id: term2, fee_ids: [lateFee] });
    expect(added.missed_fees_run.lines_added).toBe(1);
    // take a fee off invoices (migration 205; since migration 212 the line is deleted): the late fee comes off that invoice for good (still
    // unpaid, so the void below still stands)
    const removal = await call("GET", `${F}/terms/{termId}/fee-removal-preview`, { ...v, termId: term2 }, undefined, `?fee_ids=${lateFee}`);
    expect(removal.fee_removal_preview.totals.can_remove).toBe(1);
    const lateLine = removal.fee_removal_preview.lines[0] as { line_id: string; invoice_id: string };
    const removed = await call("POST", `${F}/fee-removals`, v, { term_id: term2, line_ids: [lateLine.line_id], reason: "Billed by mistake" });
    expect(removed.fee_removal.lines_removed).toBe(1);
    // put a fee back (migration 210): since migration 212 the API writes no removal to reverse, so the term's own fee is taken off the old way
    // here, by the table's owner (as one taken off before the migration), and goes back on (the void below still stands)
    const t2Line = (await ctx.pool.query<{ id: string; amount_minor: string; total_minor: string }>(
      `SELECT l.id, l.amount_minor, i.total_minor FROM finance_invoice_lines l JOIN finance_invoices i ON i.id = l.invoice_id WHERE l.invoice_id = $1 AND l.name = 'T2 fee'`,
      [lateLine.invoice_id],
    )).rows[0]!;
    await ctx.pool.query(
      `INSERT INTO finance_invoice_adjustments (tenant_id, invoice_id, from_total_minor, to_total_minor, delta_minor, reason, created_by, kind, removed_line_id)
       VALUES ($1, $2, $3, $4, $5, 'Billed by mistake', $6, 'fee_removed', $7)`,
      [ids.tenantA, lateLine.invoice_id, Number(t2Line.total_minor), Number(t2Line.total_minor) - Number(t2Line.amount_minor), -Number(t2Line.amount_minor), ids.adminA, t2Line.id],
    );
    const restored = await call("POST", `${F}/fee-restorations`, v, { term_id: term2, line_ids: [t2Line.id], reason: "Billed after all" });
    expect(restored.fee_restoration.lines_restored).toBe(1);
    const unused = (await call("GET", `${F}/invoices`, v, undefined, `?termId=${term2}`)).invoices[0].id;
    await call("POST", `${F}/invoices/{invoiceId}/void`, { ...v, invoiceId: unused }, { reason: "Billed in error" });

    // Cutover opening balance: a learner's carried-forward balance on a term of its own, so the billing runs above are unaffected
    const term3 = (await plain("/academic-terms", { academic_year_id: year, index: 3, label: "C T3", starts_on: "2020-01-01", ends_on: "2035-12-31" })).term.id;
    const opening = await call("POST", `${F}/opening-balances`, v, { learner_id: learner, term_id: term3, amount_minor: 250_000, due_on: "2035-12-31", reason: "Carried forward" });
    expect(opening.invoice.charges_minor).toBe(250_000);

    // FIG-1883 arrears carry-forward: the first term's unpaid balance moves to a term of its own, so the steps below are unaffected
    const term4 = (await plain("/academic-terms", { academic_year_id: year, index: 4, label: "C T4", starts_on: "2020-01-01", ends_on: "2035-12-31" })).term.id;
    const carried = await call("POST", `${F}/arrears/carry-forward`, v, { source_term_id: v.termId, target_term_id: term4, due_on: "2035-12-31", reason: "Contract carry-forward" });
    expect(carried.created).toBe(1);

    const arrearsImported = await call("POST", `${F}/arrears/import`, v, {
      term_id: term4,
      due_on: "2035-12-31",
      items: [{ learner_id: learner, amount_minor: 150_000 }],
    });
    expect(arrearsImported.imported).toBe(1);

    // expenses and other income (migration 213): a category, then an entry of each kind recorded, corrected, listed and cancelled; no fee, invoice or payment is involved
    const spending = (await call("POST", `${F}/expense-categories`, v, { name: "Contract category" })).expense_category.id as string;
    await call("PATCH", `${F}/expense-categories/{categoryId}`, { ...v, categoryId: spending }, { sort_order: 15 });
    expect((await call("GET", `${F}/expense-categories`, v, undefined, "?archived=false")).expense_categories.map((c: Json) => c.name)).toContain("Contract category");
    const expense = (await call("POST", `${F}/expenses`, v, { spent_on: "2026-01-05", category_id: spending, amount_minor: 250_050, payee: "Contract supplier", method: "cash", reference: "CT-1", note: "Two bags" })).expense.id as string;
    await call("PATCH", `${F}/expenses/{expenseId}`, { ...v, expenseId: expense }, { amount_minor: 260_000 });
    const spent = await call("GET", `${F}/expenses`, v, undefined, `?from=2026-01-01&to=2026-01-31&category_id=${spending}&method=cash&q=supplier&voided=false`);
    expect(spent.totals).toEqual({ count: 1, amount_minor: 260_000, voided_count: 0 });
    await call("POST", `${F}/expenses/{expenseId}/void`, { ...v, expenseId: expense }, { reason: "Recorded twice" });
    const grant = (await call("POST", `${F}/other-income`, v, { received_on: "2026-01-06", source: "Contract foundation", amount_minor: 5_000_000, method: "bank" })).other_income_entry.id as string;
    await call("PATCH", `${F}/other-income/{incomeId}`, { ...v, incomeId: grant }, { reference: "CT-2" });
    expect((await call("GET", `${F}/other-income`, v, undefined, "?from=2026-01-01&to=2026-01-31")).totals).toEqual({ count: 1, amount_minor: 5_000_000, voided_count: 0 });
    // the income and expenditure report: a period from its own list, by the term, the year and two days
    const periods = (await call("GET", `${F}/periods`, v)).academic_years as Json[];
    expect(periods.flatMap((y) => y.terms).map((t: Json) => t.id)).toContain(v.termId);
    const inYear = periods.find((y) => y.terms.some((t: Json) => t.id === v.termId))!;
    for (const query of [`?term_id=${v.termId}`, `?academic_year_id=${inYear.id}`, "?from=2026-01-01&to=2026-01-31"]) {
      const r = (await call("GET", `${F}/reports/income-and-expenditure`, v, undefined, query)).income_and_expenditure_report;
      expect(r.left_over_minor).toBe(r.total_income_minor - r.total_spent_minor);
    }
    expect((await call("GET", `${F}/reports/income-and-expenditure`, v, undefined, "?from=2026-01-01&to=2026-01-31")).income_and_expenditure_report.other_income).toEqual({ count: 1, amount_minor: 5_000_000 });
    await call("POST", `${F}/other-income/{incomeId}/void`, { ...v, incomeId: grant }, { reason: "Recorded twice" });
    // the year's budget for the category (migration 214), beside what was spent
    await call("PUT", `${F}/expense-budget`, v, { academic_year_id: inYear.id, amounts: [{ category_id: spending, amount_minor: 1_000_000 }] });
    expect((await call("GET", `${F}/expense-budget`, v, undefined, `?academic_year_id=${inYear.id}`)).expense_budget.total_budget_minor).toBe(1_000_000);
    expect((await call("GET", `${F}/reports/income-and-expenditure`, v, undefined, `?academic_year_id=${inYear.id}`)).income_and_expenditure_report.total_budget_minor).toBe(1_000_000);

    await call("GET", `${F}/ai-helper/settings`, v);
    await call("PUT", `${F}/ai-helper/settings`, v, { access_mode: "opt_in", price_minor: 100_000, cancel_days: 7 });
    await call("GET", `${F}/ai-helper/optins`, v, undefined, `?termId=${v.termId}`);

    // Invoice PDF & delivery
    const pdfRes = await app.inject({
      method: "GET",
      url: `${F}/invoices/${v.invoiceId}/pdf`.replace("{tenantId}", ids.tenantA),
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
    });
    expect(pdfRes.statusCode).toBe(200);
    expect(pdfRes.headers["content-type"]).toContain("application/pdf");
    covered.add(`GET ${F}/invoices/{invoiceId}/pdf`);
    await call("POST", `${F}/invoices/{invoiceId}/send`, v, { channels: ["email"] });
    await call("POST", `${F}/terms/{termId}/invoices/send`, v, { channels: ["email"], status_filter: "all" });

    // Bank statement reconciliation
    const stmt = await call("POST", `${F}/bank-reconciliation/statements`, v, {
      bank_name: "Contract Bank",
      account_number: "100200300",
      csv_text: "Date,Reference,Narration,Debit,Credit\n2026-02-10,BANKREF1,Fee deposit,,500.00\n2026-02-11,CHG1,Ledger fee,50.00,",
    });
    const stmtId = stmt.statement.id as string;
    const creditLineId = stmt.lines[0].id as string;
    const debitLineId = stmt.lines[1].id as string;
    await call("GET", `${F}/bank-reconciliation/statements`, v);
    await call("GET", `${F}/bank-reconciliation/statements/{statementId}`, { ...v, statementId: stmtId });
    await call("POST", `${F}/bank-reconciliation/lines/{lineId}/match`, { ...v, lineId: creditLineId }, { payment_id: v.paymentId, note: "Contract match" });
    await call("POST", `${F}/bank-reconciliation/lines/{lineId}/ignore`, { ...v, lineId: debitLineId }, { note: "Monthly bank charge" });

    // family-only operations are fail-closed (no account-to-guardian link): validate the documented 403,
    // and the documented success shape against real module output
    for (const [method, template, payload] of [
      ["POST", `${F}/mpesa/prompts`, { invoice_id: v.invoiceId, amount_minor: 100_000, msisdn: "254712345678" }],
      ["PUT", `${F}/ai-helper/optins`, { learner_id: learner, term_id: v.termId, opted_in: true }],
    ] as const) {
      const res = await app.inject({ method, url: template.replace("{tenantId}", ids.tenantA), headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA }, payload });
      expect(res.statusCode).toBe(403);
      const doc = spec.paths[template][method.toLowerCase()].responses["403"];
      expect(doc.$ref ?? doc).toBeTruthy();
      expect(validate(spec, { $ref: "#/components/schemas/Error" }, res.json())).toEqual([]);
      covered.add(`${method} ${template}`);
    }
    const prompted = await withSystemTenantTransaction(ctx.runtimePool, { tenantId: ids.tenantA }, async (tx) => {
      const inv = (await tx.query<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND voided_at IS NULL ORDER BY created_at LIMIT 1`, [ids.tenantA])).rows[0]!.id;
      const { payment } = await createPrompt(tx, { tenantId: ids.tenantA, actorUserId: ids.adminA, invoice_id: inv, amount_minor: 100_000, msisdn: "254712345678", settleDelaySeconds: 120 });
      return recordPushOutcome(tx, { tenantId: ids.tenantA, paymentId: payment.id, result: { accepted: true, checkoutRequestId: "ws_CO_CONTRACT", merchantRequestId: "MR_CONTRACT" }, actorUserId: ids.adminA });
    });
    expect(validate(spec, { $ref: "#/components/schemas/FinanceMpesaPrompt" }, { payment: prompted, reused: false })).toEqual([]);
    expect(validate(spec, { $ref: "#/components/schemas/FinanceMpesaPrompt" }, { payment: prompted, reused: false, extra: 1 })).not.toEqual([]); // a leaked field would fail

    // the public callback
    const ok = await app.inject({
      method: "POST",
      url: `/v1/mpesa/callback?token=${SECRET}`,
      payload: { Body: { stkCallback: { MerchantRequestID: "MR_CONTRACT", CheckoutRequestID: "ws_CO_CONTRACT", ResultCode: 0, ResultDesc: "ok", CallbackMetadata: { Item: [{ Name: "Amount", Value: 1 }, { Name: "MpesaReceiptNumber", Value: "QCTCB12345" }] } } } },
    });
    expect(ok.statusCode).toBe(200);
    const ackSchema = responseSchema(spec, "POST", "/v1/mpesa/callback", 200);
    expect(typeof ackSchema).not.toBe("string");
    expect(validate(spec, ackSchema as Json, ok.json())).toEqual([]);
    covered.add("POST /v1/mpesa/callback");

    // the school's own M-Pesa connection (migration 176): needs an app whose provider source keeps school connections (the app above uses one fixed
    // fake for every school) and a stubbed Safaricom, so a second app is built over the same database; the session token works across both
    const connConfig = { ...ctx.config, mpesaCredentialsKey: "contract-connection-key-0123456789abcdef", mpesaCallbackSecret: SECRET, mpesaCallbackUrl: "http://localhost/v1/mpesa/callback" };
    const stubSafaricom = (async () => new Response(JSON.stringify({ access_token: "contract-token", expires_in: "3599" }), { status: 200 })) as typeof fetch;
    const connApp = await buildApp(connConfig, ctx.runtimePool, { mpesaProviderSource: new SchoolDarajaSource(connConfig, stubSafaricom) });
    await connApp.ready();
    const connection = `${F}/mpesa/connection`;
    for (const [method, template, payload] of [
      ["GET", connection, undefined],
      ["PUT", connection, { shortcode: "174379", environment: "sandbox", consumer_key: "contractConsumerKey1", consumer_secret: "contractConsumerSecret1", passkey: "contractPasskey0123456789" }],
      ["POST", `${connection}/test`, undefined],
      ["DELETE", connection, undefined],
    ] as const) {
      const res = await connApp.inject({
        method,
        url: template.replace("{tenantId}", ids.tenantA),
        headers: { authorization: `Bearer ${token}`, "x-tenant-id": ids.tenantA },
        ...(payload === undefined ? {} : { payload: payload as Json }),
      });
      const schema = responseSchema(spec, method, template, res.statusCode);
      if (res.statusCode !== 200 || typeof schema === "string") problems.push(`${method} ${template}: unexpected ${res.statusCode} ${res.body.slice(0, 200)}`);
      else {
        const errs = validate(spec, schema, res.json());
        if (errs.length) problems.push(`${method} ${template}: ${errs.slice(0, 5).join("; ")}`);
        else covered.add(`${method} ${template}`);
        // whatever the school typed is never in an answer
        expect(res.body).not.toMatch(/contractConsumer|contractPasskey/);
      }
    }
    await connApp.close();

    expect(problems).toEqual([]);
    const missing = financeOps().filter((k) => !covered.has(k));
    expect(missing).toEqual([]);
  });
});
