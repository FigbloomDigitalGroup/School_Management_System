import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { MAX_EXPENSE_CATEGORIES } from "../src/modules/finance/expenses.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";
import { loadSpec, responseSchema, validate } from "./support/openapiConformance.js";

/**
 * Expenses and other income (docs/EXPENSES.md, migration 213): what the school has paid out and what it received besides fees. Who may see
 * and record them (negative first), the categories, recording, correcting and cancelling an entry, the lists and their totals, and what the
 * database refuses whatever the code above it does.
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PATCH";
type Call = [Method, string, unknown];
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;
const READY_MADE = [
  "Salaries",
  "Food",
  "Transport and fuel",
  "Water, power and internet",
  "Repairs",
  "Teaching materials",
  "Office and printing",
  "Cleaning and security",
  "Exams and activities",
  "Rent",
  "Licences and insurance",
  "Bank charges",
  "Refunds to parents",
  "Other",
];

describe("expenses and other income", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  const tokens: Record<string, string> = {};
  const people: Record<string, string> = {};
  /** The ready-made categories of school A by name. */
  const cat: Record<string, string> = {};
  const spec = loadSpec();
  const T = "/v1/tenants/{tenantId}/finance";
  const A = () => ids.tenantA;

  const owner = async <R extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<R>(sql, params)).rows;
  const asApp = <R>(tenant: string, fn: (tx: Tx) => Promise<R>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const api = (method: Method, path: string, payload?: unknown, who = "admin", tenant = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}/finance${path}`,
      headers: { ...(who === "nobody" ? {} : { authorization: `Bearer ${tokens[who]}` }), "x-tenant-id": tenant, ...headers },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const ok = async (method: Method, path: string, payload?: unknown, status = 200, who = "admin") => {
    const res = await api(method, path, payload, who);
    expect(res.statusCode, `${who} ${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const conforms = (method: Method, template: string, body: unknown, status = 200) => {
    const schema = responseSchema(spec, method, `${T}${template}`, status);
    expect(typeof schema, template).toBe("object");
    const errs = validate(spec, schema, body);
    expect(errs, `${template}: ${errs.join("; ")}`).toEqual([]);
  };

  const anExpense = (over: Json = {}): Json => ({ spent_on: "2026-02-10", category_id: cat.Food, amount_minor: ksh(1_500), payee: "Mwea Rice Millers", method: "mpesa", ...over });
  const anIncome = (over: Json = {}): Json => ({ received_on: "2026-02-10", source: "County bursary fund", amount_minor: ksh(50_000), method: "bank", ...over });
  const spend = async (over: Json = {}, who = "admin") => (await ok("POST", "/expenses", anExpense(over), 201, who)).expense as Json;
  const receive = async (over: Json = {}, who = "admin") => (await ok("POST", "/other-income", anIncome(over), 201, who)).other_income_entry as Json;
  const category = async (name: string) => (await ok("POST", "/expense-categories", { name }, 201)).expense_category as Json;
  const listed = async (query = "") => (await ok("GET", `/expenses${query}`)) as Json;

  const everyRoute = (c: string, e: string, i: string): Call[] => [
    ["GET", "/expense-categories", undefined],
    ["POST", "/expense-categories", { name: "Not allowed" }],
    ["PATCH", `/expense-categories/${c}`, { name: "Not allowed" }],
    ["GET", "/expenses", undefined],
    ["POST", "/expenses", { ...anExpense({ category_id: c }), payee: "Not allowed" }],
    ["PATCH", `/expenses/${e}`, { payee: "Not allowed" }],
    ["POST", `/expenses/${e}/void`, { reason: "Not allowed" }],
    ["GET", "/other-income", undefined],
    ["POST", "/other-income", { ...anIncome(), source: "Not allowed" }],
    ["PATCH", `/other-income/${i}`, { source: "Not allowed" }],
    ["POST", `/other-income/${i}/void`, { reason: "Not allowed" }],
  ];
  /** Every row of the three tables, as one value to compare. */
  const everything = async () =>
    (
      await owner<{ all: string }>(
        `SELECT md5(concat_ws('#',
           (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_expense_categories x),
           (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_expenses x),
           (SELECT string_agg(to_jsonb(x)::text, '|' ORDER BY x.id) FROM finance_other_income x))) AS all`,
      )
    )[0]!.all;
  /** When the current test started, by the database's clock: the audit log is append-only, so each test reads its own part. */
  let since = new Date(0);
  const events = () =>
    owner<{ event_type: string; actor_user_id: string; detail: Json }>(
      `SELECT event_type, actor_user_id, detail FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'finance.%' AND occurred_at >= $2 ORDER BY occurred_at, id`,
      [A(), since],
    );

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
    const member = async (key: string, role: string, loginId: string, name: string) => {
      const id = await user(name);
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [id, A(), role, loginId]);
      people[key] = id;
      tokens[key] = await login({ tenantId: A(), loginId, password: PASSWORD });
    };
    tokens.admin = await login({ email: "admin-a@example.com", password: PASSWORD });
    tokens.teacher = await login({ tenantId: A(), loginId: "TC-0001", password: PASSWORD });
    tokens.parent = await login({ tenantId: A(), loginId: "PT-0001", password: PASSWORD });
    tokens.orgAdmin = await login({ email: "orgadmin@example.com", password: PASSWORD });
    // the bursar: other staff holding the Fees area directly
    await member("bursar", "staff", "ST-0201", "Bea Bursar");
    await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'fees')`, [A(), people.bursar]);
    // an accounts clerk: a teacher holding the Fees area through a school role
    await member("clerk", "teacher", "TC-0201", "Cal Clerk");
    const role = (await owner<{ id: string }>(`INSERT INTO school_roles (tenant_id, name, areas) VALUES ($1, 'Accounts', '{fees}') RETURNING id`, [A()]))[0]!.id;
    await owner(`INSERT INTO school_role_assignments (tenant_id, user_id, role_id) VALUES ($1, $2, $3)`, [A(), people.clerk, role]);
    // staff of the school without the Fees area, though with another one
    await member("office", "staff", "ST-0202", "Pat People");
    await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'people'), ($1, $2, 'inventory')`, [A(), people.office]);
    await member("driver", "driver", "DR-0201", "Dan Driver");
    await member("student", "student", "SD-0201", "Lee Learner");
    // an organisation administrator with a delegation of the Fees area at school A
    people.delegate = await user("Olu Delegate", "expenses-delegate@example.com");
    await owner(`INSERT INTO organization_memberships (user_id, organization_id, role) VALUES ($1, $2, 'org_admin')`, [people.delegate, ids.orgA]);
    await owner(`INSERT INTO org_admin_school_delegations (organization_id, tenant_id, delegate_user_id, permission_code, granted_by) VALUES ($1, $2, $3, 'area.fees', $4)`, [ids.orgA, A(), people.delegate, ids.orgAdmin]);
    tokens.delegate = await login({ email: "expenses-delegate@example.com", password: PASSWORD });
    // the administrator of another school
    people.adminB = await user("Bo Admin", "expenses-admin-b@example.com");
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0201')`, [people.adminB, ids.tenantB]);
    tokens.adminB = await login({ email: "expenses-admin-b@example.com", password: PASSWORD });
    for (const r of await owner<{ id: string; name: string }>(`SELECT id, name FROM finance_expense_categories WHERE tenant_id = $1`, [A()])) cat[r.name] = r.id;
  }, 240_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test starts with no entries and only the ready-made categories
  beforeEach(async () => {
    await owner(`DELETE FROM finance_expenses`);
    await owner(`DELETE FROM finance_other_income`);
    await owner(`DELETE FROM finance_expense_categories WHERE created_by IS NOT NULL`);
    since = (await owner<{ t: Date }>(`SELECT clock_timestamp() AS t`))[0]!.t;
  });

  // ------------------------------------------------------------------------------------------------ who may not
  describe("who may not (negative first)", () => {
    it("a teacher, staff without the Fees area, a driver, a parent, a student and an organisation administrator without a delegation are refused on every route", async () => {
      const mine = await category("Kitchen garden");
      const e = await spend({ category_id: mine.id });
      const i = await receive();
      const before = await everything();
      for (const who of ["teacher", "office", "driver", "parent", "student", "orgAdmin"]) {
        for (const [method, path, payload] of everyRoute(mine.id, e.id, i.id)) {
          const res = await api(method, path, payload, who);
          expect(res.statusCode, `${who} ${method} ${path} ${res.body}`).toBe(403);
          expect(res.body, `${who} ${method} ${path}`).not.toContain("Mwea Rice Millers");
        }
      }
      for (const [method, path, payload] of everyRoute(mine.id, e.id, i.id)) expect((await api(method, path, payload, "nobody")).statusCode, `nobody ${method} ${path}`).toBe(401);
      expect(await everything()).toBe(before);
    });

    it("the read permission alone shows the lists and changes nothing", async () => {
      const mine = await category("Kitchen garden");
      const e = await spend({ category_id: mine.id });
      const i = await receive();
      const before = await everything();
      await owner(`INSERT INTO role_permissions (role, permission_code) VALUES ('driver', 'resource.expense.read')`);
      try {
        for (const [method, path, payload] of everyRoute(mine.id, e.id, i.id)) {
          const res = await api(method, path, payload, "driver");
          expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(method === "GET" ? 200 : 403);
        }
      } finally {
        await owner(`DELETE FROM role_permissions WHERE role = 'driver' AND permission_code = 'resource.expense.read'`);
      }
      expect(await everything()).toBe(before);
    });

    it("another school's administrator is refused here, and finds nothing of this school under their own", async () => {
      const mine = await category("Kitchen garden");
      const e = await spend({ category_id: mine.id });
      const i = await receive();
      const before = await everything();
      for (const [method, path, payload] of everyRoute(mine.id, e.id, i.id)) {
        expect((await api(method, path, payload, "adminB")).statusCode, `${method} ${path} on school A`).toBe(403);
      }
      // under their own school: their own ready-made list, no entry, and every id of school A is unknown
      const own = async (path: string) => (await api("GET", path, undefined, "adminB", ids.tenantB)).json() as Json;
      const theirs = (await own("/expense-categories")).expense_categories as Json[];
      expect(theirs.map((c) => c.name)).toEqual(READY_MADE);
      expect(theirs.some((c) => Object.values(cat).includes(c.id))).toBe(false);
      expect(await own("/expenses")).toMatchObject({ expenses: [], totals: { count: 0, amount_minor: 0, voided_count: 0 } });
      expect(await own("/other-income")).toMatchObject({ other_income: [], totals: { count: 0, amount_minor: 0, voided_count: 0 } });
      expect(await own(`/expenses?category_id=${mine.id}`)).toMatchObject({ expenses: [], totals: { count: 0 } });
      for (const [method, path, payload] of everyRoute(mine.id, e.id, i.id).filter(([method, path]) => method === "PATCH" || path.endsWith("/void") || path === "/expenses")) {
        if (method === "GET") continue;
        expect((await api(method, path, payload, "adminB", ids.tenantB)).statusCode, `${method} ${path} on school B`).toBe(404);
      }
      // nor may a school file its spending under another school's category while correcting it
      const theirExpense = (await api("POST", "/expenses", anExpense({ category_id: theirs[1]!.id }), "adminB", ids.tenantB)).json().expense as Json;
      expect((await api("PATCH", `/expenses/${theirExpense.id}`, { category_id: mine.id }, "adminB", ids.tenantB)).statusCode).toBe(404);
      await owner(`DELETE FROM finance_expenses WHERE tenant_id = $1`, [ids.tenantB]);
      expect(await everything()).toBe(before);
    });
  });

  // ------------------------------------------------------------------------------------------------ who may
  describe("who may", () => {
    it.each([
      ["admin", "the school's administrator", "Admin A"],
      ["bursar", "the bursar (the Fees area)", "Bea Bursar"],
      ["clerk", "a holder of the Fees area through a school role", "Cal Clerk"],
      ["delegate", "an organisation administrator with the Fees area delegated", "Olu Delegate"],
    ])("%s: %s completes every step", async (who, _why, name) => {
      const made = await ok("POST", "/expense-categories", { name: "Kitchen garden" }, 201, who);
      conforms("POST", "/expense-categories", made, 201);
      const c = made.expense_category.id as string;
      conforms("PATCH", "/expense-categories/{categoryId}", await ok("PATCH", `/expense-categories/${c}`, { name: "Farm", sort_order: 25 }, 200, who));
      const list = await ok("GET", "/expense-categories", undefined, 200, who);
      conforms("GET", "/expense-categories", list);
      expect(list.expense_categories.map((x: Json) => x.name).slice(0, 4)).toEqual(["Salaries", "Food", "Farm", "Transport and fuel"]);

      const recorded = await ok("POST", "/expenses", anExpense({ category_id: c }), 201, who);
      conforms("POST", "/expenses", recorded, 201);
      expect(recorded.expense).toMatchObject({ category_name: "Farm", recorded_by_name: name, edited_at: null, edited_by_name: null, voided_at: null });
      const corrected = await ok("PATCH", `/expenses/${recorded.expense.id}`, { amount_minor: ksh(1_600) }, 200, who);
      conforms("PATCH", "/expenses/{expenseId}", corrected);
      expect(corrected.expense).toMatchObject({ amount_minor: ksh(1_600), edited_at: expect.any(String), edited_by_name: name });
      const spending = await ok("GET", "/expenses", undefined, 200, who);
      conforms("GET", "/expenses", spending);
      expect(spending).toMatchObject({ expenses: [{ id: recorded.expense.id }], totals: { count: 1, amount_minor: ksh(1_600), voided_count: 0 } });
      const cancelled = await ok("POST", `/expenses/${recorded.expense.id}/void`, { reason: "Recorded twice" }, 200, who);
      conforms("POST", "/expenses/{expenseId}/void", cancelled);
      expect(cancelled.expense).toMatchObject({ voided_at: expect.any(String), voided_by_name: name, void_reason: "Recorded twice" });

      const income = await ok("POST", "/other-income", anIncome(), 201, who);
      conforms("POST", "/other-income", income, 201);
      expect(income.other_income_entry).toMatchObject({ recorded_by_name: name, edited_at: null });
      const better = await ok("PATCH", `/other-income/${income.other_income_entry.id}`, { source: "County fund" }, 200, who);
      conforms("PATCH", "/other-income/{incomeId}", better);
      expect(better.other_income_entry).toMatchObject({ source: "County fund", edited_by_name: name });
      const received = await ok("GET", "/other-income", undefined, 200, who);
      conforms("GET", "/other-income", received);
      expect(received.totals).toEqual({ count: 1, amount_minor: ksh(50_000), voided_count: 0 });
      const gone = await ok("POST", `/other-income/${income.other_income_entry.id}/void`, { reason: "Recorded twice" }, 200, who);
      conforms("POST", "/other-income/{incomeId}/void", gone);
      expect(gone.other_income_entry).toMatchObject({ voided_by_name: name, void_reason: "Recorded twice" });

      expect((await ok("PATCH", `/expense-categories/${c}`, { archived: true }, 200, who)).expense_category.archived_at).toEqual(expect.any(String));
      expect((await ok("PATCH", `/expense-categories/${c}`, { archived: false }, 200, who)).expense_category.archived_at).toBeNull();
    });
  });

  // ------------------------------------------------------------------------------------------------ categories
  describe("categories", () => {
    it("a school starts with the ready-made list, in its order; a category it adds lands before 'Other', by name", async () => {
      expect((await ok("GET", "/expense-categories")).expense_categories.map((c: Json) => c.name)).toEqual(READY_MADE);
      const b = await category("  Farm   animals ");
      expect(b).toMatchObject({ name: "Farm animals", sort_order: 500, archived_at: null });
      await category("Boarding");
      const names = (await ok("GET", "/expense-categories")).expense_categories.map((c: Json) => c.name) as string[];
      expect(names).toEqual([...READY_MADE.slice(0, -1), "Boarding", "Farm animals", "Other"]);
      // its place can be changed; the same number goes by name
      await ok("PATCH", `/expense-categories/${b.id}`, { sort_order: 10 });
      expect((await ok("GET", "/expense-categories")).expense_categories.map((c: Json) => c.name).slice(0, 3)).toEqual(["Farm animals", "Salaries", "Food"]);
    });

    it("one category per name, ignoring case and spacing; the answer for an archived one says to restore it", async () => {
      const farm = await category("Farm animals");
      for (const name of ["Farm animals", "FARM ANIMALS", "  farm   animals  "]) {
        const res = await api("POST", "/expense-categories", { name });
        expect(res.statusCode, name).toBe(409);
        expect(res.json().error.message).toBe('There is already a category called "Farm animals"');
      }
      expect((await api("PATCH", `/expense-categories/${farm.id}`, { name: "food" })).statusCode).toBe(409);
      // the same category in another case is a rename, not a clash with itself
      expect((await ok("PATCH", `/expense-categories/${farm.id}`, { name: "Farm Animals" })).expense_category.name).toBe("Farm Animals");
      await ok("PATCH", `/expense-categories/${farm.id}`, { archived: true });
      const res = await api("POST", "/expense-categories", { name: "farm animals" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe('There is already a category called "Farm Animals", in the archive: restore it instead');
      // two people adding the same one at the same moment make one
      const race = await Promise.all(Array.from({ length: 5 }, () => api("POST", "/expense-categories", { name: "Swimming pool" })));
      expect(race.map((r) => r.statusCode).sort()).toEqual([201, 409, 409, 409, 409]);
    });

    it("an archived category takes no new expense; the expenses under it keep it and can still be corrected", async () => {
      const farm = await category("Farm animals");
      const e = await spend({ category_id: farm.id });
      await ok("PATCH", `/expense-categories/${farm.id}`, { archived: true });
      const names = async (query: string) => (await ok("GET", `/expense-categories${query}`)).expense_categories.map((c: Json) => c.name) as string[];
      expect(await names("?archived=false")).toEqual(READY_MADE);
      expect(await names("?archived=true")).toEqual(["Farm animals"]);
      expect(await names("")).toContain("Farm animals");
      // archiving again changes nothing, not even the day it was archived
      const first = (await ok("GET", "/expense-categories?archived=true")).expense_categories[0] as Json;
      expect((await ok("PATCH", `/expense-categories/${farm.id}`, { archived: true, sort_order: 600 })).expense_category).toMatchObject({ archived_at: first.archived_at, sort_order: 600 });

      const refused = await api("POST", "/expenses", anExpense({ category_id: farm.id }));
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toBe('The category "Farm animals" is archived: choose another one, or restore it');
      const other = await spend();
      expect((await api("PATCH", `/expenses/${other.id}`, { category_id: farm.id })).statusCode).toBe(409);
      // naming the category it already has is not a move into it
      expect((await ok("PATCH", `/expenses/${e.id}`, { amount_minor: ksh(900), category_id: farm.id })).expense).toMatchObject({ amount_minor: ksh(900), category_id: farm.id, category_name: "Farm animals" });

      await ok("PATCH", `/expense-categories/${farm.id}`, { archived: false });
      await spend({ category_id: farm.id });
    });

    it("a new name shows on the expenses already recorded under it", async () => {
      const farm = await category("Farm animals");
      const e = await spend({ category_id: farm.id });
      await ok("PATCH", `/expense-categories/${farm.id}`, { name: "Livestock" });
      expect((await listed()).expenses).toMatchObject([{ id: e.id, category_id: farm.id, category_name: "Livestock", edited_at: null }]);
    });

    it("has a limit, counting archived ones; a category is never deleted", async () => {
      await owner(
        `INSERT INTO finance_expense_categories (tenant_id, name, created_by, archived_at) SELECT $1, 'Filler ' || g, $2, CASE WHEN g % 2 = 0 THEN now() END FROM generate_series(1, $3) g`,
        [A(), ids.adminA, MAX_EXPENSE_CATEGORIES - READY_MADE.length],
      );
      expect((await ok("GET", "/expense-categories")).expense_categories).toHaveLength(MAX_EXPENSE_CATEGORIES);
      const res = await api("POST", "/expense-categories", { name: "One too many" });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toContain("at most 200 expense categories");
      await expect(asApp(A(), (tx) => tx.query(`DELETE FROM finance_expense_categories WHERE name = 'Filler 1'`))).rejects.toMatchObject({ code: "42501" });
    });

    it("refuses bad bodies and unknown categories", async () => {
      for (const [why, body] of [
        ["no name", {}],
        ["an empty name", { name: "" }],
        ["only spaces", { name: "   " }],
        ["61 characters", { name: "x".repeat(61) }],
        ["an unknown field", { name: "Fine", colour: "red" }],
        ["an order at creation", { name: "Fine", sort_order: 5 }],
      ] as Array<[string, Json]>) {
        expect((await api("POST", "/expense-categories", body)).statusCode, why).toBe(400);
      }
      for (const [why, body] of [
        ["nothing", {}],
        ["an empty name", { name: " " }],
        ["an order below 0", { sort_order: -1 }],
        ["an order above 10000", { sort_order: 10_001 }],
        ["an order with decimals", { sort_order: 1.5 }],
        ["archived as text", { archived: "yes" }],
        ["an unknown field", { archived_at: null }],
      ] as Array<[string, Json]>) {
        expect((await api("PATCH", `/expense-categories/${cat.Food}`, body)).statusCode, why).toBe(400);
      }
      expect((await api("PATCH", `/expense-categories/${randomUUID()}`, { name: "Nobody" })).statusCode).toBe(404);
      expect((await api("PATCH", "/expense-categories/not-a-uuid", { name: "Nobody" })).statusCode).toBe(400);
      expect((await api("GET", "/expense-categories?archived=maybe")).statusCode).toBe(400);
    });
  });

  // ------------------------------------------------------------------------------------------------ recording
  describe("recording", () => {
    it("keeps the day, the category, the amount to the cent, who was paid, how, the reference and the note", async () => {
      const e = await spend({ amount_minor: 1_250_050, payee: "  Mwea Rice Millers ", reference: " QHX12AB34C ", note: " 20 bags " });
      expect(e).toEqual({
        id: expect.any(String),
        spent_on: "2026-02-10",
        category_id: cat.Food,
        category_name: "Food",
        payee: "Mwea Rice Millers",
        amount_minor: 1_250_050,
        method: "mpesa",
        reference: "QHX12AB34C",
        note: "20 bags",
        created_at: expect.any(String),
        recorded_by_name: "Admin A",
        edited_at: null,
        edited_by_name: null,
        voided_at: null,
        voided_by_name: null,
        void_reason: null,
        receipts: [],
      });
      // the reference and the note may be left out, empty or null: all of them are "none"
      for (const over of [{}, { reference: "", note: "  " }, { reference: null, note: null }]) expect(await spend(over)).toMatchObject({ reference: null, note: null });
      for (const method of ["mpesa", "bank", "cash", "cheque"]) expect((await spend({ method })).method).toBe(method);
      expect((await spend({ amount_minor: 1 })).amount_minor).toBe(1);
      expect((await spend({ amount_minor: 100_000_000_000 })).amount_minor).toBe(100_000_000_000);
      const i = await receive({ source: " Hall hire, Baraka wedding ", reference: "CHQ 118", method: "cheque" });
      expect(i).toMatchObject({ received_on: "2026-02-10", source: "Hall hire, Baraka wedding", reference: "CHQ 118", method: "cheque", note: null, recorded_by_name: "Admin A" });
      expect(i).not.toHaveProperty("category_id");
    });

    it("refuses a bad or missing field", async () => {
      const bad: Array<[string, Json]> = [
        ["no amount", { amount_minor: undefined }],
        ["a zero amount", { amount_minor: 0 }],
        ["a negative amount", { amount_minor: -100 }],
        ["part of a cent", { amount_minor: 100.5 }],
        ["an amount as text", { amount_minor: "1500" }],
        ["an amount above the limit", { amount_minor: 100_000_000_001 }],
        ["no method", { method: undefined }],
        ["an unknown method", { method: "card" }],
        ["a reference of 61 characters", { reference: "r".repeat(61) }],
        ["a note of 501 characters", { note: "n".repeat(501) }],
        ["an unknown field", { approved_by: "me" }],
      ];
      const day: Array<[string, unknown]> = [["no day", undefined], ["a day that does not exist", "2026-02-30"], ["a day with a time", "2026-02-10T10:00:00Z"], ["the last day of 1999", "1999-12-31"], ["a day far ahead", "2099-01-01"]];
      const party: Array<[string, unknown]> = [["nobody", undefined], ["an empty name", ""], ["only spaces", "   "], ["121 characters", "p".repeat(121)]];
      const cases = [
        ...[...bad, ...day.map(([w, v]) => [w, { spent_on: v }] as [string, Json]), ...party.map(([w, v]) => [`${w} was paid`, { payee: v }] as [string, Json]), ["no category", { category_id: undefined }] as [string, Json], ["a category that is not an id", { category_id: "food" }] as [string, Json]].map(
          ([why, over]) => ["/expenses", why, anExpense(over)] as const,
        ),
        ...[...bad, ...day.map(([w, v]) => [w, { received_on: v }] as [string, Json]), ...party.map(([w, v]) => [`from ${w}`, { source: v }] as [string, Json]), ["a category", { category_id: cat.Food }] as [string, Json]].map(([why, over]) => ["/other-income", why, anIncome(over)] as const),
      ];
      for (const [path, why, body] of cases) {
        const res = await api("POST", path, body);
        expect(res.statusCode, `${path} with ${why}: ${res.body}`).toBe(400);
      }
      expect((await api("POST", "/expenses", anExpense({ category_id: randomUUID() }))).statusCode).toBe(404);
      expect((await listed()).totals.count).toBe(0);
      expect((await ok("GET", "/other-income")).totals.count).toBe(0);
    });

    it("the day may not be in the future by the school's own calendar", async () => {
      const today = async (zone: string) => (await owner<{ d: string }>(`SELECT (now() AT TIME ZONE $1)::date::text AS d`, [zone]))[0]!.d;
      const moveTo = (zone: string) => owner(`UPDATE tenants SET timezone = $2 WHERE id = $1`, [A(), zone]);
      expect((await spend({ spent_on: await today("Africa/Nairobi") })).spent_on).toBe((await listed()).expenses[0].spent_on);
      // Kiritimati starts every day and Pago Pago ends it, 25 hours apart: today in the one is still to come in the other, at any hour of the test
      const day = await today("Pacific/Kiritimati");
      const e = await spend();
      const i = await receive();
      try {
        await moveTo("Pacific/Pago_Pago");
        for (const [method, path, body, field] of [
          ["POST", "/expenses", anExpense({ spent_on: day }), "spent_on"],
          ["PATCH", `/expenses/${e.id}`, { spent_on: day }, "spent_on"],
          ["POST", "/other-income", anIncome({ received_on: day }), "received_on"],
          ["PATCH", `/other-income/${i.id}`, { received_on: day }, "received_on"],
        ] as Array<[Method, string, Json, string]>) {
          const res = await api(method, path, body);
          expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(400);
          expect(res.json().error).toMatchObject({ message: "The date cannot be in the future", details: [{ field }] });
        }
        await moveTo("Pacific/Kiritimati");
        expect((await spend({ spent_on: day })).spent_on).toBe(day);
        expect((await ok("PATCH", `/expenses/${e.id}`, { spent_on: day })).expense.spent_on).toBe(day);
        expect((await receive({ received_on: day })).received_on).toBe(day);
        expect((await ok("PATCH", `/other-income/${i.id}`, { received_on: day })).other_income_entry.received_on).toBe(day);
      } finally {
        await moveTo("Africa/Nairobi");
      }
      expect((await spend({ spent_on: "2000-01-01" })).spent_on).toBe("2000-01-01");
    });

    it("an Idempotency-Key makes a double click record one entry; the answer is that entry as it is now", async () => {
      for (const [path, body, key, correction] of [
        ["/expenses", anExpense(), "expense", { amount_minor: ksh(2_000) }],
        ["/other-income", anIncome(), "other_income_entry", { amount_minor: ksh(2_000) }],
      ] as Array<[string, Json, string, Json]>) {
        const headers = { "idempotency-key": `click-${randomUUID()}` };
        const first = await api("POST", path, body, "bursar", A(), headers);
        expect(first.statusCode, first.body).toBe(201);
        expect(first.headers["idempotent-replayed"]).toBeUndefined();
        const again = await api("POST", path, body, "bursar", A(), headers);
        expect(again.statusCode).toBe(201);
        expect(again.headers["idempotent-replayed"]).toBe("true");
        expect(again.json()).toEqual(first.json());
        await ok("PATCH", `${path}/${first.json()[key].id}`, correction);
        expect((await api("POST", path, body, "bursar", A(), headers)).json()[key]).toMatchObject({ id: first.json()[key].id, amount_minor: ksh(2_000), edited_by_name: "Admin A" });
        // the same key for something else is refused, and a malformed key too
        expect((await api("POST", path, { ...body, amount_minor: ksh(1) }, "bursar", A(), headers)).statusCode).toBe(422);
        expect((await api("POST", path, body, "bursar", A(), { "idempotency-key": "short" })).statusCode).toBe(400);
        expect((await ok("GET", path)).totals.count).toBe(1);
        // clicks at the same moment
        const race = { "idempotency-key": `race-${randomUUID()}` };
        const clicks = await Promise.all(Array.from({ length: 4 }, () => api("POST", path, body, "bursar", A(), race)));
        expect(new Set(clicks.filter((r) => r.statusCode === 201).map((r) => r.json()[key].id)).size).toBe(1);
        expect((await ok("GET", path)).totals.count).toBe(2);
        // without a key, two are two
        await ok("POST", path, body, 201);
        await ok("POST", path, body, 201);
        expect((await ok("GET", path)).totals.count).toBe(4);
      }
    });

    it("names the person by the staff list first, then by their account", async () => {
      const e = await spend({}, "bursar");
      expect(e.recorded_by_name).toBe("Bea Bursar");
      const staff = (await owner<{ id: string }>(`INSERT INTO staff_members (tenant_id, full_name, user_id) VALUES ($1, 'Beatrice Wanjiru', $2) RETURNING id`, [A(), people.bursar]))[0]!.id;
      try {
        await ok("PATCH", `/expenses/${e.id}`, { note: "Checked" });
        expect((await listed()).expenses).toMatchObject([{ recorded_by_name: "Beatrice Wanjiru", edited_by_name: "Admin A" }]);
        // someone who has left is still named
        await owner(`UPDATE staff_members SET active = false, archived_at = now() WHERE id = $1`, [staff]);
        expect((await listed()).expenses).toMatchObject([{ recorded_by_name: "Beatrice Wanjiru" }]);
      } finally {
        await owner(`DELETE FROM staff_members WHERE id = $1`, [staff]);
      }
    });
  });

  // ------------------------------------------------------------------------------------------------ correcting and cancelling
  describe("correcting", () => {
    it("changes any field of an expense and says who did it and when; the person who recorded it stays", async () => {
      const e = await spend({ reference: "OLD", note: "Old note" }, "bursar");
      const next = { spent_on: "2026-02-12", category_id: cat.Repairs, amount_minor: ksh(3_333) + 33, payee: "Juma the plumber", method: "cash", reference: "NEW", note: "New note" };
      const out = (await ok("PATCH", `/expenses/${e.id}`, next)).expense as Json;
      expect(out).toMatchObject({ ...next, id: e.id, category_name: "Repairs", created_at: e.created_at, recorded_by_name: "Bea Bursar", edited_by_name: "Admin A", voided_at: null });
      expect(new Date(out.edited_at).getTime()).toBeGreaterThan(new Date(e.created_at).getTime());
      // one field at a time leaves the others alone; null empties the reference and the note
      expect((await ok("PATCH", `/expenses/${e.id}`, { method: "bank" }, 200, "bursar")).expense).toMatchObject({ ...next, method: "bank", edited_by_name: "Bea Bursar" });
      expect((await ok("PATCH", `/expenses/${e.id}`, { reference: null, note: "" })).expense).toMatchObject({ payee: next.payee, reference: null, note: null });
    });

    it("saving without a change corrects nothing: no name, no time, nothing in the audit log", async () => {
      const e = await spend({ reference: "QHX12AB34C" });
      const i = await receive();
      const before = await everything();
      expect((await ok("PATCH", `/expenses/${e.id}`, { payee: " Mwea Rice Millers ", amount_minor: ksh(1_500), reference: "QHX12AB34C", note: "" })).expense).toEqual(e);
      expect((await ok("PATCH", `/other-income/${i.id}`, { source: i.source, received_on: i.received_on })).other_income_entry).toEqual(i);
      expect((await ok("PATCH", `/expense-categories/${cat.Food}`, { name: "Food", archived: false })).expense_category.name).toBe("Food");
      expect(await everything()).toBe(before);
      expect((await events()).map((x) => x.event_type)).toEqual(["finance.expense.recorded", "finance.other_income.recorded"]);
    });

    it("refuses a bad correction and leaves the entry as it was", async () => {
      const e = await spend();
      const i = await receive();
      const before = await everything();
      for (const body of [{}, { payee: "  " }, { amount_minor: 0 }, { method: "card" }, { spent_on: "2026-02-30" }, { spent_on: "2099-01-01" }, { spent_on: "1999-12-31" }, { category_id: "food" }, { payee: null }, { created_by: randomUUID() }, { voided_at: null }, { void_reason: "Hidden" }]) {
        expect((await api("PATCH", `/expenses/${e.id}`, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      for (const body of [{}, { source: "  " }, { amount_minor: 0 }, { received_on: "2099-01-01" }, { source: null }, { category_id: cat.Food }]) {
        expect((await api("PATCH", `/other-income/${i.id}`, body)).statusCode, JSON.stringify(body)).toBe(400);
      }
      expect((await api("PATCH", `/expenses/${e.id}`, { category_id: randomUUID() })).statusCode).toBe(404);
      for (const path of ["/expenses", "/other-income"]) {
        expect((await api("PATCH", `${path}/${randomUUID()}`, { note: "x" })).statusCode).toBe(404);
        expect((await api("PATCH", `${path}/not-a-uuid`, { note: "x" })).statusCode).toBe(400);
        expect((await api("POST", `${path}/${randomUUID()}/void`, { reason: "Nothing here" })).statusCode).toBe(404);
        expect((await api("POST", `${path}/not-a-uuid/void`, { reason: "Nothing here" })).statusCode).toBe(400);
      }
      expect(await everything()).toBe(before);
    });
  });

  describe("cancelling", () => {
    it("takes the entry out of every total and keeps it in the list with its reason and who cancelled it", async () => {
      const keep = await spend({ amount_minor: ksh(1_000) }, "bursar");
      const wrong = await spend({ amount_minor: ksh(700), note: "Two crates" }, "bursar");
      expect((await listed()).totals).toEqual({ count: 2, amount_minor: ksh(1_700), voided_count: 0 });
      const out = (await ok("POST", `/expenses/${wrong.id}/void`, { reason: "  Recorded twice  " })).expense as Json;
      expect(out).toEqual({ ...wrong, voided_at: expect.any(String), voided_by_name: "Admin A", void_reason: "Recorded twice" });
      const all = await listed();
      expect(all.totals).toEqual({ count: 1, amount_minor: ksh(1_000), voided_count: 1 });
      expect(all.expenses).toEqual([out, keep]);
      expect(await listed("?voided=true")).toMatchObject({ expenses: [{ id: wrong.id }], totals: { count: 0, amount_minor: 0, voided_count: 1 } });
      expect(await listed("?voided=false")).toMatchObject({ expenses: [{ id: keep.id }], totals: { count: 1, amount_minor: ksh(1_000), voided_count: 0 } });
    });

    it("is final: a cancelled entry is not cancelled again nor corrected; two people at once cancel it once", async () => {
      for (const [path, id] of [["/expenses", (await spend()).id], ["/other-income", (await receive()).id]] as Array<[string, string]>) {
        const race = await Promise.all(["admin", "bursar", "clerk"].map((who) => api("POST", `${path}/${id}/void`, { reason: `Cancelled by ${who}` }, who)));
        expect(race.map((r) => r.statusCode).sort(), path).toEqual([200, 409, 409]);
        const before = await everything();
        expect((await api("POST", `${path}/${id}/void`, { reason: "Once more" })).statusCode).toBe(409);
        const res = await api("PATCH", `${path}/${id}`, { note: "Changed my mind" });
        expect(res.statusCode).toBe(409);
        expect(res.json().error.message).toContain("was cancelled and can no longer be changed");
        expect(await everything()).toBe(before);
      }
    });

    it("needs a reason of 3 to 300 characters", async () => {
      const e = await spend();
      const i = await receive();
      for (const path of [`/expenses/${e.id}`, `/other-income/${i.id}`]) {
        for (const body of [undefined, {}, { reason: "" }, { reason: "no" }, { reason: "  a  " }, { reason: "r".repeat(301) }, { reason: "Fine", also: 1 }]) {
          expect((await api("POST", `${path}/void`, body)).statusCode, `${path} ${JSON.stringify(body)}`).toBe(400);
        }
      }
      expect((await listed()).totals).toMatchObject({ count: 1, voided_count: 0 });
    });
  });

  // ------------------------------------------------------------------------------------------------ the lists
  describe("the lists", () => {
    it("newest day first, then the latest recorded; filters by day, category, method, text and state; totals of the whole filter", async () => {
      const a = await spend({ spent_on: "2026-01-31", amount_minor: ksh(100), payee: "KPLC", category_id: cat["Water, power and internet"], method: "bank", reference: "ELEC-01" });
      const b = await spend({ spent_on: "2026-02-01", amount_minor: ksh(200), payee: "Mama Mboga", note: "Sukuma wiki" });
      const c = await spend({ spent_on: "2026-02-28", amount_minor: ksh(400), payee: "Shell Ruaka", category_id: cat["Transport and fuel"], method: "cash" });
      const d = await spend({ spent_on: "2026-02-01", amount_minor: ksh(800), payee: "Mwea Rice Millers", method: "cash" });
      const e = await spend({ spent_on: "2026-03-01", amount_minor: ksh(1_600), payee: "Shell Ruaka", category_id: cat["Transport and fuel"], method: "cheque" });
      await ok("POST", `/expenses/${e.id}/void`, { reason: "Wrong month" });
      const pick = async (query: string) => {
        const out = await listed(query);
        return { ids: out.expenses.map((x: Json) => x.id) as string[], ...out.totals };
      };
      expect(await pick("")).toEqual({ ids: [e.id, c.id, d.id, b.id, a.id], count: 4, amount_minor: ksh(1_500), voided_count: 1 });
      // both ends of the period are in it
      expect(await pick("?from=2026-02-01&to=2026-02-28")).toEqual({ ids: [c.id, d.id, b.id], count: 3, amount_minor: ksh(1_400), voided_count: 0 });
      expect((await pick("?from=2026-02-28")).ids).toEqual([e.id, c.id]);
      expect((await pick("?to=2026-01-31")).ids).toEqual([a.id]);
      expect((await pick("?from=2026-02-01&to=2026-02-01")).ids).toEqual([d.id, b.id]);
      expect(await pick(`?category_id=${cat["Transport and fuel"]}`)).toEqual({ ids: [e.id, c.id], count: 1, amount_minor: ksh(400), voided_count: 1 });
      expect((await pick("?method=cash")).ids).toEqual([c.id, d.id]);
      expect((await pick("?q=shell")).ids).toEqual([e.id, c.id]); // who was paid
      expect((await pick("?q=elec-0")).ids).toEqual([a.id]); // the reference
      expect((await pick("?q=SUKUMA")).ids).toEqual([b.id]); // the note
      expect((await pick("?q=nobody")).ids).toEqual([]);
      expect(await pick(`?from=2026-02-01&to=2026-02-28&method=cash&category_id=${cat.Food}&q=rice&voided=false`)).toEqual({ ids: [d.id], count: 1, amount_minor: ksh(800), voided_count: 0 });
      expect(await pick(`?category_id=${randomUUID()}`)).toEqual({ ids: [], count: 0, amount_minor: 0, voided_count: 0 });
      // the parts add up to the whole: what the income and expenditure report will rely on
      const parts = await Promise.all(Object.values(cat).map((id) => pick(`?category_id=${id}&voided=false`)));
      expect(parts.reduce((sum, p) => sum + p.amount_minor, 0)).toBe(ksh(1_500));
    });

    it("the search text is literal: % and _ are not wildcards", async () => {
      const one = await spend({ payee: "100% Pure Water_Co" });
      await spend({ payee: "1000 Pure Waters Co" });
      for (const q of ["100%", "r_c", "PURE WATER_"]) expect((await listed(`?q=${encodeURIComponent(q)}`)).expenses.map((x: Json) => x.id), q).toEqual([one.id]);
      expect((await listed("?q=pure")).totals.count).toBe(2);
      expect((await listed("?q=%20%20")).totals.count).toBe(2); // only spaces: no filter
    });

    it("pages show every entry once, with the same totals on each; a cursor belongs to its own list and filters", async () => {
      // five entries of one day recorded in the same instant, and two of other days
      await owner(
        `INSERT INTO finance_expenses (tenant_id, spent_on, category_id, amount_minor, payee, method, created_by) SELECT $1, DATE '2026-02-10', $2, 100, 'Page ' || g, 'cash', $3 FROM generate_series(1, 5) g`,
        [A(), cat.Food, ids.adminA],
      );
      const last = await spend({ spent_on: "2026-01-01", amount_minor: 100, payee: "Page 6" });
      const first = await spend({ spent_on: "2026-03-01", amount_minor: 100, payee: "Page 7" });
      const seen: string[] = [];
      let cursor: string | null = null;
      let second = "";
      do {
        const out = await listed(`?q=page&limit=2${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
        conforms("GET", "/expenses", out);
        expect(out.totals).toEqual({ count: 7, amount_minor: 700, voided_count: 0 });
        expect(out.page.limit).toBe(2);
        seen.push(...out.expenses.map((x: Json) => x.id));
        cursor = out.page.next_cursor;
        if (!second && cursor) second = cursor;
      } while (cursor);
      expect(seen).toHaveLength(7);
      expect(new Set(seen).size).toBe(7);
      expect([seen[0], seen[6]]).toEqual([first.id, last.id]);
      expect(seen).toEqual((await listed("?q=page")).expenses.map((x: Json) => x.id));
      expect((await api("GET", `/expenses?q=other&limit=2&cursor=${encodeURIComponent(second)}`)).statusCode).toBe(400);
      expect((await api("GET", `/other-income?q=page&limit=2&cursor=${encodeURIComponent(second)}`)).statusCode).toBe(400);
    });

    it("refuses a filter it does not understand", async () => {
      for (const path of ["/expenses", "/other-income"]) {
        for (const query of ["from=2026-13-01", "to=yesterday", "from=2026-03-01&to=2026-02-01", "method=card", "voided=maybe", "limit=0", "limit=201", "sort=amount", "cursor=nonsense", `q=${"q".repeat(121)}`, "q=%07"]) {
          expect((await api("GET", `${path}?${query}`)).statusCode, `${path}?${query}`).toBe(400);
        }
      }
      expect((await api("GET", "/expenses?category_id=food")).statusCode).toBe(400);
    });

    it("other income: the same list, by where the money came from", async () => {
      const a = await receive({ received_on: "2026-01-15", source: "County bursary fund", amount_minor: ksh(50_000) });
      const b = await receive({ received_on: "2026-02-15", source: "Hall hire", amount_minor: ksh(5_000), method: "cash", note: "Baraka wedding" });
      const c = await receive({ received_on: "2026-02-15", source: "Old pupils' association", amount_minor: ksh(20_000), reference: "CHQ 118", method: "cheque" });
      await ok("POST", `/other-income/${a.id}/void`, { reason: "It was a loan" });
      const pick = async (query: string) => {
        const out = await ok("GET", `/other-income${query}`);
        return { ids: out.other_income.map((x: Json) => x.id) as string[], ...out.totals };
      };
      expect(await pick("")).toEqual({ ids: [c.id, b.id, a.id], count: 2, amount_minor: ksh(25_000), voided_count: 1 });
      expect(await pick("?from=2026-02-01&to=2026-02-28&method=cash")).toEqual({ ids: [b.id], count: 1, amount_minor: ksh(5_000), voided_count: 0 });
      expect((await pick("?q=wedding")).ids).toEqual([b.id]);
      expect((await pick("?q=bursary")).ids).toEqual([a.id]);
      expect((await pick("?q=chq")).ids).toEqual([c.id]);
      expect((await pick("?voided=false")).ids).toEqual([c.id, b.id]);
      // an expense is never in it, nor the other way round
      const e = await spend();
      expect((await pick("")).ids).not.toContain(e.id);
      expect((await api("PATCH", `/other-income/${e.id}`, { note: "x" })).statusCode).toBe(404);
      expect((await api("PATCH", `/expenses/${a.id}`, { note: "x" })).statusCode).toBe(404);
    });
  });

  // ------------------------------------------------------------------------------------------------ audit
  it("writes every change to the audit log, never who was paid, where money came from, a reference, a note or a reason", async () => {
    const c = await category("Farm animals");
    await ok("PATCH", `/expense-categories/${c.id}`, { name: "Livestock" });
    const e = await spend({ category_id: c.id, payee: "Private Person", reference: "PRIVATE-REF", note: "Private note" }, "bursar");
    await ok("PATCH", `/expenses/${e.id}`, { amount_minor: ksh(2_000), payee: "Private Friend" });
    await ok("POST", `/expenses/${e.id}/void`, { reason: "Private reason" });
    const i = await receive({ source: "Private Donor", note: "Private note" });
    await ok("PATCH", `/other-income/${i.id}`, { received_on: "2026-02-11" });
    await ok("POST", `/other-income/${i.id}/void`, { reason: "Private reason" });
    await ok("PATCH", `/expense-categories/${c.id}`, { archived: true });
    await ok("PATCH", `/expense-categories/${c.id}`, { archived: false });
    const log = await events();
    expect(log.map((x) => [x.event_type, x.actor_user_id])).toEqual([
      ["finance.expense_category.created", ids.adminA],
      ["finance.expense_category.updated", ids.adminA],
      ["finance.expense.recorded", people.bursar],
      ["finance.expense.updated", ids.adminA],
      ["finance.expense.voided", ids.adminA],
      ["finance.other_income.recorded", ids.adminA],
      ["finance.other_income.updated", ids.adminA],
      ["finance.other_income.voided", ids.adminA],
      ["finance.expense_category.archived", ids.adminA],
      ["finance.expense_category.restored", ids.adminA],
    ]);
    expect(log[2]!.detail).toMatchObject({ expenseId: e.id, spentOn: "2026-02-10", categoryId: c.id, amountMinor: ksh(1_500), method: "mpesa" });
    expect(log[3]!.detail).toMatchObject({ expenseId: e.id, changed: ["amount_minor", "payee"], from: { amountMinor: ksh(1_500) }, to: { amountMinor: ksh(2_000) } });
    expect(log[6]!.detail).toMatchObject({ incomeId: i.id, changed: ["received_on"], from: { receivedOn: "2026-02-10" }, to: { receivedOn: "2026-02-11" } });
    expect(JSON.stringify(log)).not.toMatch(/private/i);
  });

  // ------------------------------------------------------------------------------------------------ the database
  describe("the database refuses, whatever the code above it does", () => {
    const TABLES = ["finance_expenses", "finance_other_income"] as const;
    const entries = async () => ({ finance_expenses: (await spend({}, "bursar")).id as string, finance_other_income: (await receive({}, "bursar")).id as string });

    it("deleting an entry, or changing who recorded it, when, or for which school", async () => {
      const id = await entries();
      const before = await everything();
      for (const t of TABLES) {
        await expect(asApp(A(), (tx) => tx.query(`DELETE FROM ${t} WHERE id = $1`, [id[t]])), t).rejects.toMatchObject({ code: "42501" });
        for (const [column, value] of [["created_by", ids.adminA], ["created_at", "2020-01-01"], ["updated_at", "2020-01-01"], ["tenant_id", ids.tenantB], ["id", randomUUID()]]) {
          await expect(asApp(A(), (tx) => tx.query(`UPDATE ${t} SET ${column} = $2, updated_by = $3 WHERE id = $1`, [id[t], value, ids.adminA])), `${t}.${column}`).rejects.toMatchObject({ code: "42501" });
          // the guard refuses it even for the tables' owner, who has every privilege (updated_at it stamps instead)
          if (column !== "updated_at") await expect(owner(`UPDATE ${t} SET ${column} = $2, updated_by = $3 WHERE id = $1`, [id[t], value, ids.adminA]), `${t}.${column} by the owner`).rejects.toMatchObject({ code: "23514" });
        }
      }
      expect(await everything()).toBe(before);
    });

    it("a correction that names nobody, a cancellation without its reason or its person, one that changes something else, and any change after it", async () => {
      const id = await entries();
      for (const t of TABLES) {
        const change = (set: string, params: unknown[] = []) => asApp(A(), (tx) => tx.query(`UPDATE ${t} SET ${set} WHERE id = $1`, [id[t], ...params]));
        await expect(change(`amount_minor = 5`), t).rejects.toMatchObject({ code: "23514" });
        await expect(change(`voided_at = now()`), t).rejects.toMatchObject({ code: "23514" });
        await expect(change(`voided_at = now(), voided_by = $2`, [ids.adminA]), t).rejects.toMatchObject({ code: "23514" });
        await expect(change(`voided_at = now(), void_reason = 'No person'`), t).rejects.toMatchObject({ code: "23514" });
        await expect(change(`voided_at = now(), voided_by = $2, void_reason = 'And the amount', amount_minor = 5`, [ids.adminA]), t).rejects.toMatchObject({ code: "23514" });
        await expect(change(`voided_at = now(), voided_by = $2, void_reason = 'And a corrector', updated_by = $2`, [ids.adminA]), t).rejects.toMatchObject({ code: "23514" });
        await change(`voided_at = now(), voided_by = $2, void_reason = 'Recorded twice'`, [ids.adminA]);
        for (const set of [`amount_minor = 5, updated_by = $2`, `voided_at = NULL, voided_by = NULL, void_reason = NULL, updated_by = $2`, `void_reason = 'Another reason', updated_by = $2`]) {
          await expect(change(set, [ids.adminA]), `${t} ${set}`).rejects.toMatchObject({ code: "23514" });
        }
      }
    });

    it("an amount, a day, a method or a text outside the rules", async () => {
      const insert = (over: Record<string, unknown>) => {
        const row: Record<string, unknown> = { tenant_id: A(), spent_on: "2026-02-10", category_id: cat.Food, amount_minor: 100, payee: "Someone", method: "cash", created_by: ids.adminA, ...over };
        const cols = Object.keys(row);
        return asApp(A(), (tx) => tx.query(`INSERT INTO finance_expenses (${cols.join(", ")}) VALUES (${cols.map((_, n) => `$${n + 1}`).join(", ")})`, Object.values(row)));
      };
      for (const over of [{ amount_minor: 0 }, { amount_minor: -1 }, { amount_minor: "100000000001" }, { spent_on: "1999-12-31" }, { payee: "  " }, { payee: "p".repeat(121) }, { method: "card" }, { reference: "" }, { reference: "r".repeat(61) }, { note: " " }, { note: "n".repeat(501) }]) {
        await expect(insert(over), JSON.stringify(over)).rejects.toMatchObject({ code: "23514" });
      }
      await insert({});
    });

    it("another school's rows: not seen, not written, and another school's category is no category", async () => {
      const id = await entries();
      const before = await everything();
      const seen = await asApp(ids.tenantB, (tx) =>
        tx.query<{ n: number }>(
          `SELECT ((SELECT count(*) FROM finance_expenses) + (SELECT count(*) FROM finance_other_income) + (SELECT count(*) FROM finance_expense_categories WHERE tenant_id <> $1))::int AS n`,
          [ids.tenantB],
        ),
      );
      expect(seen.rows[0]!.n).toBe(0);
      for (const t of TABLES) expect((await asApp(ids.tenantB, (tx) => tx.query(`UPDATE ${t} SET amount_minor = 1, updated_by = $2 WHERE id = $1`, [id[t], ids.adminA]))).rowCount, t).toBe(0);
      expect((await asApp(ids.tenantB, (tx) => tx.query(`UPDATE finance_expense_categories SET name = 'Mine now' WHERE id = $1`, [cat.Food]))).rowCount).toBe(0);
      const expense = `INSERT INTO finance_expenses (tenant_id, spent_on, category_id, amount_minor, payee, method, created_by) VALUES ($1, '2026-02-10', $2, 100, 'Someone', 'cash', $3)`;
      await expect(asApp(ids.tenantB, (tx) => tx.query(expense, [A(), cat.Food, ids.adminA]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(ids.tenantB, (tx) => tx.query(expense, [ids.tenantB, cat.Food, ids.adminA]))).rejects.toMatchObject({ code: "23503" });
      await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_other_income (tenant_id, received_on, source, amount_minor, method, created_by) VALUES ($1, '2026-02-10', 'x', 100, 'cash', $2)`, [A(), ids.adminA]))).rejects.toMatchObject({ code: "42501" });
      await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO finance_expense_categories (tenant_id, name) VALUES ($1, 'Sneaky')`, [A()]))).rejects.toMatchObject({ code: "42501" });
      expect(await everything()).toBe(before);
    });

    it("a category that is archived while an expense is being recorded under it is either in time or refused", async () => {
      const farm = await category("Farm animals");
      const results = await Promise.all([
        ...Array.from({ length: 4 }, () => api("POST", "/expenses", anExpense({ category_id: farm.id }), "bursar")),
        api("PATCH", `/expense-categories/${farm.id}`, { archived: true }),
        ...Array.from({ length: 4 }, () => api("POST", "/expenses", anExpense({ category_id: farm.id }), "clerk")),
      ]);
      expect(results[4]!.statusCode, results[4]!.body).toBe(200);
      const recorded = results.filter((_, n) => n !== 4).map((r) => r.statusCode);
      expect(recorded.every((code) => code === 201 || code === 409), recorded.join(" ")).toBe(true);
      expect((await listed()).totals.count).toBe(recorded.filter((code) => code === 201).length);
      expect((await api("POST", "/expenses", anExpense({ category_id: farm.id }))).statusCode).toBe(409);
    });
  });
});
