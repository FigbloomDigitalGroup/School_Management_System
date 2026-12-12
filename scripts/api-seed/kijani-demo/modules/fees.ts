import type { Row } from "../lib";
import { addDays } from "../lib";
import type { DemoModule } from "./types";

/**
 * Fees: this term's fee structure (tuition by class level, lunch for day learners, boarding for boarders, activity, exam, ICT and lab
 * fees), the billing run (every active learner gets this term's invoice), and a lived-in spread of payments recorded by hand.
 *
 * Additive and re-runnable:
 *   - a fee item is made only when no item with the same (name, scope, form level) exists for the term;
 *   - the billing run is naturally idempotent (the API skips a learner who already has a live invoice for the term); it is only
 *     called when somebody is unbilled;
 *   - a payment is recorded only when its reference (M-Pesa receipt for mpesa) is not already on file. Every reference starts with
 *     DEMO, and the plan for an invoice is a pure function of the learner and the invoice total, so a re-run re-derives the same list.
 *
 * Never touched: the 46 opening-balance invoices (another, pseudo, term) and anything under /finance/mpesa, /send, or proofs.
 * The payment call takes no date (the API stamps "now"), and refuses more than the outstanding balance, so nobody is overpaid.
 */

type Scope = "all" | "boarders" | "day" | "form_level";
interface FeeSpec { name: string; amount_minor: number; applies_to: Scope; form_level: number | null }

const KSH = 100; // minor units per shilling
const UNIT = 500 * KSH; // every fee and every payment is a multiple of KSh 500, like real fee structures

type Band = "pre_primary" | "primary_lower" | "primary_upper" | "junior_secondary" | "senior_school";
function bandOf(educationLevel: string, level: number): Band | null {
  if (educationLevel === "pre_primary") return "pre_primary";
  if (educationLevel === "primary") return level <= 3 ? "primary_lower" : "primary_upper";
  if (educationLevel === "junior_secondary") return "junior_secondary";
  if (educationLevel === "senior_school") return "senior_school";
  return null;
}

/** Tuition per term in KSh by band and level (pre-primary ~12-15k, lower/upper primary ~18-25k, junior ~32-38k, senior ~45-55k). */
function tuitionKsh(band: Band, level: number): number {
  switch (band) {
    case "pre_primary": return 12_000 + (level - 1) * 1_500;
    case "primary_lower": return 18_500 + (level - 1) * 1_500;
    case "primary_upper": return 22_000 + (level - 4) * 1_500;
    case "junior_secondary": return 32_000 + (level - 7) * 2_000;
    case "senior_school": return 45_000 + (level - 10) * 4_500;
  }
}

const gradeLabel = (band: Band, level: number): string => (band === "pre_primary" ? `PP${level}` : `Grade ${level}`);

/** The fee structure for the levels the school has classes for. */
function feeStructure(classes: Row[]): FeeSpec[] {
  const specs: FeeSpec[] = [];
  const seen = new Set<string>();
  for (const c of classes) {
    const level = c.form_level as number | null;
    if (level === null || level === undefined) continue;
    const band = bandOf(String(c.education_level), level);
    if (!band) continue;
    const k = `${band}|${level}`;
    if (seen.has(k)) continue;
    seen.add(k);
    const label = gradeLabel(band, level);
    specs.push({ name: `Tuition - ${label}`, amount_minor: tuitionKsh(band, level) * KSH, applies_to: "form_level", form_level: level });
    if (band === "junior_secondary" || band === "senior_school") {
      specs.push({ name: `ICT fee - ${label}`, amount_minor: 3_000 * KSH, applies_to: "form_level", form_level: level });
    }
    if (band === "senior_school") {
      specs.push({ name: `Science laboratory fee - ${label}`, amount_minor: 2_500 * KSH, applies_to: "form_level", form_level: level });
    }
  }
  specs.push(
    { name: "Lunch programme", amount_minor: 6_500 * KSH, applies_to: "day", form_level: null },
    { name: "Boarding fee", amount_minor: 32_000 * KSH, applies_to: "boarders", form_level: null },
    { name: "Activity fee", amount_minor: 2_500 * KSH, applies_to: "all", form_level: null },
    { name: "Exam and assessment fee", amount_minor: 1_500 * KSH, applies_to: "all", form_level: null },
    { name: "Development levy", amount_minor: 2_000 * KSH, applies_to: "all", form_level: null },
  );
  return specs;
}

const feeKey = (name: string, scope: string, level: number | null | undefined): string => `${name.trim().toLowerCase()}|${scope}|${level ?? ""}`;

