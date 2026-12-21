import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * A uniform price list item can name the LEVEL of the year group it is sold to as well as the year number (migration 189), the same as a fee
 * (migration 187). Playgroup, PP1, Grade 1 and Form 1 are all year number 1, so a "Grade 1 jersey" used to be sold to all four; with a level it is
 * sold to Grade 1 and nothing else. An item that names no level (every item made before 189) keeps the old meaning: every class at that year number.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("a uniform item names a level as well as a year number", () => {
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
  const events = (type: string) => owner<{ detail: Json }>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = $2 ORDER BY occurred_at, id`, [A(), type]);

  /** A fresh academic year whose first term is the CURRENT term (a uniform sale goes on the current term's invoice). */
  async function school() {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `UL${tag}`]))[0]!.id;
    const term = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, `UL${tag} T1`]))[0]!.id;
    await owner(`UPDATE academic_terms SET is_current = false WHERE tenant_id = $1 AND is_current`, [A()]);
    await owner(`UPDATE academic_terms SET is_current = true WHERE id = $1`, [term]);
    return { year, term, tag };
  }
  type School = Awaited<ReturnType<typeof school>>;
  /** A learner in a class of the given level (null: a class that has no level recorded) and year number. */
  async function learnerIn(s: School, no: string, level: string | null, year: number) {
    const cls = (await owner<{ id: string }>(
      `INSERT INTO classes (tenant_id, academic_year_id, name, form_level, education_level) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
      [A(), s.year, `UL${s.tag} ${no}`, year, level],
    ))[0]!.id;
    const id = (await owner<{ id: string }>(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) VALUES ($1, $2, $3, 'female') RETURNING id`, [A(), `${s.tag}-${no}`, `Learner ${no}`]))[0]!.id;
    await owner(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [A(), id, cls, s.year]);
    return id;
  }
  let itemNo = 0;
  /** One price list item; the name is unique to this call unless `same` is given. */
  async function item(name: string, audience: Json = { applies_to: "all" }, o: Json = {}) {
    itemNo++;
    return (await ok("POST", "/uniform/items", { name: `${name} ${seq}.${itemNo}`, price_minor: ksh(500), ...audience, ...o }, 201)).uniform_item as Json;
  }
  const sell = (learner_id: string, uniform_item_id: string) => api("POST", "/uniform/sales", { learner_id, lines: [{ uniform_item_id, quantity: 1 }] });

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

  it("'Grade 1 jersey' is sold to Grade 1 and nothing else; an item with no level is still sold to every class at that year number", async () => {
    const s = await school();
    const pg = await learnerIn(s, "pg", "playgroup", 1);
    const pp1 = await learnerIn(s, "pp1", "pre_primary", 1);
    const g1 = await learnerIn(s, "g1", "primary", 1);
    const f1 = await learnerIn(s, "f1", "secondary", 1);
    const nolevel = await learnerIn(s, "nolevel", null, 1);
    const g2 = await learnerIn(s, "g2", "primary", 2);
    await ok("POST", "/fees", { name: `Fees ${s.tag}`, applies_to: "all", amounts: [{ term_id: s.term, amount_minor: ksh(1_000) }] }, 201);
    expect(await bill(s.term)).toMatchObject({ created: 6 });

    const jersey = await item("Grade 1 jersey", { applies_to: "form_level", form_level: 1, education_level: "primary" });
    const bib = await item("Playgroup bib", { applies_to: "form_level", form_level: 1, education_level: "playgroup" });
    const tie = await item("Year 1 tie", { applies_to: "form_level", form_level: 1 }); // no level: the old rule
    const form1 = await item("Form 1 blazer", { applies_to: "form_level", form_level: 1, education_level: "secondary" });
    expect(jersey).toMatchObject({ applies_to: "form_level", form_level: 1, education_level: "primary" });
    expect(tie.education_level).toBeNull();

    // the Grade 1 jersey: Grade 1 only
    expect((await sell(g1, jersey.id)).statusCode).toBe(201);
    for (const [who, learner] of [["PP1", pp1], ["Playgroup", pg], ["Form 1", f1], ["Grade 2", g2]] as const) {
      const refused = await sell(learner, jersey.id);
      expect(refused.statusCode, who).toBe(422);
      expect(refused.json().error.message, who).toMatch(/only sold to Grade 1/);
    }
    // the refusal says which year group the learner is in, in the school's words
    expect((await sell(pp1, jersey.id)).json().error.message).toMatch(/is in PP1$/);
    expect((await sell(pg, jersey.id)).json().error.message).toMatch(/is in Playgroup$/);
    expect((await sell(f1, jersey.id)).json().error.message).toMatch(/is in Form 1$/);
    // a class with no level recorded counts as secondary, as everywhere a fee is matched
    expect((await sell(nolevel, jersey.id)).json().error.message).toMatch(/is in Form 1$/);
    expect((await sell(nolevel, form1.id)).statusCode).toBe(201);

    // the Playgroup bib: Playgroup only
    expect((await sell(pg, bib.id)).statusCode).toBe(201);
    expect((await sell(pp1, bib.id)).statusCode).toBe(422);

    // an item with no level: every class at year 1, whatever its level, and still refused for another year number
    for (const learner of [pg, pp1, g1, f1, nolevel]) expect((await sell(learner, tie.id)).statusCode).toBe(201);
    const wrongYear = await sell(g2, tie.id);
    expect(wrongYear.statusCode).toBe(422);
    expect(wrongYear.json().error.message).toMatch(/only sold to form level 1, and Learner g2 is in form level 2$/);

    // what was sold went on the learners' invoices (1,000 fee + 500 per item sold)
    const total = async (learner: string) => Number((await owner<{ t: string }>(`SELECT total_minor::text AS t FROM finance_invoices WHERE tenant_id = $1 AND learner_id = $2 AND term_id = $3 AND voided_at IS NULL`, [A(), learner, s.term]))[0]!.t);
    expect(await total(g1)).toBe(ksh(1_000 + 500 + 500)); // jersey + tie
    expect(await total(pp1)).toBe(ksh(1_000 + 500)); // tie only
    expect(await total(pg)).toBe(ksh(1_000 + 500 + 500)); // bib + tie
  });

  it("the level shows on the item, an item made without one has none, and the audit trail carries it", async () => {
    await school();
    const withLevel = await item("Levelled", { applies_to: "form_level", form_level: 4, education_level: "primary" });
    expect(withLevel).toMatchObject({ applies_to: "form_level", form_level: 4, education_level: "primary" });
    const plain = await item("Plain", { applies_to: "form_level", form_level: 4 });
    expect(plain.education_level).toBeNull();
    const everyone = await item("Everyone");
    expect(everyone).toMatchObject({ applies_to: "all", form_level: null, education_level: null });

    const listed = ((await ok("GET", "/uniform/items")).uniform_items as Json[]).filter((i) => [withLevel.id, plain.id, everyone.id].includes(i.id));
    expect(Object.fromEntries(listed.map((i) => [i.id, i.education_level]))).toEqual({ [withLevel.id]: "primary", [plain.id]: null, [everyone.id]: null });

    expect((await events("finance.uniform.item_created")).map((e) => e.detail).find((d) => d.uniformItemId === withLevel.id)).toMatchObject({ formLevel: 4, educationLevel: "primary" });
    await ok("PATCH", `/uniform/items/${withLevel.id}`, { applies_to: "form_level", form_level: 5, education_level: "primary" });
    const updated = (await events("finance.uniform.item_updated")).map((e) => e.detail).find((d) => d.uniformItemId === withLevel.id);
    expect(updated).toMatchObject({ from: { formLevel: 4, educationLevel: "primary" }, to: { formLevel: 5, educationLevel: "primary" } });
  });

  it("refuses a level that does not fit: at the API and at the database", async () => {
    await school();
    const refused = async (audience: Json) => {
      itemNo++;
      const res = await api("POST", "/uniform/items", { name: `Bad ${seq}.${itemNo}`, price_minor: ksh(500), ...audience });
      expect(res.statusCode, JSON.stringify(audience)).toBe(400);
    };
    await refused({ applies_to: "all", education_level: "primary" }); // a level needs a year group
    await refused({ applies_to: "form_level", form_level: 7, education_level: "primary" }); // primary is years 1-6
    await refused({ applies_to: "form_level", form_level: 2, education_level: "playgroup" }); // playgroup is year 1 only
    await refused({ applies_to: "form_level", form_level: 5, education_level: "secondary" }); // secondary is years 1-4
    await refused({ applies_to: "form_level", form_level: 1, education_level: "nursery" }); // not a level
    for (const [lvl, year] of [["primary", 6], ["junior_secondary", 7], ["senior_school", 12], ["pre_primary", 2], ["secondary", 4], ["playgroup", 1]] as const) {
      await item(`${lvl} ${year}`, { applies_to: "form_level", form_level: year, education_level: lvl });
    }
    // the same rules at the database: a client that skips the API cannot store a pair no class has
    const direct = (applies_to: string, form_level: number | null, education_level: string) =>
      owner(`INSERT INTO finance_uniform_items (tenant_id, name, price_minor, applies_to, form_level, education_level) VALUES ($1, $2, 50000, $3, $4, $5)`, [A(), `Direct ${randomUUID()}`, applies_to, form_level, education_level]);
    await expect(direct("form_level", 7, "primary")).rejects.toMatchObject({ code: "23514" });
    await expect(direct("all", null, "primary")).rejects.toMatchObject({ code: "23514" });
  });

  it("changing who an item is for: a change of year number that names no level clears the level; naming one, or changing nothing about who, keeps it", async () => {
    await school();
    const levelled = await item("Patch", { applies_to: "form_level", form_level: 4, education_level: "primary" });
    const patch = async (body: Json, status = 200) => (await ok("PATCH", `/uniform/items/${levelled.id}`, body, status)).uniform_item as Json;

    // the price changes, who it is for does not: the level stays
    expect(await patch({ price_minor: ksh(700) })).toMatchObject({ price_minor: ksh(700), form_level: 4, education_level: "primary" });
    // the level alone, on the same year number
    expect(await patch({ education_level: "secondary" })).toMatchObject({ form_level: 4, education_level: "secondary" });
    expect(await patch({ education_level: "primary" })).toMatchObject({ form_level: 4, education_level: "primary" });
    // a level that does not take the year the item names is refused, and the item is as it was
    await patch({ education_level: "playgroup" }, 400);
    expect(((await ok("GET", "/uniform/items")).uniform_items as Json[]).find((i) => i.id === levelled.id)).toMatchObject({ form_level: 4, education_level: "primary" });
    // a client that knows no level moves the item to another year number: the level does not follow it
    expect(await patch({ applies_to: "form_level", form_level: 5 })).toMatchObject({ form_level: 5, education_level: null });
    // naming one with the move keeps it
    expect(await patch({ applies_to: "form_level", form_level: 6, education_level: "primary" })).toMatchObject({ form_level: 6, education_level: "primary" });
    // null takes the level off (every class at that year number again)
    expect(await patch({ education_level: null })).toMatchObject({ form_level: 6, education_level: null });
    // for every learner: no year, no level
    await patch({ applies_to: "form_level", form_level: 3, education_level: "primary" });
    expect(await patch({ applies_to: "all" })).toMatchObject({ applies_to: "all", form_level: null, education_level: null });
  });

  it("the same item and size for another level is another item; the same level is a duplicate", async () => {
    await school();
    const name = `Jersey ${randomUUID().slice(0, 6)}`;
    const make = (audience: Json) => api("POST", "/uniform/items", { name, size_label: "M", price_minor: ksh(900), ...audience });
    for (const [lvl, year] of [["playgroup", 1], ["pre_primary", 1], ["primary", 1], ["secondary", 1]] as const) {
      expect((await make({ applies_to: "form_level", form_level: year, education_level: lvl })).statusCode, lvl).toBe(201);
    }
    expect((await make({ applies_to: "form_level", form_level: 1 })).statusCode).toBe(201); // no level: its own item too
    expect((await make({ applies_to: "form_level", form_level: 2, education_level: "primary" })).statusCode).toBe(201);
    // a second of one of those is refused
    expect((await make({ applies_to: "form_level", form_level: 1, education_level: "primary" })).statusCode).toBe(409);
    expect((await make({ applies_to: "form_level", form_level: 1 })).statusCode).toBe(409);
  });
});
