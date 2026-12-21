import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * A fee can name the LEVEL of the year group it is aimed at as well as the year number (migration 187). Playgroup, PP1, Grade 1 and Form 1
 * are all year number 1, so a fee for "Grade 1" used to bill all four; with a level it bills Grade 1 and nothing else. A fee that names no
 * level (every fee made before 187) keeps the old meaning: every class at that year number.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("a fee names a level as well as a year number", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const api = (method: "GET" | "POST" | "PATCH", path: string, payload?: unknown) =>
    ctx.app.inject({ method, url: `/v1/tenants/${A()}/finance${path}`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A() }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const ok = async (method: "GET" | "POST" | "PATCH", path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const bill = (termId: string) => asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31" }));

  /** A fresh academic year with two terms and one class per (level, year): the pairs the school really has. */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `AL${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= 2; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `AL${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string], tag };
  }
  type School = Awaited<ReturnType<typeof school>>;
  /** A learner in a class of the given level (null: a class that has no level recorded) and year number. */
  async function learnerIn(s: School, no: string, level: string | null, year: number) {
    const cls = (await owner<{ id: string }>(
      `INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [A(), s.year, `AL${s.tag} ${no}`, year, level],
    ))[0]!.id;
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no}`]))[0]!.id;
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, cls, s.year]);
    return id;
  }
  async function fee(s: School, name: string, amount: number, audience: Json) {
    const body = { name, amounts: [{ term_id: s.t[0], amount_minor: ksh(amount) }], applies_to: "form_level", ...audience };
    return (await ok("POST", "/fees", body, 201)).fee as Json;
  }
  const totals = async (termId: string) =>
    Object.fromEntries(
      (await owner<{ admission_no: string; total: number }>(
        `SELECT l.admission_no, i.total_minor::int AS total FROM finance_invoices i JOIN learners l ON l.id = i.learner_id WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.voided_at IS NULL`,
        [A(), termId],
      )).map((r) => [r.admission_no.replace(/^[^-]*-/, ""), r.total]),
    ) as Record<string, number>;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const res = await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } });
    expect(res.statusCode, res.body).toBe(200);
    admin = res.json().token as string;
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school: only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("'Grade 1' bills Grade 1 and nothing else; a fee with no level still reaches every class at that year number; a class with no level counts as secondary", async () => {
    const s = await school();
    await learnerIn(s, "pg", "playgroup", 1);
    await learnerIn(s, "pp1", "pre_primary", 1);
    await learnerIn(s, "g1", "primary", 1);
    await learnerIn(s, "g2", "primary", 2);
    await learnerIn(s, "f1", "secondary", 1);
    await learnerIn(s, "nolevel", null, 1);

    await fee(s, "Grade 1 levy", 1_000, { form_level: 1, education_level: "primary" });
    await fee(s, "Year 1 books", 200, { form_level: 1 }); // no level: the old rule
    await fee(s, "Playgroup snack", 30, { form_level: 1, education_level: "playgroup" });
    await fee(s, "Secondary 1 fee", 50, { form_level: 1, education_level: "secondary" });

    const preview = (await ok("GET", `/terms/${s.t[0]}/billing-preview`)).billing_preview;
    expect(preview).toMatchObject({ would_create: 5, nothing_to_bill: 1, problems: [] });
    expect(await bill(s.t[0])).toMatchObject({ created: 5 });
    expect(await totals(s.t[0])).toEqual({
      pg: ksh(200 + 30),
      pp1: ksh(200),
      g1: ksh(200 + 1_000),
      f1: ksh(200 + 50),
      nolevel: ksh(200 + 50), // a class with no level recorded is read as secondary, as the web reads it
    });
    // the preview said the same as the run
    expect(preview.total_minor).toBe(ksh(230 + 200 + 1_200 + 250 + 250));
  });

  it("the level shows on the fee and on its items, and is saved with a fee made without one as null", async () => {
    const s = await school();
    const withLevel = await fee(s, "Levy", 100, { form_level: 4, education_level: "primary" });
    expect(withLevel).toMatchObject({ applies_to: "form_level", form_level: 4, education_level: "primary" });
    const plain = await fee(s, "Plain levy", 100, { form_level: 4 });
    expect(plain.education_level).toBeNull();
    const everyone = await fee(s, "Everyone", 100, { applies_to: "all" });
    expect(everyone.education_level).toBeNull();
    const listed = (await ok("GET", `/fees?academic_year_id=${s.year}`)).fees as Json[];
    expect(listed.find((f) => f.id === withLevel.id)).toMatchObject({ education_level: "primary", form_level: 4 });
    expect(listed.find((f) => f.id === plain.id)!.education_level).toBeNull();
    // the item row carries the same copy (billing reads it), and the legacy item endpoint shows it
    const dbItems = await owner<{ education_level: string | null }>(`SELECT education_level FROM finance_fee_items WHERE fee_id = $1`, [withLevel.id]);
    expect(dbItems.map((r) => r.education_level)).toEqual(["primary"]);
    const legacy = (await ok("GET", `/fee-items?termId=${s.t[0]}`)).fee_items as Json[];
    expect(legacy.find((i) => i.id === withLevel.items[0].id)).toMatchObject({ education_level: "primary" });
  });

  it("a level is refused unless it goes with one year group and takes that year", async () => {
    const s = await school();
    const bad = async (audience: Json) => {
      const res = await api("POST", "/fees", { name: "Bad", amounts: [], ...audience });
      expect(res.statusCode, JSON.stringify(audience) + res.body).toBe(400);
    };
    await bad({ applies_to: "all", education_level: "primary" }); // a level needs a year group fee
    await bad({ applies_to: "day", education_level: "primary" });
    await bad({ applies_to: "form_level", education_level: "primary" }); // and a year number
    await bad({ applies_to: "form_level", form_level: 7, education_level: "primary" }); // primary has years 1-6
    await bad({ applies_to: "form_level", form_level: 2, education_level: "playgroup" }); // playgroup has year 1 only
    await bad({ applies_to: "form_level", form_level: 5, education_level: "pre_primary" });
    await bad({ applies_to: "form_level", form_level: 1, education_level: "kindergarten" }); // not a level
    for (const [level, year] of [["playgroup", 1], ["pre_primary", 2], ["primary", 6], ["junior_secondary", 9], ["senior_school", 12], ["secondary", 4]] as const) {
      await fee(s, `${level} ${year}`, 10, { form_level: year, education_level: level });
    }
    // the database says the same, whatever the application does
    await expect(owner(`INSERT INTO finance_fees (tenant_id, name, applies_to, form_level, education_level) VALUES ($1, 'Raw', 'all', NULL, 'primary')`, [A()])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`INSERT INTO finance_fees (tenant_id, name, applies_to, form_level, education_level) VALUES ($1, 'Raw', 'form_level', 7, 'primary')`, [A()])).rejects.toMatchObject({ code: "23514" });
    const sf = await fee(s, "Raw item", 10, { form_level: 3, education_level: "primary" });
    await expect(owner(`UPDATE finance_fee_items SET applies_to = 'day' WHERE fee_id = $1`, [sf.id])).rejects.toMatchObject({ code: "23514" });
  });

  it("changing a fee: moving the year or who pays clears the level unless one is named; leaving them alone keeps it; a level can be set and cleared", async () => {
    const s = await school();
    const created = await fee(s, "Movable", 100, { form_level: 1, education_level: "primary" });
    const id = created.id as string;
    // a rename, a flag, an amount: the level stays
    let f = (await ok("PATCH", `/fees/${id}`, { name: "Movable levy" })).fee;
    expect(f).toMatchObject({ name: "Movable levy", form_level: 1, education_level: "primary" });
    f = (await ok("PATCH", `/fees/${id}`, { optional: true, amounts: [{ term_id: s.t[1], amount_minor: ksh(120) }] })).fee;
    expect(f.education_level).toBe("primary");
    // an amount added later gets the level too (billing reads the item)
    expect((await owner<{ education_level: string | null }>(`SELECT education_level FROM finance_fee_items WHERE fee_id = $1 AND active ORDER BY term_id`, [id])).map((r) => r.education_level)).toEqual(["primary", "primary"]);
    // the same year again, with or without the level: no change
    f = (await ok("PATCH", `/fees/${id}`, { form_level: 1 })).fee;
    expect(f.education_level).toBe("primary");
    // another year, naming its level: both change together on the fee and on every active item
    f = (await ok("PATCH", `/fees/${id}`, { form_level: 2, education_level: "pre_primary" })).fee;
    expect(f).toMatchObject({ form_level: 2, education_level: "pre_primary" });
    expect((await owner<{ form_level: number; education_level: string }>(`SELECT form_level, education_level FROM finance_fee_items WHERE fee_id = $1 AND active`, [id])).every((r) => r.form_level === 2 && r.education_level === "pre_primary")).toBe(true);
    // another year with no level (an old client): the level goes, it would not fit any more
    f = (await ok("PATCH", `/fees/${id}`, { form_level: 3 })).fee;
    expect(f).toMatchObject({ form_level: 3, education_level: null });
    expect((await owner<{ education_level: string | null }>(`SELECT education_level FROM finance_fee_items WHERE fee_id = $1 AND active`, [id])).every((r) => r.education_level === null)).toBe(true);
    // a level can be added to a fee that has none, and taken off by naming null
    f = (await ok("PATCH", `/fees/${id}`, { education_level: "primary" })).fee;
    expect(f).toMatchObject({ form_level: 3, education_level: "primary" });
    f = (await ok("PATCH", `/fees/${id}`, { education_level: null })).fee;
    expect(f.education_level).toBeNull();
    // moving to who-pays-everyone clears it as well
    await ok("PATCH", `/fees/${id}`, { education_level: "primary" });
    f = (await ok("PATCH", `/fees/${id}`, { applies_to: "all", form_level: null })).fee;
    expect(f).toMatchObject({ applies_to: "all", form_level: null, education_level: null });
    // refused: a level that does not take the year, and a level on a fee that is not for a year group
    await ok("PATCH", `/fees/${id}`, { applies_to: "form_level", form_level: 1 });
    expect((await api("PATCH", `/fees/${id}`, { education_level: "junior_secondary" })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { form_level: 8, education_level: "primary" })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { applies_to: "day", form_level: null, education_level: "primary" })).statusCode).toBe(400);
    expect((await ok("GET", `/fees?academic_year_id=${s.year}`)).fees.find((x: Json) => x.id === id)).toMatchObject({ applies_to: "form_level", form_level: 1, education_level: null });
    // the change is in the audit trail
    expect(await owner(`SELECT 1 FROM security_audit_events WHERE event_type = 'finance.fee.updated' AND detail->>'feeId' = $1 AND detail->'to'->>'educationLevel' = 'pre_primary'`, [id])).toHaveLength(1);
  });

  it("the live fee-items endpoints know no level: a new item never joins a fee that names one, and an old client's change of year clears the level", async () => {
    const s = await school();
    const withLevel = await fee(s, "Levy", 100, { form_level: 1, education_level: "primary" });
    // the same name and scope in a term the level fee has no amount in: a fee of its own, with no level
    const legacy = (await ok("POST", "/fee-items", { term_id: s.t[1], name: "Levy", amount_minor: ksh(300), applies_to: "form_level", form_level: 1 }, 201)).fee_item as Json;
    const own = (await owner<{ fee_id: string; education_level: string | null }>(`SELECT fee_id, education_level FROM finance_fee_items WHERE id = $1`, [legacy.id]))[0]!;
    expect(own.fee_id).not.toBe(withLevel.id);
    expect(own.education_level).toBeNull();
    expect((await owner<{ education_level: string | null }>(`SELECT education_level FROM finance_fees WHERE id = $1`, [own.fee_id]))[0]!.education_level).toBeNull();
    // a second legacy item in the term the fee that has no level has no amount in joins it, as before
    const joined = (await ok("POST", "/fee-items", { term_id: s.t[0], name: "Levy", amount_minor: ksh(300), applies_to: "form_level", form_level: 1 }, 201)).fee_item as Json;
    expect((await owner<{ fee_id: string }>(`SELECT fee_id FROM finance_fee_items WHERE id = $1`, [joined.id]))[0]!.fee_id).toBe(own.fee_id);
    // the old client moves the level fee's item to another year: the fee and its items lose the level (the pair would be wrong)
    await ok("PATCH", `/fee-items/${withLevel.items[0].id}`, { form_level: 2 });
    expect((await owner<{ form_level: number; education_level: string | null }>(`SELECT form_level, education_level FROM finance_fees WHERE id = $1`, [withLevel.id]))[0]).toEqual({ form_level: 2, education_level: null });
    // an old client that renames the item leaves the level of a fee that did not move
    const keep = await fee(s, "Keeps", 100, { form_level: 3, education_level: "primary" });
    await ok("PATCH", `/fee-items/${keep.items[0].id}`, { name: "Kept" });
    expect((await owner<{ education_level: string | null }>(`SELECT education_level FROM finance_fees WHERE id = $1`, [keep.id]))[0]!.education_level).toBe("primary");
  });
});