type Method = "mpesa" | "bank" | "cash" | "cheque";
interface PlannedPayment { amount_minor: number; method: Method; reference: string }

const RECEIPT_CHARS = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";

/** Cuts `total` units into `n` positive whole parts, at stable random places. */
function splitUnits(total: number, n: number, rnd: (i: number) => number): number[] {
  const parts = Math.max(1, Math.min(n, total));
  const cuts = new Set<number>();
  for (let i = 0; cuts.size < parts - 1 && i < 50; i++) cuts.add(1 + Math.floor(rnd(i) * (total - 1)));
  const sorted = [0, ...[...cuts].sort((a, b) => a - b), total];
  const out: number[] = [];
  for (let i = 1; i < sorted.length; i++) out.push(sorted[i]! - sorted[i - 1]!);
  return out;
}

/**
 * What one learner's family has paid on this term's invoice. A pure function of the learner and the invoice total, so a re-run
 * derives the same payments (and skips those already on file by reference). ~55% settled in full (a third of them in 2-3 instalments),
 * ~10% paid in 3-4 instalments but still short, ~20% part-paid, ~15% nothing yet.
 */
function planPayments(rnd: (...p: (string | number)[]) => number, learnerId: string, totalMinor: number): PlannedPayment[] {
  const units = Math.floor(totalMinor / UNIT);
  const remainder = totalMinor - units * UNIT;
  if (units < 2) return [];
  const u = rnd("fee-archetype", learnerId);
  let paidUnits: number;
  let n: number;
  let settled = false;
  if (u < 0.55) {
    settled = true;
    paidUnits = units;
    const v = rnd("fee-n", learnerId);
    n = v < 0.62 ? 1 : v < 0.87 ? 2 : 3;
  } else if (u < 0.65) {
    paidUnits = Math.max(2, Math.min(units - 1, Math.floor(units * (0.72 + 0.2 * rnd("fee-frac", learnerId)))));
    n = rnd("fee-n", learnerId) < 0.5 ? 3 : 4;
  } else if (u < 0.85) {
    paidUnits = Math.max(1, Math.min(units - 1, Math.round(units * (0.2 + 0.45 * rnd("fee-frac", learnerId)))));
    n = rnd("fee-n", learnerId) < 0.7 ? 1 : 2;
  } else {
    return [];
  }
  const parts = splitUnits(paidUnits, n, (i) => rnd("fee-cut", learnerId, i));
  return parts.map((p, i): PlannedPayment => {
    const last = i === parts.length - 1;
    const amount = p * UNIT + (settled && last ? remainder : 0);
    const m = rnd("fee-method", learnerId, i);
    const method: Method = m < 0.45 ? "mpesa" : m < 0.75 ? "bank" : m < 0.9 ? "cash" : "cheque";
    const digits = (len: number) => Array.from({ length: len }, (_, j) => Math.floor(rnd("fee-ref", learnerId, i, j) * 10)).join("");
    let reference: string;
    switch (method) {
      case "mpesa": reference = "DEMO" + Array.from({ length: 6 }, (_, j) => RECEIPT_CHARS[Math.floor(rnd("fee-ref", learnerId, i, j) * RECEIPT_CHARS.length)]).join(""); break;
      case "bank": reference = `DEMO-BNK-${digits(7)}`; break;
      case "cheque": reference = `DEMO-CHQ-${digits(6)}`; break;
      default: reference = `DEMO-RCT-${digits(5)}`;
    }
    return { amount_minor: amount, method, reference };
  });
}

const ksh = (minor: number): string => `KSh ${Math.round(minor / KSH).toLocaleString("en-KE")}`;

