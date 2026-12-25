import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * The income and expenditure report and the periods it is chosen from (docs/EXPENSES.md, step 3), and the budget beside its spending (step 4). Who may
 * see it (negative first), the report worked out by hand, its fee payments against the rule of the Collections report, every line against the list it
 * opens, what is owed, and the budget.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const REPORT = "/reports/income-and-expenditure";

describe("income and expenditure report", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  const tokens: Record<string, string> = {};
  /** School A's ready-made categories by name, its year 2026, its three terms and the learners' invoices. */
  const cat: Record<string, string> = {};
  let y2025: string;
  let y2026: string;
  let t1: string;
  let t2: string;
  let t3: string;
  const spec = loadSpec();
  const A = () => ids.tenantA;

  const owner = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<R>(sql, params)).rows;
  /** For rows the guards would stamp or refuse: a payment dated in the past, a prompt that failed. */
  const unguarded = async (sql: string, params: unknown[]) => {
    const c = await ctx.pool.connect();
    try {
      await c.query("BEGIN");
      await c.query("SET LOCAL session_replication_role = replica");
      await c.query(sql, params);
      await c.query("COMMIT");
    } catch (err) {
      await c.query("ROLLBACK");
      throw err;
    } finally {
      c.release();
    }
  };
  const api = (method: "GET" | "POST" | "PATCH" | "PUT", path: string, payload?: unknown, who = "admin", tenant = A()) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { ...(who === "nobody" ? {} : { authorization: `Bearer ${tokens[who]}` }), "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: "GET" | "POST" | "PATCH" | "PUT", path: string, payload?: unknown, status = 200, who = "admin") => {
    const res = await api(method, `/finance${path}`, payload, who);
    expect(res.statusCode, `${who} ${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const conforms = (template: string, body: unknown) => {
    const schema = responseSchema(spec, "GET", `/v1/tenants/{tenantId}/finance${template}`, 200);
    expect(typeof schema, template).toBe("object");
    expect(validate(spec, schema, body), template).toEqual([]);
  };
  const report = async (query: string, who = "admin"): Promise<Json> => {
    const body = await ok("GET", `${REPORT}?${query}`, undefined, 200, who);
    conforms(REPORT, body);
    return body.income_and_expenditure_report;
  };
  /** The lines with money under them, by name. */
  const lines = (r: Json) => Object.fromEntries((r.expenses as Json[]).filter((e) => e.count > 0).map((e) => [e.category_name, e.amount_minor]));

  const spend = async (spent_on: string, name: string, amount: number) =>
    (await ok("POST", "/expenses", { spent_on, category_id: cat[name], amount_minor: ksh(amount), payee: "A supplier", method: "cash" }, 201)).expense as Json;
  const receive = async (received_on: string, amount: number) =>
    (await ok("POST", "/other-income", { received_on, source: "County bursary fund", amount_minor: ksh(amount), method: "bank" }, 201)).other_income_entry as Json;
  let seq = 0;
  /** An invoice of `total` shillings for a new learner. */
  const invoice = async (term: string, total: number, tenant = A()) => {
    const tag = `IE${++seq}${randomUUID().slice(0, 5)}`;
    const one = async (sql: string, params: unknown[]) => (await owner<{ id: string }>(`${sql} RETURNING id`, params))[0]!.id;
    const learner = await one(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female')`, [tenant, tag, `Learner ${tag}`]);
    const item = await one(`INSERT INTO finance_fee_items (tenant_id, term_id, name, amount_minor) VALUES ($1, $2, $3, $4)`, [tenant, term, `Fees ${tag}`, ksh(total)]);
    const id = await one(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31')`, [tenant, learner, term]);
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Fees', $4)`, [tenant, id, item, ksh(total)]);
    return id;
  };
  /** A payment that went through at `at`: recorded by the API, then dated. */
  const pay = async (invoiceId: string, amount: number, at: string) => {
    const id = (await ok("POST", "/payments", { invoice_id: invoiceId, amount_minor: ksh(amount), method: "cash" }, 201)).payment.id as string;
    await unguarded(`UPDATE finance_payments SET created_at = $2, completed_at = $2 WHERE id = $1`, [id, at]);
    return id;
  };
  /** The Collections report's own sum (apps/web, financeReportData.ts): every successful payment, on the Nairobi day it was completed. */
  const collections = async (from: string, to: string) => {
    const day = new Intl.DateTimeFormat("en-CA", { timeZone: "Africa/Nairobi", year: "numeric", month: "2-digit", day: "2-digit" });
    const out = { count: 0, amount_minor: 0 };
    for (let cursor = ""; ; ) {
      const page = await ok("GET", `/payments?status=success&limit=2${cursor && `&cursor=${encodeURIComponent(cursor)}`}`);
      for (const p of page.payments as Json[]) {
        const on = day.format(new Date(p.completed_at ?? p.created_at));
        if (on < from || on > to) continue;
        out.count += 1;
        out.amount_minor += p.amount_minor;
      }
      if (!page.page.next_cursor) return out;
      cursor = page.page.next_cursor;
    }
  };

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const hash = await hashPassword(PASSWORD);
    const login = async (body: Json) => {
      const res = await ctx.app.inject({ method: "POST", url: body.email ? "/v1/auth/login/email" : "/v1/auth/login/login-id", payload: body });
      expect(res.statusCode, res.body).toBe(200);
      return res.json().token as string;
    };
    const user = async (name: string, email: string | null = null) =>
      (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, name]))[0]!.id;
    const member = async (key: string, role: string, loginId: string, area?: string) => {
      const id = await user(`The ${key}`);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [id, A(), role, loginId]);
      if (area) await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3)`, [A(), id, area]);
      tokens[key] = await login({ tenantId: A(), loginId, password: PASSWORD });
    };
    tokens.admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    tokens.teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    tokens.parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    tokens.orgAdmin = await login({ email: "orgadmin@example.com", password: PASSWORD });
    await member("bursar", "staff", "ST-0301", "fees");
    await member("office", "staff", "ST-0302", "people");
    await member("driver", "driver", "DR-0301");
    await member("student", "student", "SD-0301");
    const adminB = await user("Bo Admin", "ie-admin-b@example.com");
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0301')`, [adminB, ids.tenantB]);
    tokens.adminB = await login({ email: "ie-admin-b@example.com", password: PASSWORD });
    for (const r of await owner<{ id: string; name: string }>(`SELECT id, name FROM finance_expense_categories WHERE tenant_id = $1`, [A()])) cat[r.name] = r.id;

    // the calendar of a Kenyan school: the year is the calendar year, with the holidays between and around its three terms
    await owner(`DELETE FROM academic_terms WHERE tenant_id = $1`, [A()]);
    await owner(`DELETE FROM academic_years WHERE tenant_id = $1`, [A()]);
    const year = async (label: string, current: boolean) =>
      (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [A(), label, `${label}-01-01`, `${label}-12-31`, current]))[0]!.id;
    const term = async (yearId: string, index: number, from: string, to: string, current = false) =>
      (await owner<{ id: string }>(
        `INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING id`,
        [A(), yearId, index, `Term ${index}`, from, to, current],
      ))[0]!.id;
    y2025 = await year("2025", false);
    y2026 = await year("2026", true);
    t3 = await term(y2026, 3, "2026-08-31", "2026-10-30");
    t1 = await term(y2026, 1, "2026-01-05", "2026-04-03", true);
    t2 = await term(y2026, 2, "2026-05-04", "2026-08-07");
  }, 240_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test starts with no money at all and only the ready-made categories, none of them archived
  beforeEach(async () => {
    await owner(`DELETE FROM finance_expenses`);
    await owner(`DELETE FROM finance_other_income`);
    await owner(`DELETE FROM finance_expense_budgets`);
    await owner(`DELETE FROM finance_expense_categories WHERE created_by IS NOT NULL`);
    await owner(`UPDATE finance_expense_categories SET archived_at = NULL WHERE archived_at IS NOT NULL`);
    for (const table of ["finance_payments", "finance_invoice_lines", "finance_invoices"]) await unguarded(`DELETE FROM ${table} WHERE tenant_id = $1`, [A()]);
  });

  // ------------------------------------------------------------------------------------------------ who
  it("is refused to a teacher, staff without the Fees area, a driver, a parent, a student, an organisation administrator without a delegation and another school's administrator", async () => {
    await spend("2026-02-10", "Food", 1_500);
    for (const path of ["/periods", `${REPORT}?term_id=${t1}`, REPORT]) {
      for (const who of ["teacher", "office", "driver", "parent", "student", "orgAdmin", "adminB"]) {
        expect((await api("GET", `/finance${path}`, undefined, who)).statusCode, `${who} ${path}`).toBe(403);
      }
      expect((await api("GET", `/finance${path}`, undefined, "nobody")).statusCode, path).toBe(401);
    }
  });

  it("needs the right to read the fees besides the right to read expenses", async () => {
    await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('driver', 'resource.expense.read')`);
    try {
      expect((await api("GET", "/finance/periods", undefined, "driver")).statusCode).toBe(200);
      expect((await api("GET", `/finance${REPORT}?term_id=${t1}`, undefined, "driver")).statusCode).toBe(403);
    } finally {
      await owner(`DELETE FROM role_permissions WHERE role = 'driver' AND permission_code = 'resource.expense.read'`);
    }
  });

  it("a bursar, who may not read the academic calendar, chooses a period and reads the report", async () => {
    expect((await api("GET", "/academic-terms", undefined, "bursar")).statusCode).toBe(403);
    const periods = await ok("GET", "/periods", undefined, 200, "bursar");
    const current = (periods.academic_years as Json[]).flatMap((y) => y.terms as Json[]).find((t) => t.is_current)!;
    await spend(current.starts_on, "Food", 1_500);
    expect(await report(`term_id=${current.id}`, "bursar")).toEqual(await report(`term_id=${t1}`));
    expect((await report(`term_id=${current.id}`, "bursar")).total_spent_minor).toBe(ksh(1_500));
  });

  // ------------------------------------------------------------------------------------------------ periods
  it("lists the years newest first, each with its terms in order, without an archived term", async () => {
    const dates = { starts_on: "2025-05-05", ends_on: "2025-08-01" };
    const archived = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on, archived_at) VALUES ($1, $2, 2, 'Made by mistake', $3, $4, now()) RETURNING id`, [A(), y2025, dates.starts_on, dates.ends_on]))[0]!.id;
    const body = await ok("GET", "/periods");
    conforms("/periods", body);
    expect(body.academic_years).toEqual([
      {
        id: y2026, label: "2026", starts_on: "2026-01-01", ends_on: "2026-12-31", is_current: true,
        terms: [
          { id: t1, label: "Term 1", starts_on: "2026-01-05", ends_on: "2026-04-03", is_current: true },
          { id: t2, label: "Term 2", starts_on: "2026-05-04", ends_on: "2026-08-07", is_current: false },
          { id: t3, label: "Term 3", starts_on: "2026-08-31", ends_on: "2026-10-30", is_current: false },
        ],
      },
      { id: y2025, label: "2025", starts_on: "2025-01-01", ends_on: "2025-12-31", is_current: false, terms: [] },
    ]);
    await owner(`DELETE FROM academic_terms WHERE id = $1`, [archived]);
  });

  // ------------------------------------------------------------------------------------------------ the figures
  it("adds up what came in and what was spent, by the term, the year and two days", async () => {
    const inv = await invoice(t1, 50_000);
    await pay(inv, 20_000, "2026-01-10T07:00:00Z");
    await pay(inv, 5_000, "2026-04-20T07:00:00Z"); // in the April holiday, for Term 1
    await receive("2026-02-01", 8_000);
    await receive("2026-12-05", 1_000); // in the December holiday
    await spend("2026-01-30", "Salaries", 12_000);
    await spend("2026-02-27", "Salaries", 12_000);
    await spend("2026-02-03", "Food", 1_500.5);
    await spend("2026-04-15", "Repairs", 700); // in the April holiday

    const term = await report(`term_id=${t1}`);
    expect(term).toMatchObject({
      from: "2026-01-05", to: "2026-04-03", term_id: t1, term_label: "Term 1", academic_year_id: y2026, academic_year_label: "2026",
      fee_payments: { count: 1, amount_minor: ksh(20_000) },
      other_income: { count: 1, amount_minor: ksh(8_000) },
      total_income_minor: ksh(28_000),
      total_spent_minor: ksh(25_500.5),
      left_over_minor: ksh(2_499.5),
      first_expense_on: "2026-01-30",
    });
    expect(term.expenses.find((e: Json) => e.category_name === "Salaries")).toEqual({ category_id: cat.Salaries, category_name: "Salaries", archived: false, count: 2, amount_minor: ksh(24_000), budget_minor: null });
    expect(lines(term)).toEqual({ Salaries: ksh(24_000), Food: ksh(1_500.5) });

    const year = await report(`academic_year_id=${y2026}`);
    expect(year).toMatchObject({
      from: "2026-01-01", to: "2026-12-31", term_id: null, term_label: null, academic_year_id: y2026, academic_year_label: "2026",
      fee_payments: { count: 2, amount_minor: ksh(25_000) },
      other_income: { count: 2, amount_minor: ksh(9_000) },
      total_income_minor: ksh(34_000),
      total_spent_minor: ksh(26_200.5),
      left_over_minor: ksh(7_799.5),
    });
    expect(lines(year)).toEqual({ Salaries: ksh(24_000), Food: ksh(1_500.5), Repairs: ksh(700) });

    // two days, both counted: the April holiday
    const holiday = await report("from=2026-04-15&to=2026-04-20");
    expect(holiday).toMatchObject({
      from: "2026-04-15", to: "2026-04-20", term_id: null, academic_year_id: null, academic_year_label: null,
      fee_payments: { count: 1, amount_minor: ksh(5_000) }, other_income: { count: 0, amount_minor: 0 }, total_spent_minor: ksh(700),
    });
    expect((await report("from=2026-04-16&to=2026-04-19"))).toMatchObject({ fee_payments: { count: 0 }, total_spent_minor: 0, left_over_minor: 0 });
  });

  it("says a loss with a minus, and an empty period with nothing", async () => {
    await spend("2026-02-03", "Food", 900);
    expect(await report(`term_id=${t1}`)).toMatchObject({ total_income_minor: 0, total_spent_minor: ksh(900), left_over_minor: -ksh(900) });
    const none = await report(`term_id=${t2}`);
    expect(none).toMatchObject({ fee_payments: { count: 0, amount_minor: 0 }, other_income: { count: 0, amount_minor: 0 }, total_income_minor: 0, total_spent_minor: 0, left_over_minor: 0 });
    // every category is there, with nothing under it: what is missing can be seen
    expect(none.expenses.map((e: Json) => e.category_name)).toEqual((await ok("GET", "/expense-categories")).expense_categories.map((c: Json) => c.name));
    expect(none.expenses.every((e: Json) => e.count === 0 && e.amount_minor === 0)).toBe(true);
  });

  it("the fee payments come to the Collections report's total for the same days, also around midnight in Nairobi", async () => {
    const inv = await invoice(t1, 900_000);
    const other = await invoice(t2, 900_000);
    const at: Array<[string, number]> = [
      ["2026-01-04T20:59:59Z", 1], // 23:59:59 on 4 January: the day before Term 1
      ["2026-01-04T21:00:00Z", 20], // midnight, the first moment of Term 1
      ["2026-02-14T09:30:00Z", 300],
      ["2026-04-03T20:59:59Z", 4_000], // the last second of Term 1
      ["2026-04-03T21:00:00Z", 50_000], // the day after it
      ["2025-12-31T20:59:59Z", 100_000], // the last second of 2025
      ["2026-12-31T20:59:59Z", 200_000], // the last second of 2026
    ];
    for (const [when, amount] of at) await pay(inv, amount, when);
    await pay(other, 7, "2026-02-20T09:00:00Z"); // paid in Term 1 on a Term 2 invoice: money counts when it is paid
    // M-Pesa money of which a part found nothing left to pay: all of it came in
    const more = await pay(other, 500, "2026-02-21T09:00:00Z");
    await unguarded(`UPDATE finance_payments SET applied_minor = 20000 WHERE id = $1`, [more]);
    // prompts that did not go through, on a day of the term
    for (const status of ["failed", "cancelled", "timeout"]) {
      await unguarded(
        `INSERT INTO finance_payments (tenant_id, invoice_id, amount_minor, method, status, msisdn, failure_reason, created_at, completed_at)
         VALUES ($1, $2, 99900, 'mpesa', $3, '254712345678', 'timeout', '2026-02-14T09:00:00Z', '2026-02-14T09:01:00Z')`,
        [A(), inv, status],
      );
    }
    const term = await report(`term_id=${t1}`);
    expect(term.fee_payments).toEqual({ count: 5, amount_minor: ksh(4_827) });
    for (const [query, from, to] of [
      [`term_id=${t1}`, "2026-01-05", "2026-04-03"],
      [`academic_year_id=${y2026}`, "2026-01-01", "2026-12-31"],
      [`academic_year_id=${y2025}`, "2025-01-01", "2025-12-31"],
      ["from=2026-04-04&to=2026-04-04", "2026-04-04", "2026-04-04"],
      ["from=2026-01-04&to=2026-02-14", "2026-01-04", "2026-02-14"],
    ] as const) {
      const r = await report(query);
      expect([r.from, r.to], query).toEqual([from, to]);
      expect(r.fee_payments, query).toEqual(await collections(from, to));
    }
  });

  it("a payment counts on the day of the school's own calendar", async () => {
    await pay(await invoice(t1, 1_000), 1_000, "2026-01-04T22:00:00Z"); // 5 January in Nairobi, still 4 January in London
    expect((await report(`term_id=${t1}`)).fee_payments.count).toBe(1);
    await owner(`UPDATE tenants SET timezone = 'Europe/London' WHERE id = $1`, [A()]);
    try {
      expect((await report(`term_id=${t1}`)).fee_payments.count).toBe(0);
    } finally {
      await owner(`UPDATE tenants SET timezone = 'Africa/Nairobi' WHERE id = $1`, [A()]);
    }
  });

  it("every line comes to the total of the list it opens; a cancelled entry leaves the figures and a corrected one moves with its day, category and amount", async () => {
    await receive("2026-02-01", 8_000);
    const wrongIncome = await receive("2026-02-02", 3_000);
    await spend("2026-01-05", "Food", 100);
    await spend("2026-04-03", "Food", 20);
    await spend("2026-04-04", "Food", 5_000); // the day after the term
    await spend("2026-02-01", "Rent", 40_000);
    const wrong = await spend("2026-02-01", "Repairs", 700);
    const moved = await spend("2026-02-01", "Repairs", 60);
    const agrees = async () => {
      const r = await report(`term_id=${t1}`);
      for (const e of r.expenses as Json[]) {
        const list = await ok("GET", `/expenses?from=${r.from}&to=${r.to}&category_id=${e.category_id}&voided=false`);
        expect({ count: e.count, amount_minor: e.amount_minor, voided_count: 0 }, e.category_name).toEqual(list.totals);
      }
      const all = await ok("GET", `/expenses?from=${r.from}&to=${r.to}`);
      expect(r.total_spent_minor).toBe(all.totals.amount_minor);
      const income = await ok("GET", `/other-income?from=${r.from}&to=${r.to}&voided=false`);
      expect({ ...r.other_income, voided_count: 0 }).toEqual(income.totals);
      return r;
    };
    expect(lines(await agrees())).toEqual({ Food: ksh(120), Rent: ksh(40_000), Repairs: ksh(760) });
    await ok("POST", `/expenses/${wrong.id}/void`, { reason: "Recorded twice" });
    await ok("POST", `/other-income/${wrongIncome.id}/void`, { reason: "Recorded twice" });
    await ok("PATCH", `/expenses/${moved.id}`, { category_id: cat["Transport and fuel"], amount_minor: ksh(65) });
    const after = await agrees();
    expect(lines(after)).toEqual({ Food: ksh(120), "Transport and fuel": ksh(65), Rent: ksh(40_000) });
    expect(after.other_income).toEqual({ count: 1, amount_minor: ksh(8_000) });
    await ok("PATCH", `/expenses/${moved.id}`, { spent_on: "2026-04-04" });
    expect(lines(await agrees())).toEqual({ Food: ksh(120), Rent: ksh(40_000) });
  });

  it("an archived category keeps its line for the periods it was used in, under its name now", async () => {
    await spend("2026-02-01", "Rent", 40_000);
    await ok("PATCH", `/expense-categories/${cat.Rent}`, { name: "Rent and rates", archived: true });
    try {
      expect((await report(`term_id=${t1}`)).expenses.find((e: Json) => e.category_id === cat.Rent)).toEqual({ category_id: cat.Rent, category_name: "Rent and rates", archived: true, count: 1, amount_minor: ksh(40_000), budget_minor: null });
      expect((await report(`term_id=${t2}`)).expenses.some((e: Json) => e.category_id === cat.Rent)).toBe(false);
    } finally {
      await ok("PATCH", `/expense-categories/${cat.Rent}`, { name: "Rent", archived: false });
    }
  });

  it("names the day of the first expense ever recorded, so a year with missing months is not taken for a full one", async () => {
    expect((await report(`academic_year_id=${y2026}`)).first_expense_on).toBeNull();
    await spend("2026-09-01", "Food", 100);
    const mistake = await spend("2025-03-01", "Food", 100);
    expect((await report(`academic_year_id=${y2026}`)).first_expense_on).toBe("2025-03-01");
    await ok("POST", `/expenses/${mistake.id}/void`, { reason: "The wrong year" });
    for (const query of [`academic_year_id=${y2026}`, `term_id=${t1}`, "from=2026-10-01&to=2026-10-31"]) expect((await report(query)).first_expense_on, query).toBe("2026-09-01");
  });

  // ------------------------------------------------------------------------------------------------ what is owed
  it("gives what is still owed on the period's terms apart, by the rule of the Fee balances report, and in no total", async () => {
    const paid = await invoice(t1, 1_000);
    await pay(paid, 1_000, "2026-01-10T07:00:00Z");
    const part = await invoice(t1, 10_000);
    await pay(part, 4_000, "2026-01-10T07:00:00Z");
    await invoice(t1, 300);
    await invoice(t2, 20_000);
    await ok("POST", `/invoices/${await invoice(t1, 77_000)}/void`, { reason: "Billed by mistake" });
    const today = (await owner<{ d: string }>(`SELECT (now() AT TIME ZONE 'Africa/Nairobi')::date::text AS d`))[0]!.d;

    const term = await report(`term_id=${t1}`);
    expect(term.unpaid_fees).toEqual({ as_of: today, invoices: 2, amount_minor: ksh(6_300), terms: [{ term_id: t1, label: "Term 1", academic_year_label: "2026", amount_minor: ksh(6_300) }] });
    expect(term).toMatchObject({ total_income_minor: ksh(5_000), left_over_minor: ksh(5_000) });
    const listed = (await ok("GET", `/invoices?termId=${t1}&limit=200`)).invoices as Json[];
    expect(listed.filter((i) => i.voided_at === null).reduce((n, i) => n + i.balance_minor, 0)).toBe(ksh(6_300));

    expect((await report(`academic_year_id=${y2026}`)).unpaid_fees).toMatchObject({
      invoices: 3, amount_minor: ksh(26_300), terms: [{ term_id: t1, amount_minor: ksh(6_300) }, { term_id: t2, amount_minor: ksh(20_000) }, { term_id: t3, amount_minor: 0 }],
    });
    // two days: the terms they touch, by a single day too; none when they fall in a holiday
    expect((await report("from=2026-04-03&to=2026-05-04")).unpaid_fees.terms.map((t: Json) => t.term_id)).toEqual([t1, t2]);
    expect((await report("from=2026-04-04&to=2026-05-03")).unpaid_fees).toBeNull();
    expect((await report(`academic_year_id=${y2025}`)).unpaid_fees).toBeNull();
  });

  // ------------------------------------------------------------------------------------------------ what it is asked for
  it("wants exactly one period, of this school", async () => {
    const refused: Array<[string, string]> = [
      ["", "one period"],
      [`term_id=${t1}&academic_year_id=${y2026}`, "one period"],
      [`term_id=${t1}&from=2026-01-01&to=2026-01-31`, "one period"],
      [`academic_year_id=${y2026}&to=2026-01-31`, "one period"],
      ["from=2026-01-01", "both required"],
      ["to=2026-01-31", "both required"],
      ["from=2026-02-01&to=2026-01-31", "on or before"],
      ["from=2026-02-30&to=2026-03-31", "calendar date"],
      ["from=01/02/2026&to=2026-03-31", "calendar date"],
      ["term_id=1", "UUID"],
      ["academic_year_id=2026", "UUID"],
    ];
    for (const [query, why] of refused) {
      const res = await api("GET", `/finance${REPORT}?${query}`);
      expect(res.statusCode, `${query} ${res.body}`).toBe(400);
      expect(res.body, query).toContain(why);
    }
    for (const query of [`term_id=${randomUUID()}`, `academic_year_id=${randomUUID()}`]) expect((await api("GET", `/finance${REPORT}?${query}`)).statusCode, query).toBe(404);
  });

  it("another school finds only its own money, and none of this school's periods", async () => {
    const inv = await invoice(t1, 1_000);
    await pay(inv, 1_000, "2026-01-10T07:00:00Z");
    await spend("2026-02-01", "Food", 100);
    await receive("2026-02-01", 100);
    const asB = (path: string) => api("GET", `/finance${path}`, undefined, "adminB", ids.tenantB);
    for (const query of [`term_id=${t1}`, `academic_year_id=${y2026}`]) expect((await asB(`${REPORT}?${query}`)).statusCode, query).toBe(404);
    const theirs = (await asB(`${REPORT}?from=2026-01-01&to=2026-12-31`)).json().income_and_expenditure_report as Json;
    expect(theirs).toMatchObject({ total_income_minor: 0, total_spent_minor: 0, first_expense_on: null });
    expect(theirs.expenses.some((e: Json) => Object.values(cat).includes(e.category_id))).toBe(false);
    expect(theirs.unpaid_fees?.terms.some((t: Json) => [t1, t2, t3].includes(t.term_id)) ?? false).toBe(false);
    expect((await asB("/periods")).json().academic_years.some((y: Json) => [y2025, y2026].includes(y.id))).toBe(false);
  });

  it("changes nothing", async () => {
    await pay(await invoice(t1, 1_000), 400, "2026-01-10T07:00:00Z");
    await spend("2026-02-01", "Food", 100);
    const all = async () => (await owner<{ all: string }>(`SELECT md5(concat_ws('#', (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_payments x), (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_invoices x), (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_expenses x), (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_expense_categories x))) AS all`))[0]!.all;
    const before = await all();
    await report(`term_id=${t1}`);
    await ok("GET", "/periods");
    expect(await all()).toBe(before);
  });

  // ------------------------------------------------------------------------------------------------ the budget (migration 214)
  const budget = async (year: string, who = "admin") => {
    const body = await ok("GET", `/expense-budget?academic_year_id=${year}`, undefined, 200, who);
    conforms("/expense-budget", body);
    return body.expense_budget as Json;
  };
  const setBudget = async (year: string, amounts: Record<string, number | null>, who = "admin", status = 200) =>
    (await ok("PUT", "/expense-budget", { academic_year_id: year, amounts: Object.entries(amounts).map(([name, amount]) => ({ category_id: cat[name], amount_minor: amount === null ? null : ksh(amount) })) }, status, who)).expense_budget as Json;
  /** The categories with a budget, by name. */
  const budgets = (b: Json, key = "categories") => Object.fromEntries((b[key] as Json[]).filter((c) => c.budget_minor !== null).map((c) => [c.category_name, c.budget_minor]));
  const changes = async () => (await owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'finance.expense_budget.changed' ORDER BY occurred_at, id`, [A()])).map((r) => r.detail);

  it("the budget is read and set by administrators and holders of the Fees area, and refused to everyone else", async () => {
    const body = { academic_year_id: y2026, amounts: [{ category_id: cat.Food, amount_minor: ksh(100) }] };
    for (const who of ["teacher", "office", "driver", "parent", "student", "orgAdmin", "adminB"]) {
      expect((await api("GET", `/finance/expense-budget?academic_year_id=${y2026}`, undefined, who)).statusCode, `${who} reads`).toBe(403);
      expect((await api("PUT", "/finance/expense-budget", body, who)).statusCode, `${who} sets`).toBe(403);
    }
    expect((await api("GET", `/finance/expense-budget?academic_year_id=${y2026}`, undefined, "nobody")).statusCode).toBe(401);
    expect((await api("PUT", "/finance/expense-budget", body, "nobody")).statusCode).toBe(401);
    expect(await budget(y2026)).toMatchObject({ total_budget_minor: null, changed_at: null, changed_by_name: null });
    await setBudget(y2026, { Food: 90_000 }, "bursar");
    expect(await budget(y2026, "bursar")).toMatchObject({ total_budget_minor: ksh(90_000), changed_by_name: "The bursar" });

    // reading alone sets nothing
    await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('driver', 'resource.expense.read')`);
    try {
      expect((await api("GET", `/finance/expense-budget?academic_year_id=${y2026}`, undefined, "driver")).statusCode).toBe(200);
      expect((await api("PUT", "/finance/expense-budget", body, "driver")).statusCode).toBe(403);
    } finally {
      await owner(`DELETE FROM role_permissions WHERE role = 'driver' AND permission_code = 'resource.expense.read'`);
    }
    expect(budgets(await budget(y2026))).toEqual({ Food: ksh(90_000) });
  });

  it("sets, changes and takes away one amount for a category in a year, and leaves the others as they are", async () => {
    const first = await setBudget(y2026, { Food: 120_000, Rent: 0, Salaries: 600_000.5 });
    expect(first).toMatchObject({ academic_year_id: y2026, academic_year_label: "2026", from: "2026-01-01", to: "2026-12-31", total_budget_minor: ksh(720_000.5), total_spent_minor: 0, changed_by_name: "Admin A" });
    expect(budgets(first)).toEqual({ Salaries: ksh(600_000.5), Food: ksh(120_000), Rent: 0 });
    // every category in use is there, in the school's order, with or without a budget
    expect(first.categories.map((c: Json) => c.category_name)).toEqual((await ok("GET", "/expense-categories?archived=false")).expense_categories.map((c: Json) => c.name));

    // another person changes one of them, for this year only
    const second = await setBudget(y2026, { Food: 130_000 }, "bursar");
    expect(budgets(second)).toEqual({ Salaries: ksh(600_000.5), Food: ksh(130_000), Rent: 0 });
    expect(second.changed_by_name).toBe("The bursar");
    expect(second).toEqual(await budget(y2026));
    expect(budgets(await budget(y2025))).toEqual({});

    // taken away: no budget, which is not a budget of nothing; it can be set again
    expect(budgets(await setBudget(y2026, { Food: null, Salaries: null }))).toEqual({ Rent: 0 });
    expect((await budget(y2026)).total_budget_minor).toBe(0);
    const none = await setBudget(y2026, { Rent: null }, "bursar");
    expect(none).toMatchObject({ total_budget_minor: null, changed_by_name: "The bursar" });
    expect(budgets(await setBudget(y2026, { Food: 5 }))).toEqual({ Food: ksh(5) });
  });

  it("writes in the audit log what each amount was and became, and nothing when nothing changed", async () => {
    const before = (await changes()).length;
    await setBudget(y2026, { Food: 100, Rent: null });
    const at = (await budget(y2026)).changed_at;
    await setBudget(y2026, { Food: 100, Rent: null }, "bursar"); // the same again
    expect((await budget(y2026)).changed_at).toBe(at);
    await setBudget(y2026, { Food: 250, Rent: 40 });
    expect((await changes()).slice(before)).toEqual([
      { academicYearId: y2026, changed: [{ categoryId: cat.Food, from: null, to: ksh(100) }] },
      { academicYearId: y2026, changed: [{ categoryId: cat.Food, from: ksh(100), to: ksh(250) }, { categoryId: cat.Rent, from: null, to: ksh(40) }] },
    ]);
  });

  it("stands beside what was spent in the year, which is what the report's year view says", async () => {
    await setBudget(y2026, { Food: 1_000, Repairs: 500 });
    await setBudget(y2025, { Food: 77 });
    await spend("2026-01-01", "Food", 700);
    await spend("2026-04-15", "Food", 400); // in the April holiday: over the budget, and nothing stops it
    await spend("2026-08-20", "Rent", 9_000);
    await spend("2025-12-31", "Food", 5); // the last day of the year before
    const wrong = await spend("2026-02-01", "Repairs", 300);
    await ok("POST", `/expenses/${wrong.id}/void`, { reason: "Recorded twice" });

    const b = await budget(y2026);
    expect(b).toMatchObject({ total_budget_minor: ksh(1_500), total_spent_minor: ksh(10_100) });
    expect((b.categories as Json[]).filter((c) => c.count > 0 || c.budget_minor !== null).map((c) => [c.category_name, c.budget_minor, c.count, c.amount_minor])).toEqual([
      ["Food", ksh(1_000), 2, ksh(1_100)],
      ["Repairs", ksh(500), 0, 0],
      ["Rent", null, 1, ksh(9_000)],
    ]);
    expect(await budget(y2025)).toMatchObject({ total_budget_minor: ksh(77), total_spent_minor: ksh(5) });
    const year = await report(`academic_year_id=${y2026}`);
    expect(year.expenses).toEqual(b.categories);
    expect(year).toMatchObject({ total_budget_minor: ksh(1_500), total_spent_minor: ksh(10_100) });

    // a term has no budget, and neither have chosen days, even those of the whole year
    for (const query of [`term_id=${t1}`, "from=2026-01-01&to=2026-12-31"]) {
      const r = await report(query);
      expect(r.total_budget_minor, query).toBeNull();
      expect(budgets(r, "expenses"), query).toEqual({});
    }
  });

  it("an archived category keeps its budget, and is listed for it", async () => {
    await setBudget(y2026, { Rent: 40_000 });
    await ok("PATCH", `/expense-categories/${cat.Rent}`, { archived: true });
    try {
      expect((await budget(y2026)).categories.find((c: Json) => c.category_id === cat.Rent)).toMatchObject({ archived: true, budget_minor: ksh(40_000), count: 0 });
      expect((await report(`academic_year_id=${y2026}`)).expenses.some((e: Json) => e.category_id === cat.Rent)).toBe(true);
      expect((await report(`term_id=${t1}`)).expenses.some((e: Json) => e.category_id === cat.Rent)).toBe(false);
      expect((await setBudget(y2026, { Rent: null })).categories.some((c: Json) => c.category_id === cat.Rent)).toBe(false);
    } finally {
      await ok("PATCH", `/expense-categories/${cat.Rent}`, { archived: false });
    }
  });

  it("takes only this school's years and categories, each category once, and amounts from nothing to an expense's own limit", async () => {
    const theirs = (await owner<{ id: string }>(`SELECT id FROM finance_expense_categories WHERE tenant_id = $1 AND name = 'Food'`, [ids.tenantB]))[0]!.id;
    const theirYear = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, '2031', '2031-01-01', '2031-12-31') RETURNING id`, [ids.tenantB]))[0]!.id;
    const food = (amount_minor: unknown) => ({ category_id: cat.Food, amount_minor });
    const refused: Array<[unknown, number, string]> = [
      [{ academic_year_id: y2026, amounts: [food(ksh(1)), { category_id: theirs, amount_minor: ksh(1) }] }, 404, "Expense category not found"],
      [{ academic_year_id: y2026, amounts: [food(ksh(1)), { category_id: randomUUID(), amount_minor: null }] }, 404, "Expense category not found"],
      [{ academic_year_id: theirYear, amounts: [food(ksh(1))] }, 404, "year not found"],
      [{ academic_year_id: y2026, amounts: [food(ksh(1)), food(ksh(2))] }, 400, "once"],
      [{ academic_year_id: y2026, amounts: [food(-1)] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [food(1.5)] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [food(100_000_000_001)] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [food("100")] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [{ category_id: cat.Food }] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [] }, 400, ""],
      [{ academic_year_id: y2026, amounts: Array.from({ length: 201 }, () => ({ category_id: randomUUID(), amount_minor: 1 })) }, 400, ""],
      [{ amounts: [food(ksh(1))] }, 400, ""],
      [{ academic_year_id: y2026, amounts: [food(ksh(1))], note: "x" }, 400, ""],
    ];
    for (const [body, status, says] of refused) {
      const res = await api("PUT", "/finance/expense-budget", body);
      expect(res.statusCode, JSON.stringify(body).slice(0, 200)).toBe(status);
      expect(res.json().error.message.toLowerCase()).toContain(says.toLowerCase());
    }
    for (const [query, status] of [["", 400], ["academic_year_id=2026", 400], [`academic_year_id=${theirYear}`, 404], [`academic_year_id=${randomUUID()}`, 404]] as const) {
      expect((await api("GET", `/finance/expense-budget?${query}`)).statusCode, query).toBe(status);
    }
    // none of it was kept, and the most that may be planned is
    expect(await budget(y2026)).toMatchObject({ total_budget_minor: null, changed_at: null });
    expect(budgets(await setBudget(y2026, { Food: 1_000_000_000 }))).toEqual({ Food: 100_000_000_000 });
    await owner(`DELETE FROM academic_years WHERE id = $1`, [theirYear]);
  });

  it("people who set the same amounts at the same moment take turns: one of them is kept whole, and the log says what each one replaced", async () => {
    const before = (await changes()).length;
    const six = [1, 2, 3, 4, 5, 6];
    // every other one names the two categories the other way round: without turns, two of them could wait for each other for ever
    const amounts = (n: number) => [{ category_id: cat.Food, amount_minor: ksh(n) }, { category_id: cat.Rent, amount_minor: ksh(10 * n) }];
    const all = await Promise.all(six.map((n) => api("PUT", "/finance/expense-budget", { academic_year_id: y2026, amounts: n % 2 ? amounts(n) : amounts(n).reverse() })));
    expect(all.map((r) => r.statusCode)).toEqual(six.map(() => 200));
    expect(await owner(`SELECT count(*)::int AS n FROM finance_expense_budgets WHERE tenant_id = $1`, [A()])).toEqual([{ n: 2 }]);
    const kept = budgets(await budget(y2026));
    expect(kept.Rent).toBe(10 * kept.Food);

    // each change starts from the amount another one left, the first from none; only the last one's amount was replaced by nobody
    const made = (await changes()).slice(before).map((d) => (d.changed as Json[]).find((c) => c.categoryId === cat.Food)!);
    expect(made).toHaveLength(six.length);
    expect(new Set(made.map((c) => c.from)).size).toBe(six.length);
    expect(made.map((c) => c.to).filter((to) => !made.some((c) => c.from === to))).toEqual([kept.Food]);
  });
});
