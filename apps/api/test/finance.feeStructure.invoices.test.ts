import { createHash, randomBytes, randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm, groupInvoiceLines } from "../src/modules/finance/invoices.js";
import { formatKesMinor, invoicePdfLines, type InvoicePdfData } from "../src/modules/finance/invoicePdf.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Fee structure slice 1b: what the categories do to a bill once it is written.
 *  - the invoice detail, the invoice PDF and the family fee read group the lines under their category heading, in the school's own
 *    heading order, lines without a category last ("Other");
 *  - GET /finance/reports/fee-structure says what was BILLED per category and per fee for a term, and equals what a billing run wrote.
 * The numbers are the Lite View Junior Academy sheet's style of fees (finance.feeStructure.test.ts has the acceptance run).
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("fee structure: invoices grouped by category, and the billed report", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const spec = loadSpec();
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const base = (tenant = A()) => `/v1/tenants/${tenant}/finance`;
  const api = (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url: `${base(tenant)}${path}`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const ok = async (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const bill = (termId: string) => asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31" }));
  const conforms = (method: "GET", template: string, body: unknown) => {
    const schema = responseSchema(spec, method, template, 200);
    expect(typeof schema, template).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${template}: ${errs.join("; ")}`).toEqual([]);
  };

  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `FR${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `FR${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string, string], tag };
  }
  async function learner(s: { tag: string }, no: string, o: { boarding?: boolean; newAdmission?: boolean } = {}) {
    return (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', $4, $5) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false, o.newAdmission ?? false],
    ))[0]!.id;
  }
  async function category(name: string, sort_order?: number) {
    return (await ok("POST", "/fee-categories", { name, ...(sort_order === undefined ? {} : { sort_order }) }, 201)).fee_category.id as string;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])), ...o };
    return (await ok("POST", "/fees", body, 201)).fee.id as string;
  }
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2 AND learner_id = $3 AND voided_at IS NULL`, [A(), termId, learnerId]))[0]!.id;
  /** The text of every line of a PDF made by renderSimplePdf: the strings of its `(...) Tj` operators, in order. */
  const pdfText = (pdf: Buffer) => [...pdf.toString("latin1").matchAll(/\(((?:\\.|[^\\)])*)\) Tj/g)].map((m) => m[1]!.replace(/\\([\\()])/g, "$1"));

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = async (body: Json) => {
      const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().token as string;
    };
    admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    const email = `fr-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'FR Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7779')`, [uid, ids.tenantB]);
    adminB = await login({ email, password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school, so only its own learners may be active; and category names are unique per school, so the
  // previous test's headings are renamed out of the way (an invoice keeps the name it was billed with)
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
    await owner(`UPDATE finance_fee_categories SET name = left(name, 40) || ' ~' || left(id::text, 8) WHERE tenant_id = $1 AND name NOT LIKE '% ~%'`, [A()]);
  });

  /** Four headings created out of order (Transport first), a fee without a heading, and a learner who chose both optional fees. */
  async function sheet() {
    const s = await school(1);
    const transport = await category("Transport", 30);
    const optional = await category("Optional", 20);
    const compulsory = await category("Compulsory", 10);
    const registration = await category("Registration", 0); // sort order 0, the same number a line without a category carries
    await fee(s, "School fees", [12_500], { category_id: compulsory });
    await fee(s, "Exam", [500], { category_id: compulsory });
    await fee(s, "Maintenance", [500], { category_id: registration });
    const karate = await fee(s, "Karate", [1_500], { category_id: optional, optional: true });
    const bus = await fee(s, "Bus", [3_500], { category_id: transport, optional: true });
    await fee(s, "Zebra levy", [300]);
    await fee(s, "Apple levy", [200]);
    const chose = await learner(s, "chose");
    const plain = await learner(s, "plain");
    for (const f of [karate, bus]) await ok("PUT", `/fees/${f}/choices`, { add: [chose] });
    await bill(s.t[0]);
    return { s, chose, plain, karate, bus };
  }

  describe("invoice detail", () => {
    it("lines come under their heading in the school's heading order; lines without a heading are last; totals are unchanged", async () => {
      const { s, chose, plain } = await sheet();
      const detail = await ok("GET", `/invoices/${await invoiceOf(s.t[0], chose)}`);
      expect(detail.lines.map((l: Json) => [l.category_name, l.category_order, l.name])).toEqual([
        ["Registration", 0, "Maintenance"],
        ["Compulsory", 10, "Exam"],
        ["Compulsory", 10, "School fees"],
        ["Optional", 20, "Karate"],
        ["Transport", 30, "Bus"],
        [null, 0, "Apple levy"],
        [null, 0, "Zebra levy"],
      ]);
      expect(detail.invoice).toMatchObject({ lines_minor: ksh(500 + 500 + 12_500 + 1_500 + 3_500 + 300 + 200), total_minor: ksh(19_000), charges_minor: 0, adjustments_minor: 0 });
      expect(detail.lines.reduce((a: number, l: Json) => a + l.amount_minor, 0)).toBe(detail.invoice.total_minor);
      conforms("GET", "/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", detail);

      const second = await ok("GET", `/invoices/${await invoiceOf(s.t[0], plain)}`);
      expect(second.lines.map((l: Json) => l.name)).toEqual(["Maintenance", "Exam", "School fees", "Apple levy", "Zebra levy"]);
      expect(second.invoice.total_minor).toBe(ksh(500 + 500 + 12_500 + 300 + 200));
    });

    it("the heading and its order are a snapshot: renaming or re-ordering a category later does not move a written line", async () => {
      const { s, chose } = await sheet();
      const id = await invoiceOf(s.t[0], chose);
      const before = (await ok("GET", `/invoices/${id}`)).lines.map((l: Json) => `${l.category_name}:${l.name}`);
      const compulsory = (await ok("GET", "/fee-categories")).fee_categories.find((c: Json) => c.name === "Compulsory").id as string;
      await ok("PATCH", `/fee-categories/${compulsory}`, { name: "Required", sort_order: 99 });
      expect((await ok("GET", `/invoices/${id}`)).lines.map((l: Json) => `${l.category_name}:${l.name}`)).toEqual(before);
    });

    it("an invoice billed before categories (no heading on any line) reads in name order with null headings", async () => {
      const s = await school(1);
      await fee(s, "Tuition", [10_000]);
      await fee(s, "Boarding", [4_000]);
      const l = await learner(s, "legacy");
      await bill(s.t[0]);
      const detail = await ok("GET", `/invoices/${await invoiceOf(s.t[0], l)}`);
      expect(detail.lines.map((x: Json) => [x.category_name, x.category_order, x.name])).toEqual([[null, 0, "Boarding"], [null, 0, "Tuition"]]);
    });

    it("a teacher cannot read an invoice, and a second school cannot read this school's", async () => {
      const { s, chose } = await sheet();
      const id = await invoiceOf(s.t[0], chose);
      expect((await api("GET", `/invoices/${id}`, undefined, teacher)).statusCode).toBe(403);
      expect((await api("GET", `/invoices/${id}`, undefined, adminB, A())).statusCode).toBe(403);
      expect((await api("GET", `/invoices/${id}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
      expect((await api("GET", `/invoices/${id}/pdf`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
    });
  });

  describe("invoice PDF", () => {
    it("the downloaded PDF lists the fee breakdown under the headings in order, with Other last, and the totals are unchanged", async () => {
      const { s, chose } = await sheet();
      const id = await invoiceOf(s.t[0], chose);
      const res = await api("GET", `/invoices/${id}/pdf`);
      expect(res.statusCode, res.body.slice(0, 200)).toBe(200);
      expect(res.headers["content-type"]).toContain("application/pdf");
      const text = pdfText(res.rawPayload);
      const kes = (n: number) => formatKesMinor(ksh(n));
      const from = text.indexOf("FEE BREAKDOWN");
      expect(from).toBeGreaterThan(0);
      expect(text.slice(from, from + 15)).toEqual([
        "FEE BREAKDOWN",
        "  Registration",
        `    - Maintenance: ${kes(500)}`,
        "  Compulsory",
        `    - Exam: ${kes(500)}`,
        `    - School fees: ${kes(12_500)}`,
        "  Optional",
        `    - Karate: ${kes(1_500)}`,
        "  Transport",
        `    - Bus: ${kes(3_500)}`,
        "  Other",
        `    - Apple levy: ${kes(200)}`,
        `    - Zebra levy: ${kes(300)}`,
        "----------------------------------------------------------------",
        `Total Billed:    ${kes(19_000)}`,
      ]);
    });

    it("an invoice with no category on any line prints exactly the old flat list: no headings, not even Other", async () => {
      const s = await school(1);
      await fee(s, "Tuition", [10_000]);
      await fee(s, "Boarding", [4_000]);
      const l = await learner(s, "flat");
      await bill(s.t[0]);
      const text = pdfText((await api("GET", `/invoices/${await invoiceOf(s.t[0], l)}/pdf`)).rawPayload);
      const from = text.indexOf("FEE BREAKDOWN");
      expect(text.slice(from, from + 4)).toEqual(["FEE BREAKDOWN", `  - Boarding: ${formatKesMinor(ksh(4_000))}`, `  - Tuition: ${formatKesMinor(ksh(10_000))}`, "----------------------------------------------------------------"]);
    });

    it("the pure line builder and the grouping helper agree: groups by heading, null heading is its own last group, charges and adjustments follow", () => {
      const detail: InvoicePdfData["detail"] = {
        invoice: {
          id: "11111111-1111-1111-1111-111111111111", tenantId: "t", learner_id: "l", term_id: "term", currency: "KES", due_on: "2035-12-31",
          lines_minor: 300, charges_minor: 50, adjustments_minor: 0, total_minor: 350, paid_minor: 0, balance_minor: 350, overpaid_minor: 0, unapplied_minor: 0,
          status: "unpaid", billing_run_id: null, created_at: "2035-01-01T00:00:00.000Z", voided_at: null, void_reason: null,
        },
        lines: [
          { id: "a", fee_item_id: "i", name: "Exam", amount_minor: 100, category_name: "Compulsory", category_order: 1 },
          { id: "b", fee_item_id: "i", name: "Fees", amount_minor: 100, category_name: "Compulsory", category_order: 1 },
          { id: "c", fee_item_id: "i", name: "Odd", amount_minor: 100, category_name: null, category_order: 0 },
        ],
        charges: [{ id: "x", inventory_issue_id: null, amount_minor: 50, reason: "Lost book", created_by: "u", created_at: "2035-01-02T00:00:00.000Z", voided_at: null, void_reason: null }],
        adjustments: [],
      };
      expect(groupInvoiceLines(detail.lines).map((g) => [g.heading, g.lines.length])).toEqual([["Compulsory", 2], [null, 1]]);
      const lines = invoicePdfLines({ schoolName: "S", schoolCounty: null, schoolMoeReg: null, schoolEmail: null, schoolPhone: null, termName: "T1", learnerName: "L", admissionNo: "1", boarding: false, guardianNames: [], detail });
      const from = lines.indexOf("FEE BREAKDOWN");
      expect(lines.slice(from + 1, from + 8)).toEqual([
        "  Compulsory",
        `    - Exam: ${formatKesMinor(100)}`,
        `    - Fees: ${formatKesMinor(100)}`,
        "  Other",
        `    - Odd: ${formatKesMinor(100)}`,
        `  + Charge (Lost book): ${formatKesMinor(50)}`,
        "----------------------------------------------------------------",
      ]);
    });
  });

  describe("parent and student fee read", () => {
    it("lines carry their heading and come in heading order, with Other last; a different family sees nothing", async () => {
      const { chose, plain } = await sheet();
      const hash = (await owner<{ h: string }>(`SELECT password_hash AS h FROM users WHERE id = $1`, [ids.adminA]))[0]!.h;
      const parent = async (child: string, loginId: string) => {
        const g = (await owner<{ id: string }>(`INSERT INTO guardians (tenant_id, full_name, phone) VALUES ($1, 'A Guardian', '0712345678') RETURNING id`, [A()]))[0]!.id;
        await owner(`INSERT INTO guardian_links (tenant_id, guardian_id, learner_id, relationship, is_primary_payer) VALUES ($1, $2, $3, 'mother', true)`, [A(), g, child]);
        const userId = randomUUID();
        await owner(`INSERT INTO users (id, email, password_hash, full_name, status) VALUES ($1, NULL, $2, 'A Parent', 'active')`, [userId, hash]);
        await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'parent', $3)`, [userId, A(), loginId]);
        const inv = (await owner<{ id: string }>(
          `INSERT INTO guardian_invitations (tenant_id, guardian_id, learner_id, contact_method, contact_value, token_hash, status, expires_at, accepted_at, accepted_by, contact_verification, closed_at)
           VALUES ($1, $2, $3, 'sms', '0712345678', $4, 'accepted', now() + interval '1 day', now(), $5, 'token_and_contact_echo', now()) RETURNING id`,
          [A(), g, child, createHash("sha256").update(randomBytes(16)).digest("hex"), userId],
        ))[0]!.id;
        await owner(`INSERT INTO guardian_accounts (tenant_id, guardian_id, user_id, invitation_id) VALUES ($1, $2, $3, $4)`, [A(), g, userId, inv]);
        const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/login-id", payload: { tenantId: A(), loginId, password: PASSWORD } });
        expect(res.statusCode, res.body).toBe(200);
        return res.json().token as string;
      };
      const n = 5000 + seq * 2; // login ids are two capitals, a dash and four digits
      const p1 = await parent(chose, `PT-${n}`);
      const p2 = await parent(plain, `PT-${n + 1}`);
      const read = (token: string, child: string) =>
        ctx.app.inject({ method: "GET", url: `/v1/tenants/${A()}/me/children/${child}/fees`, headers: { authorization: `Bearer ${token}`, "x-tenant-id": A() } });

      const res = await read(p1, chose);
      expect(res.statusCode, res.body).toBe(200);
      conforms("GET", "/v1/tenants/{tenantId}/me/children/{learnerId}/fees", res.json());
      const invoice = res.json().invoices[0] as Json;
      expect(invoice.lines.map((l: Json) => [l.category_name, l.category_order, l.name])).toEqual([
        ["Registration", 0, "Maintenance"],
        ["Compulsory", 10, "Exam"],
        ["Compulsory", 10, "School fees"],
        ["Optional", 20, "Karate"],
        ["Transport", 30, "Bus"],
        [null, 0, "Apple levy"],
        [null, 0, "Zebra levy"],
      ]);
      expect(invoice).toMatchObject({ total_minor: ksh(19_000), lines_minor: ksh(19_000) });
      const other = await read(p2, plain);
      expect(other.json().invoices[0].lines.map((l: Json) => l.name)).toEqual(["Maintenance", "Exam", "School fees", "Apple levy", "Zebra levy"]);
      // the other family may not read this child's fees
      expect((await read(p2, chose)).statusCode).toBe(404);
    });
  });

  describe("report: GET /finance/reports/fee-structure", () => {
    const report = async (termId: string) => (await ok("GET", `/reports/fee-structure?term_id=${termId}`)).fee_structure_report as Json;
    const catRows = (r: Json) => r.by_category.map((c: Json) => [c.category_name, c.learners, c.total_minor]);
    const feeRows = (r: Json) => r.by_fee.map((f: Json) => [f.category_name, f.name, f.learners, f.total_minor]);

    /** The Lite View Junior Academy sheet (Grade 4/5), with optional fixed fees standing in for the activity and the transport band. */
    async function liteView() {
      const s = await school(2);
      const compulsory = await category("Compulsory", 10);
      const optional = await category("Optional", 20);
      await fee(s, "School fees", [12_500, 12_500], { category_id: compulsory });
      await fee(s, "Maintenance", [500, 500], { category_id: compulsory, frequency: "year" });
      await fee(s, "Assessment book", [500, 500], { category_id: compulsory, frequency: "year" });
      await fee(s, "Coding and robotics", [1_500, 1_500], { category_id: compulsory });
      await fee(s, "Diary", [500, 500], { category_id: compulsory, frequency: "year" });
      await fee(s, "French", [500, 500], { category_id: compulsory });
      await fee(s, "Exam", [500, 500], { category_id: compulsory });
      await fee(s, "Admission", [1_000, 1_000], { category_id: compulsory, new_learners_only: true });
      await fee(s, "Interview", [500, 500], { category_id: compulsory, new_learners_only: true });
      const remedial = await fee(s, "Remedial", [1_000, 1_000], { category_id: optional, optional: true });
      const karate = await fee(s, "Karate", [1_500, 1_500], { category_id: optional, optional: true });
      const bus = await fee(s, "Bus band", [3_500, 3_500], { category_id: optional, optional: true });
      const continuing = await learner(s, "continuing");
      const newcomer = await learner(s, "newcomer", { newAdmission: true });
      const withRemedial = await learner(s, "newcomer-remedial", { newAdmission: true });
      const everything = await learner(s, "newcomer-all", { newAdmission: true });
      for (const [lid, fees] of [[withRemedial, [remedial]], [everything, [remedial, karate, bus]]] as const) {
        for (const f of fees) await ok("PUT", `/fees/${f}/choices`, { add: [lid] });
      }
      return { s, compulsory, continuing, newcomer, withRemedial, everything };
    }

    it("per category and per fee, the report equals what the billing run wrote and what the preview said it would", async () => {
      const { s } = await liteView();
      const preview = (await ok("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview as Json;
      expect((await report(s.t[0]))).toMatchObject({ learners_billed: 0, total_minor: 0, by_category: [], by_fee: [] }); // nothing billed yet
      const run = (await ok("POST", "/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201)).billing_run as Json;

      const r = await report(s.t[0]);
      conforms("GET", "/v1/tenants/{tenantId}/finance/reports/fee-structure", { fee_structure_report: r });
      expect(r).toMatchObject({ term_id: s.t[0], academic_year_id: s.year, learners_billed: 4, total_minor: ksh(16_500 + 18_000 + 19_000 + 24_000) });
      expect(r.total_minor).toBe(run.total_minor);
      expect(catRows(r)).toEqual([
        ["Compulsory", 4, ksh(16_500 * 4 + 1_500 * 3)], // every learner pays the 16,500; the three new comers add admission 1,000 + interview 500
        ["Optional", 2, ksh(2 * 1_000 + 1_500 + 3_500)], // remedial x2, karate x1, bus x1: two learners chose anything
      ]);
      expect(feeRows(r)).toEqual([
        ["Compulsory", "Admission", 3, ksh(3_000)],
        ["Compulsory", "Assessment book", 4, ksh(2_000)],
        ["Compulsory", "Coding and robotics", 4, ksh(6_000)],
        ["Compulsory", "Diary", 4, ksh(2_000)],
        ["Compulsory", "Exam", 4, ksh(2_000)],
        ["Compulsory", "French", 4, ksh(2_000)],
        ["Compulsory", "Interview", 3, ksh(1_500)],
        ["Compulsory", "Maintenance", 4, ksh(2_000)],
        ["Compulsory", "School fees", 4, ksh(50_000)],
        ["Optional", "Bus band", 1, ksh(3_500)],
        ["Optional", "Karate", 1, ksh(1_500)],
        ["Optional", "Remedial", 2, ksh(2_000)],
      ]);
      // the preview taken before the run is the same numbers, learners and totals, category by category and fee by fee
      expect(preview.by_category.map((c: Json) => [c.category_name, c.learners, c.total_minor])).toEqual(catRows(r));
      expect(preview.by_fee.map((f: Json) => [f.category_name, f.name, f.learners, f.total_minor])).toEqual(feeRows(r));
      // and the report adds up to the lines in the database, whatever it said
      const db = await owner<{ n: number; total: string }>(
        `SELECT count(DISTINCT i.learner_id)::int AS n, sum(ln.amount_minor) AS total FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND i.voided_at IS NULL`, [s.t[0]]);
      expect([db[0]!.n, Number(db[0]!.total)]).toEqual([r.learners_billed, r.total_minor]);
      expect(r.by_category.reduce((a: number, c: Json) => a + c.total_minor, 0)).toBe(r.total_minor);
      expect(r.by_fee.reduce((a: number, f: Json) => a + f.total_minor, 0)).toBe(r.total_minor);

      // Term 2: the yearly and one-off fees are not billed again, and Term 1's report is untouched by it
      await ok("POST", "/billing-runs", { term_id: s.t[1], due_on: "2035-12-31" }, 201);
      const r2 = await report(s.t[1]);
      expect(r2).toMatchObject({ term_id: s.t[1], learners_billed: 4, total_minor: ksh(15_000 + 15_000 + 16_000 + 21_000) });
      // yearly fees (Maintenance, Assessment book, Diary) and the new comers' one-off fees (Admission, Interview) are not in Term 2
      expect(r2.by_fee.map((f: Json) => f.name)).toEqual(["Coding and robotics", "Exam", "French", "School fees", "Bus band", "Karate", "Remedial"]);
      expect(await report(s.t[0])).toEqual(r);
    });

    it("a voided invoice is not in the report, and a payment changes nothing: it settles an invoice, not a line", async () => {
      const { s, continuing, everything } = await liteView();
      await bill(s.t[0]);
      const before = await report(s.t[0]);
      // a part payment on one invoice
      const paid = await invoiceOf(s.t[0], continuing);
      await ok("POST", "/payments", { invoice_id: paid, amount_minor: ksh(5_000), method: "cash", reference: "RCPT-1" }, 201);
      expect((await ok("GET", `/invoices/${paid}`)).invoice).toMatchObject({ paid_minor: ksh(5_000), status: expect.stringMatching(/part_paid|overdue/) });
      expect(await report(s.t[0])).toEqual(before);
      // void the learner with every choice: their lines leave every figure
      await ok("POST", `/invoices/${await invoiceOf(s.t[0], everything)}/void`, { reason: "Billed in error" });
      const after = await report(s.t[0]);
      expect(after).toMatchObject({ learners_billed: 3, total_minor: before.total_minor - ksh(24_000) });
      expect(catRows(after)).toEqual([["Compulsory", 3, ksh(16_500 * 3 + 1_500 * 2)], ["Optional", 1, ksh(1_000)]]);
      expect(feeRows(after).filter((f: any[]) => f[0] === "Optional")).toEqual([["Optional", "Remedial", 1, ksh(1_000)]]);
    });

    it("headings come in the school's order from the lines, lines without a heading under null last; a later rename or move does not change what was billed", async () => {
      const { s } = await sheet();
      const r = await report(s.t[0]);
      expect(catRows(r)).toEqual([
        ["Registration", 2, ksh(1_000)],
        ["Compulsory", 2, ksh(2 * (12_500 + 500))],
        ["Optional", 1, ksh(1_500)],
        ["Transport", 1, ksh(3_500)],
        [null, 2, ksh(2 * 500)],
      ]);
      expect(r.by_category.map((c: Json) => c.category_order)).toEqual([0, 10, 20, 30, 0]);
      expect(feeRows(r).map((f: any[]) => `${f[0]}/${f[1]}`)).toEqual([
        "Registration/Maintenance", "Compulsory/Exam", "Compulsory/School fees", "Optional/Karate", "Transport/Bus", "null/Apple levy", "null/Zebra levy",
      ]);
      expect(r.total_minor).toBe(ksh(19_000 + 14_000));

      // rename and re-order a heading, rename a fee: the report keeps the heading the lines carry and shows the fee's current name
      const cats = (await ok("GET", "/fee-categories")).fee_categories as Json[];
      await ok("PATCH", `/fee-categories/${cats.find((c) => c.name === "Compulsory")!.id}`, { name: "Required", sort_order: 99 });
      const exam = (await owner<{ fee_id: string }>(`SELECT fee_id FROM finance_fee_items WHERE tenant_id = $1 AND term_id = $2 AND name = 'Exam'`, [A(), s.t[0]]))[0]!.fee_id;
      const patched = await ok("PATCH", `/fees/${exam}`, { name: "Examination" });
      expect(patched.fee.name, JSON.stringify(patched)).toBe("Examination");
      const later = await report(s.t[0]);
      expect(catRows(later)).toEqual(catRows(r));
      expect(feeRows(later).map((f: any[]) => f[1])).toEqual(["Maintenance", "Examination", "School fees", "Karate", "Bus", "Apple levy", "Zebra levy"]);
      expect(later.by_fee.find((f: Json) => f.name === "Examination").fee_id).toBe(exam);
    });

    it("a fee moved to another heading while the term is being billed shows once under each heading, and the totals still add up", async () => {
      const s = await school(1);
      const first = await category("First heading", 1);
      const second = await category("Second heading", 2);
      const f = await fee(s, "Moving fee", [1_000], { category_id: first });
      await learner(s, "early");
      await bill(s.t[0]);
      await ok("PATCH", `/fees/${f}`, { category_id: second });
      await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
      await learner(s, "late");
      await bill(s.t[0]);
      const r = await report(s.t[0]);
      expect(feeRows(r)).toEqual([["First heading", "Moving fee", 1, ksh(1_000)], ["Second heading", "Moving fee", 1, ksh(1_000)]]);
      expect(catRows(r)).toEqual([["First heading", 1, ksh(1_000)], ["Second heading", 1, ksh(1_000)]]);
      expect(r).toMatchObject({ learners_billed: 2, total_minor: ksh(2_000) });
    });

    it("term_id is required and must be a UUID of a term of this school", async () => {
      expect((await api("GET", "/reports/fee-structure")).statusCode).toBe(400);
      expect((await api("GET", "/reports/fee-structure?term_id=not-a-uuid")).statusCode).toBe(400);
      expect((await api("GET", `/reports/fee-structure?term_id=${randomUUID()}`)).statusCode).toBe(404);
    });

    it("a teacher is refused, and a second school can neither read this school's term nor see its numbers", async () => {
      const { s } = await liteView();
      await bill(s.t[0]);
      expect((await api("GET", `/reports/fee-structure?term_id=${s.t[0]}`, undefined, teacher)).statusCode).toBe(403);
      expect((await api("GET", `/reports/fee-structure?term_id=${s.t[0]}`, undefined, adminB, A())).statusCode).toBe(403);
      expect((await api("GET", `/reports/fee-structure?term_id=${s.t[0]}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
      // school B's own term, billed to nobody, reports zeros: nothing of school A leaks into it
      const yearB = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, `FRB${s.tag}`]))[0]!.id;
      const termB = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, yearB, `FRB${s.tag} T1`]))[0]!.id;
      const mine = await api("GET", `/reports/fee-structure?term_id=${termB}`, undefined, adminB, ids.tenantB);
      expect(mine.statusCode, mine.body).toBe(200);
      expect(mine.json().fee_structure_report).toMatchObject({ learners_billed: 0, total_minor: 0, by_category: [], by_fee: [] });
      expect((await api("GET", `/reports/fee-structure?term_id=${termB}`)).statusCode).toBe(404); // and school A cannot read school B's term
    });
  });
});