const mod: DemoModule = {
  name: "fees",
  about: "this term's fee structure, the billing run (every learner invoiced) and a spread of recorded payments",
  async run(ctx) {
    const termId = ctx.term.id as string;
    const get = ctx.client.get as unknown as (p: string, o: object) => Promise<any>;

    // ---------------------------------------------------------------- fee items
    await ctx.step("fee items", async () => {
      const have = new Set((await ctx.list("/v1/tenants/{tenantId}/finance/fee-items", "fee_items", { termId })).map((f) => feeKey(f.name, f.applies_to, f.form_level)));
      const todo = feeStructure(ctx.classes).filter((f) => !have.has(feeKey(f.name, f.applies_to, f.form_level)));
      const made = await ctx.pool(todo, 4, async (f) => {
        await ctx.client.post("/v1/tenants/{tenantId}/finance/fee-items", {
          ...ctx.t,
          body: { term_id: termId, name: f.name, amount_minor: f.amount_minor, applies_to: f.applies_to, ...(f.applies_to === "form_level" ? { form_level: f.form_level } : {}) },
        });
      });
      return `${made} added of ${todo.length} missing, ${have.size} already there`;
    });

    // ---------------------------------------------------------------- billing run
    await ctx.step("billing run", async () => {
      const billed = new Set((await ctx.list("/v1/tenants/{tenantId}/finance/invoices", "invoices", { termId })).filter((i) => !i.voided_at).map((i) => i.learner_id as string));
      const missing = ctx.learners.filter((l) => !billed.has(l.id as string));
      if (missing.length === 0) return `0 added: all ${billed.size} learners already have this term's invoice`;
      // Due a few weeks after today (a look-ahead date, like the opening balances' 31 December), so unpaid and part-paid invoices read as
      // unpaid / part paid rather than all overdue.
      const dueOn = addDays(ctx.today, 21);
      const r = await ctx.client.post("/v1/tenants/{tenantId}/finance/billing-runs", { ...ctx.t, body: { term_id: termId, due_on: dueOn } });
      const b = r.billing_run;
      return `${b.created} invoices created (${ksh(b.total_minor)}), ${b.already_billed} already billed, ${b.nothing_to_bill} with nothing to bill, due ${dueOn}`;
    });

    // ---------------------------------------------------------------- payments
    await ctx.step("payments", async () => {
      const invoices = (await ctx.list("/v1/tenants/{tenantId}/finance/invoices", "invoices", { termId })).filter((i) => !i.voided_at && i.term_id === termId);
      const onFile = new Set<string>();
      for (const p of await ctx.list("/v1/tenants/{tenantId}/finance/payments", "payments")) {
        if (p.reference) onFile.add(String(p.reference).toUpperCase());
        if (p.mpesa_receipt) onFile.add(String(p.mpesa_receipt).toUpperCase());
      }
      let planned = 0, skipped = 0, recorded = 0, recordedMinor = 0;
      const byMethod: Record<string, number> = {};
      const work = invoices.map((inv) => ({ inv, plan: planPayments(ctx.rnd, String(inv.learner_id), Number(inv.total_minor)) })).filter((w) => w.plan.length > 0);
      await ctx.pool(work, 4, async ({ inv, plan }) => {
        // One invoice's payments go one after the other (each locks the invoice), different invoices in parallel.
        for (const p of plan) {
          planned++;
          if (onFile.has(p.reference.toUpperCase())) { skipped++; continue; }
          await ctx.client.post("/v1/tenants/{tenantId}/finance/payments", {
            ...ctx.t,
            body: { invoice_id: inv.id as string, amount_minor: p.amount_minor, method: p.method, reference: p.reference },
          });
          onFile.add(p.reference.toUpperCase());
          recorded++; recordedMinor += p.amount_minor; byMethod[p.method] = (byMethod[p.method] ?? 0) + 1;
        }
      });
      const methods = Object.entries(byMethod).map(([m, n]) => `${m} ${n}`).join(", ") || "none";
      return `${recorded} recorded (${ksh(recordedMinor)}; ${methods}), ${skipped} already on file, of ${planned} planned for ${work.length} of ${invoices.length} invoices`;
    });

    // ---------------------------------------------------------------- check the figures
    await ctx.step("fee figures", async () => {
      const invoices = (await ctx.list("/v1/tenants/{tenantId}/finance/invoices", "invoices", { termId })).filter((i) => !i.voided_at);
      const billed = invoices.reduce((a, i) => a + Number(i.total_minor), 0);
      const paid = invoices.reduce((a, i) => a + Number(i.paid_minor), 0);
      const outstanding = invoices.reduce((a, i) => a + Number(i.balance_minor), 0);
      const status: Record<string, number> = {};
      for (const i of invoices) status[i.status] = (status[i.status] ?? 0) + 1;
      const s = (await get("/v1/tenants/{tenantId}/reports/finance-summary", { ...ctx.t, query: { termId } })).summary;
      const st = Object.entries(status).map(([k, n]) => `${k} ${n}`).join(", ");
      return `${invoices.length} invoices for ${ctx.term.label}: billed ${ksh(billed)}, collected ${ksh(paid)} (${billed ? Math.round((paid / billed) * 100) : 0}%), outstanding ${ksh(outstanding)}; ${st}; finance-summary says live ${s.invoices_live}, paid ${s.invoices_paid}, part ${s.invoices_part_paid}, unpaid ${s.invoices_unpaid}, overdue ${s.invoices_overdue}, due ${ksh(s.amount_due_minor)}, paid ${ksh(s.amount_paid_minor)}, ${s.payments_success} payments`;
    });
  },
};
export default mod;
