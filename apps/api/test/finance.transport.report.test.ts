import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * The transport report, slice 2b of the fee structure (docs/handoffs/FEE-STRUCTURE-DESIGN.md): per route and fare band, riders, what a term
 * BILLED for transport (live, not voided, invoice lines of transport fees), the status of those learners' invoices (never per line: a payment
 * settles an invoice), and the riders with no price, found by the same rule the billing planner uses.
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("GET /finance/reports/transport", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let driver: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const send = (method: Method, url: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  const api = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}/finance${path}`, payload, token, tenant);
  const tapi = (method: Method, path: string, payload?: unknown, token = admin, tenant = A()) => send(method, `/v1/tenants/${tenant}${path}`, payload, token, tenant);
  const ok = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await api(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const tok = async (method: Method, path: string, payload?: unknown, status = 200) => {
    const res = await tapi(method, path, payload);
    expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(status);
    return res.json() as Json;
  };
  const report = async (termId: string) => (await ok("GET", `/reports/transport?term_id=${termId}`)).transport_report as Json;
  const bill = (termId: string) => ok("POST", "/billing-runs", { term_id: termId, due_on: "2035-12-31" }, 201);

  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `TRR${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `TRR${tag} T${i}`]))[0]!.id);
    }
    return { year, t, tag };
  }
  async function learner(s: { tag: string }, no: string, o: { active?: boolean } = {}) {
    const id = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding) VALUES ($1, $2, $3, 'female', false) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`],
    ))[0]!.id;
    if (o.active === false) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  async function fee(s: { t: string[] }, name: string, amounts: number[], o: Json = {}) {
    const body = { name, applies_to: "all", amounts: amounts.map((a, i) => ({ term_id: s.t[i], amount_minor: ksh(a) })), ...o };
    return (await ok("POST", "/fees", body, 201)).fee.id as string;
  }
  async function band(s: { tag: string }, name: string, twoWay: number, oneWay: number | null = null) {
    const full = `${name} ${s.tag}`;
    await ok("POST", "/transport/fare-bands", { name: full, two_way_minor: ksh(twoWay), ...(oneWay === null ? {} : { one_way_minor: ksh(oneWay) }) }, 201);
    return { id: ((await ok("GET", "/transport/fare-bands")).fare_bands as Json[]).find((b) => b.name === full)!.id as string, name: full };
  }
  async function route(s: { tag: string }, suffix: string, stops: Array<{ name: string; band?: string }>) {
    const r = (await tok("POST", "/transport-routes", { name: `Route ${s.tag}${suffix}` }, 201)).route.id as string;
    const out = await tok("PUT", `/transport-routes/${r}/stops`, { stops: stops.map((x) => ({ name: x.name, ...(x.band ? { fare_band_id: x.band } : {}) })) });
    return { id: r, name: `Route ${s.tag}${suffix}`, stops: out.stops.map((x: Json) => x.id as string) };
  }
  const ride = (learnerId: string, routeId: string, stopId: string | null, trip?: "two_way" | "one_way") =>
    tok("PUT", "/learner-transport", { learner_id: learnerId, route_id: routeId, stop_id: stopId, ...(trip ? { trip } : {}) });
  const invoiceOf = async (termId: string, learnerId: string) =>
    (await owner<{ id: string }>(`SELECT id FROM finance_invoices WHERE term_id = $1 AND learner_id = $2 AND voided_at IS NULL`, [termId, learnerId]))[0]!.id;
  /** the table of a report as the screen would draw it: route, band, riders, billed learners, billed shillings, paid / part paid / unpaid / overdue */
  const table = (rows: Json[]) =>
    rows.map((r) => [
      r.route_name,
      r.band_name,
      r.riders,
      r.billed_learners,
      r.billed_minor / 100,
      r.invoices.paid,
      r.invoices.part_paid,
      r.invoices.unpaid,
      r.invoices.overdue,
    ]);
  const figs = (f: Json) => [f.riders, f.billed_learners, f.billed_minor / 100, f.invoices.paid, f.invoices.part_paid, f.invoices.unpaid, f.invoices.overdue];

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
    const hash = await hashPassword(PASSWORD);
    const member = async (email: string, tenant: string, role: string, loginId: string) => {
      const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, `TRR ${role}`]))[0]!.id;
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [uid, tenant, role, loginId]);
      return login({ email, password: PASSWORD });
    };
    const tag = randomUUID().slice(0, 6);
    adminB = await member(`trr-admin-b-${tag}@example.com`, ids.tenantB, "school_admin", "AD-7711");
    driver = await member(`trr-driver-a-${tag}@example.com`, A(), "driver", "DR-7711");
  }, 180_000);
  // riders are school-wide: every test starts with nobody riding, so a report only ever shows its own test's riders
  beforeEach(async () => {
    await owner(`DELETE FROM learner_transport WHERE tenant_id = $1`, [A()]);
  });
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("per route and band: riders, billed, invoice status per learner; the unpriced riders apart; a voided invoice leaves; a payment moves no billed figure", async () => {
    const s = await school(2);
    await fee(s, "School fees", [10_000, 10_000]);
    await fee(s, "Bus", [0, 0], { source: "transport" });
    const zoneA = await band(s, "Zone A", 3_500, 2_000);
    const zoneB = await band(s, "Zone B", 5_000); // no one-way price
    const r1 = await route(s, " one", [{ name: "Kasarani", band: zoneA.id }, { name: "Roysambu", band: zoneB.id }, { name: "Stage" }]);
    const r2 = await route(s, " two", [{ name: "Thika", band: zoneB.id }]);
    const L = Object.fromEntries(await Promise.all(["1", "2", "3", "4", "5", "6", "7", "8"].map(async (n) => [n, await learner(s, n)])));
    // priced riders: 1 two way and 2 one way in Zone A (3,500 and 2,000), 3 and 4 in Zone B (5,000), 8 in Zone A
    await ride(L["1"]!, r1.id, r1.stops[0]!);
    await ride(L["2"]!, r1.id, r1.stops[0]!, "one_way");
    await ride(L["3"]!, r1.id, r1.stops[1]!);
    await ride(L["4"]!, r2.id, r2.stops[0]!);
    await ride(L["8"]!, r1.id, r1.stops[0]!);
    expect((await bill(s.t[0]!)).billing_run).toBeTruthy();
    // riders who cannot be priced join after the run: 5 has no stop, 6 is at a stop with no band, 7 rides one way on a band with no one-way price
    await ride(L["5"]!, r1.id, null);
    await ride(L["6"]!, r1.id, r1.stops[2]!);
    await ride(L["7"]!, r2.id, r2.stops[0]!, "one_way");

    const before = await report(s.t[0]!);
    expect(before).toMatchObject({ term_id: s.t[0], unpriced_count: 3 });
    expect(table(before.by_route_band)).toEqual([
      [r1.name, zoneA.name, 3, 3, 9_000, 0, 0, 3, 0],
      [r1.name, zoneB.name, 1, 1, 5_000, 0, 0, 1, 0],
      [r1.name, null, 2, 0, 0, 0, 0, 0, 0],
      [r2.name, zoneB.name, 2, 1, 5_000, 0, 0, 1, 0],
    ]);
    expect(figs(before.totals)).toEqual([8, 5, 19_000, 0, 0, 5, 0]);

    // payments settle an invoice, not a line: the billed figures do not move, only the status counts do. 1 pays in full, 2 pays part,
    // 4's invoice falls past its due date, 3 stays unpaid; 8's invoice is voided
    await ok("POST", "/payments", { invoice_id: await invoiceOf(s.t[0]!, L["1"]!), amount_minor: ksh(13_500), method: "cash", reference: "TRR-1" }, 201);
    await ok("POST", "/payments", { invoice_id: await invoiceOf(s.t[0]!, L["2"]!), amount_minor: ksh(5_000), method: "cash", reference: "TRR-2" }, 201);
    await owner(`UPDATE finance_invoices SET due_on = '2020-02-01' WHERE id = $1`, [await invoiceOf(s.t[0]!, L["4"]!)]);
    const paid = await report(s.t[0]!);
    expect(table(paid.by_route_band)).toEqual([
      [r1.name, zoneA.name, 3, 3, 9_000, 1, 1, 1, 0],
      [r1.name, zoneB.name, 1, 1, 5_000, 0, 0, 1, 0],
      [r1.name, null, 2, 0, 0, 0, 0, 0, 0],
      [r2.name, zoneB.name, 2, 1, 5_000, 0, 0, 0, 1],
    ]);
    expect(paid.totals.billed_minor).toBe(before.totals.billed_minor);
    await ok("POST", `/invoices/${await invoiceOf(s.t[0]!, L["8"]!)}/void`, { reason: "Billed in error" });

    const after = await report(s.t[0]!);
    expect(table(after.by_route_band)).toEqual([
      [r1.name, zoneA.name, 3, 2, 5_500, 1, 1, 0, 0], // 8 still rides, but their voided invoice is no longer in the figures
      [r1.name, zoneB.name, 1, 1, 5_000, 0, 0, 1, 0],
      [r1.name, null, 2, 0, 0, 0, 0, 0, 0],
      [r2.name, zoneB.name, 2, 1, 5_000, 0, 0, 0, 1],
    ]);
    expect(after.by_route.map((b: Json) => [b.route_name, ...figs(b)])).toEqual([
      [r1.name, 6, 3, 10_500, 1, 1, 1, 0],
      [r2.name, 2, 1, 5_000, 0, 0, 0, 1],
    ]);
    expect(after.by_band.map((b: Json) => [b.band_name, ...figs(b)])).toEqual([
      [zoneA.name, 3, 2, 5_500, 1, 1, 0, 0],
      [zoneB.name, 3, 2, 10_000, 0, 0, 1, 1],
      [null, 2, 0, 0, 0, 0, 0, 0],
    ]);
    expect(figs(after.totals)).toEqual([8, 4, 15_500, 1, 1, 1, 1]);
    // the total is what the invoices carry: the live transport lines of the term, read straight from the database
    const lines = await owner<{ n: string }>(
      `SELECT COALESCE(sum(ln.amount_minor), 0)::text AS n
         FROM finance_invoice_lines ln
         JOIN finance_invoices i ON i.id = ln.invoice_id AND i.voided_at IS NULL
         JOIN finance_fee_items fi ON fi.id = ln.fee_item_id
         JOIN finance_fees f ON f.id = fi.fee_id AND f.source = 'transport'
        WHERE i.tenant_id = $1 AND i.term_id = $2`,
      [A(), s.t[0]],
    );
    expect(Number(lines[0]!.n)).toBe(after.totals.billed_minor);

    // the riders with no price, by route then name, each with the planner's code and sentence
    expect(after.unpriced_count).toBe(3);
    expect(after.unpriced_riders.map((u: Json) => [u.full_name, u.admission_no, u.route_name, u.stop_name, u.band_name, u.trip, u.code])).toEqual([
      ["Learner 5", `${s.tag}-5`, r1.name, null, null, "two_way", "transport_rider_no_stop"],
      ["Learner 6", `${s.tag}-6`, r1.name, "Stage", null, "two_way", "transport_stop_no_band"],
      ["Learner 7", `${s.tag}-7`, r2.name, "Thika", zoneB.name, "one_way", "transport_no_one_way_price"],
    ]);
    expect(after.unpriced_riders[2].message).toBe(`Fare band "${zoneB.name}" has no one-way price but one-way riders are in it`);
    // ... and it is the planner's own list: Term 2 bills a transport fee to the same riders, and its preview names the same three learners
    const preview = (await ok("GET", `/terms/${s.t[1]}/billing-preview`)).billing_preview as Json;
    expect(preview.problems.map((p: Json) => [p.code, p.count]).sort()).toEqual([
      ["transport_no_one_way_price", 1],
      ["transport_rider_no_stop", 1],
      ["transport_stop_no_band", 1],
    ]);
    expect(preview.problems.reduce((n: number, p: Json) => n + p.count, 0)).toBe(after.unpriced_count);
    // a report only reads
    expect(await report(s.t[0]!)).toEqual(after);
  });

  it("a rider who changed stop after billing is under the new band; a learner billed for transport who stopped riding is under a null route", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    await fee(s, "Bus", [0], { source: "transport" });
    const zoneA = await band(s, "Zone A", 3_500);
    const zoneB = await band(s, "Zone B", 5_000);
    const r = await route(s, "", [{ name: "Kasarani", band: zoneA.id }, { name: "Roysambu", band: zoneB.id }]);
    const x = await learner(s, "x");
    const y = await learner(s, "y");
    await ride(x, r.id, r.stops[0]!);
    await ride(y, r.id, r.stops[0]!);
    await bill(s.t[0]!);
    expect(table((await report(s.t[0]!)).by_route_band)).toEqual([[r.name, zoneA.name, 2, 2, 7_000, 0, 0, 2, 0]]);
    // x moves to the other stop: the line they were billed (Zone A, 3,500) is reported where they ride now
    await ride(x, r.id, r.stops[1]!);
    expect(table((await report(s.t[0]!)).by_route_band)).toEqual([
      [r.name, zoneA.name, 1, 1, 3_500, 0, 0, 1, 0],
      [r.name, zoneB.name, 1, 1, 3_500, 0, 0, 1, 0],
    ]);
    // y stops riding: still billed, so still in the total, under a null route and band
    await owner(`DELETE FROM learner_transport WHERE learner_id = $1`, [y]);
    const gone = await report(s.t[0]!);
    expect(table(gone.by_route_band)).toEqual([
      [r.name, zoneB.name, 1, 1, 3_500, 0, 0, 1, 0],
      [null, null, 0, 1, 3_500, 0, 0, 1, 0],
    ]);
    expect(gone.by_route.map((b: Json) => [b.route_name, b.riders, b.billed_minor / 100])).toEqual([[r.name, 1, 3_500], [null, 0, 3_500]]);
    expect(figs(gone.totals)).toEqual([1, 2, 7_000, 0, 0, 2, 0]);
  });

  it("an archived learner is neither a rider nor an unpriced rider; a term nobody was billed for answers zero figures with the riders listed", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    const zoneA = await band(s, "Zone A", 3_500);
    const r = await route(s, "", [{ name: "Kasarani", band: zoneA.id }, { name: "Stage" }]);
    const active = await learner(s, "a");
    const gone = await learner(s, "g");
    const lost = await learner(s, "l");
    await ride(active, r.id, r.stops[0]!);
    await ride(gone, r.id, r.stops[1]!); // a stop with no band ...
    await ride(lost, r.id, null);
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [gone]); // ... but the learner is archived afterwards
    const rep = await report(s.t[0]!);
    expect(table(rep.by_route_band)).toEqual([
      [r.name, zoneA.name, 1, 0, 0, 0, 0, 0, 0],
      [r.name, null, 1, 0, 0, 0, 0, 0, 0],
    ]);
    expect(figs(rep.totals)).toEqual([2, 0, 0, 0, 0, 0, 0]);
    expect(rep.unpriced_riders.map((u: Json) => u.full_name)).toEqual(["Learner l"]);
    expect(rep.unpriced_count).toBe(1);
  });

  it("a school with no riders and no billing answers an empty report", async () => {
    const s = await school(1);
    const rep = await report(s.t[0]!);
    expect(rep).toEqual({
      term_id: s.t[0],
      academic_year_id: s.year,
      totals: { riders: 0, billed_learners: 0, billed_minor: 0, invoices: { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 } },
      by_route_band: [],
      by_route: [],
      by_band: [],
      unpriced_count: 0,
      unpriced_riders: [],
    });
  });

  it("school B sees none of school A's riders or billing, and cannot ask for A's term; unknown or missing terms are refused", async () => {
    const s = await school(1);
    await fee(s, "School fees", [10_000]);
    await fee(s, "Bus", [0], { source: "transport" });
    const zoneA = await band(s, "Zone A", 3_500);
    const r = await route(s, "", [{ name: "Kasarani", band: zoneA.id }, { name: "Stage" }]);
    const a = await learner(s, "a");
    const b = await learner(s, "b");
    await ride(a, r.id, r.stops[0]!);
    await bill(s.t[0]!);
    await ride(b, r.id, r.stops[1]!);
    expect((await report(s.t[0]!)).unpriced_count).toBe(1);
    // school B's own term: A's riders, routes, bands and unpriced riders are invisible
    const yearB = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, `TRRB${s.tag}`]))[0]!.id;
    const termB = (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, yearB, `TRRB${s.tag} T1`]))[0]!.id;
    const own = await api("GET", `/reports/transport?term_id=${termB}`, undefined, adminB, ids.tenantB);
    expect(own.statusCode, own.body).toBe(200);
    expect(own.json().transport_report).toMatchObject({ term_id: termB, by_route_band: [], by_route: [], by_band: [], unpriced_count: 0, unpriced_riders: [] });
    expect(figs(own.json().transport_report.totals)).toEqual([0, 0, 0, 0, 0, 0, 0]);
    // A's term through B's own school is not found, and through A's school B's administrator is refused
    expect((await api("GET", `/reports/transport?term_id=${s.t[0]}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await api("GET", `/reports/transport?term_id=${s.t[0]}`, undefined, adminB, ids.tenantA)).statusCode).toBe(403);
    expect((await api("GET", `/reports/transport?term_id=${randomUUID()}`)).statusCode).toBe(404);
    expect((await api("GET", "/reports/transport")).statusCode).toBe(400);
    expect((await api("GET", "/reports/transport?term_id=not-a-uuid")).statusCode).toBe(400);
  });

  it("the report is finance: a teacher and a driver (transport only) are refused, and so is a caller with no token", async () => {
    const s = await school(1);
    for (const token of [teacher, driver]) {
      const res = await api("GET", `/reports/transport?term_id=${s.t[0]}`, undefined, token);
      expect(res.statusCode, res.body).toBe(403);
    }
    expect((await api("GET", `/reports/transport?term_id=${s.t[0]}`, undefined, "not-a-token")).statusCode).toBe(401);
    expect((await api("GET", `/reports/transport?term_id=${s.t[0]}`)).statusCode).toBe(200);
  });
});
