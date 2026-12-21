import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { Tx } from "../src/db/sql.js";
import { withSystemTenantTransaction } from "../src/db/systemTenantTransaction.js";
import { hashPassword } from "../src/modules/identity/password.js";
import { billTerm } from "../src/modules/finance/invoices.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Transport prices, slice 2 of the fee structure (docs/handoffs/FEE-STRUCTURE-DESIGN.md): fare bands (the price list), a stop's band, a
 * rider's trip type, and a fee with source `transport`, which the one billing planner prices per rider (the stop's band price for the trip
 * type x the fee's unit_count). A rider who cannot be priced is never skipped: the preview lists them and billTerm refuses with a 422.
 * The Lite View numbers stay true: continuing 16,500, new comer 18,000, Term 2 15,000, and with a 3,500 two-way band 20,000 / 22,500
 * (the 24,000 of the sheet needs the Karate activity fee, slice 3).
 */

type Json = Record<string, any>;
type Method = "GET" | "POST" | "PUT" | "PATCH";
const PASSWORD = "correct-horse-battery";
const ksh = (n: number) => n * 100;

describe("transport fare bands and transport fees", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let driver: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const asApp = <T>(tenant: string, fn: (tx: Tx) => Promise<T>) => withSystemTenantTransaction(ctx.runtimePool, { tenantId: tenant, userId: ids.adminA }, fn);
  const send = (method: Method, url: string, payload?: unknown, token = admin, tenant = A(), headers: Record<string, string> = {}) =>
    ctx.app.inject({ method, url, headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant, ...headers }, ...(payload === undefined ? {} : { payload: payload as Json }) });
  /** finance routes: /v1/tenants/{t}/finance + path */
  const api = (method: Method, path: string, payload?: unknown, token = admin, tenant = A(), headers: Record<string, string> = {}) => send(method, `/v1/tenants/${tenant}/finance${path}`, payload, token, tenant, headers);
  /** the other transport routes: /v1/tenants/{t} + path */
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
  const bill = (termId: string, batchSize?: number) =>
    asApp(A(), (tx) => billTerm(tx, { tenantId: A(), actorUserId: ids.adminA, term_id: termId, due_on: "2035-12-31", ...(batchSize ? { batchSize } : {}) }));
  const audit = (kind: string, where = "") => owner<Json>(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = $2 ${where} ORDER BY occurred_at, id`, [A(), kind]);

  /** A fresh academic year with up to three terms (each test its own year, so billing never meets another test's data). */
  async function school(terms = 2) {
    seq++;
    const tag = `${seq}${randomUUID().slice(0, 4)}`;
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [A(), `TR${tag}`]))[0]!.id;
    const t: string[] = [];
    for (let i = 1; i <= terms; i++) {
      t.push((await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, $3, $4, '2020-01-01', '2035-12-31') RETURNING id`, [A(), year, i, `TR${tag} T${i}`]))[0]!.id);
    }
    return { year, t: t as [string, string, string], tag };
  }
  /** A term of school B (its own academic year), for the tests that name another school's term. */
  async function foreignTerm(tag: string) {
    const year = (await owner<{ id: string }>(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, `TRB${tag}`]))[0]!.id;
    return (await owner<{ id: string }>(`INSERT INTO academic_terms (tenant_id, academic_year_id, index, label, starts_on, ends_on) VALUES ($1, $2, 1, $3, '2020-01-01', '2035-12-31') RETURNING id`, [ids.tenantB, year, `TRB${tag} T1`]))[0]!.id;
  }
  async function learner(s: { tag: string }, no: string, o: { boarding?: boolean; newAdmission?: boolean; active?: boolean } = {}) {
    const id = (await owner<{ id: string }>(
      `INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding, new_admission) VALUES ($1, $2, $3, 'female', $4, $5) RETURNING id`,
      [A(), `${s.tag}-${no}`, `Learner ${no}`, o.boarding ?? false, o.newAdmission ?? false],
    ))[0]!.id;
    if (o.active === false) await owner(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [id]);
    return id;
  }
  async function fee(s: { t: string[] }, name: string, amounts: Array<number | null>, o: Json = {}) {
    const body = {
      name,
      applies_to: "all",
      amounts: amounts.flatMap((a, i) => (a === null ? [] : [{ term_id: s.t[i], amount_minor: ksh(a) }])),
      ...o,
    };
    return (await ok("POST", "/fees", body, 201)).fee.id as string;
  }
  /** a transport fee: its items carry 0 */
  const transportFee = (s: { t: string[] }, name: string, terms: Array<0 | null>, o: Json = {}) => fee(s, name, terms, { source: "transport", ...o });
  async function band(s: { tag: string }, name: string, twoWay: number, oneWay: number | null = null, areas = "") {
    const full = `${name} ${s.tag}`;
    const b = (await ok("POST", "/transport/fare-bands", { name: full, areas, two_way_minor: ksh(twoWay), ...(oneWay === null ? {} : { one_way_minor: ksh(oneWay) }) }, 201)).fare_band;
    return { id: b.id as string, name: full };
  }
  /** a route with stops (names given); `bands[i]` is the band of stop i (left out: no band). Returns the stop ids in order. */
  async function route(s: { tag: string }, stops: Array<{ name: string; band?: string }>, suffix = "") {
    const r = (await tok("POST", "/transport-routes", { name: `Route ${s.tag}${suffix}` }, 201)).route.id as string;
    const out = await tok("PUT", `/transport-routes/${r}/stops`, { stops: stops.map((x) => ({ name: x.name, ...(x.band ? { fare_band_id: x.band } : {}) })) });
    return { id: r, stops: out.stops.map((x: Json) => x.id as string) };
  }
  const ride = (learnerId: string, routeId: string, stopId: string | null, trip?: "two_way" | "one_way") =>
    tok("PUT", "/learner-transport", { learner_id: learnerId, route_id: routeId, stop_id: stopId, ...(trip ? { trip } : {}) });
  const preview = async (termId: string) => (await ok("GET", `/terms/${termId}/billing-preview`)).billing_preview as Json;
  const totals = async (termId: string) =>
    Object.fromEntries(
      (await owner<{ admission_no: string; total: number }>(
        `SELECT l.admission_no, i.total_minor::int AS total FROM finance_invoices i JOIN learners l ON l.id = i.learner_id WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.voided_at IS NULL`,
        [A(), termId],
      )).map((r) => [r.admission_no.replace(/^[^-]*-/, ""), r.total]),
    ) as Record<string, number>;
  const lineNames = async (termId: string, no: string) =>
    (await owner<{ name: string }>(
      `SELECT ln.name FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id JOIN learners l ON l.id = i.learner_id
        WHERE i.term_id = $1 AND i.voided_at IS NULL AND l.admission_no LIKE $2 ORDER BY ln.name`, [termId, `%-${no}`])).map((r) => r.name);
  const invoiceCount = async (termId: string) => (await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoices WHERE tenant_id = $1 AND term_id = $2`, [A(), termId]))[0]!.n;
  const refusal = async (termId: string) => {
    const res = await api("POST", "/billing-runs", { term_id: termId, due_on: "2035-12-31" });
    expect(res.statusCode, res.body).toBe(422);
    return res.json().error as Json;
  };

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
      const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, $3, 'active') RETURNING id`, [email, hash, `TR ${role}`]))[0]!.id;
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, $3, $4)`, [uid, tenant, role, loginId]);
      return login({ email, password: PASSWORD });
    };
    const tag = randomUUID().slice(0, 6);
    adminB = await member(`tr-admin-b-${tag}@example.com`, ids.tenantB, "school_admin", "AD-7701");
    // a driver of school A: holds the transport read permission and nothing in finance
    driver = await member(`tr-driver-a-${tag}@example.com`, A(), "driver", "DR-7701");
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });
  // each test bills the whole school: only its own learners may be active
  beforeEach(async () => {
    await owner(`UPDATE learners SET active = false, archived_at = now() WHERE tenant_id = $1 AND active`, [A()]);
  });

  it("fare bands: create, list, change and switch off, with the money rules, a unique name and an audit trail", async () => {
    const s = await school(1);
    const created = (await ok("POST", "/transport/fare-bands", { name: `Zone A ${s.tag}`, areas: "Kasarani, Roysambu", two_way_minor: ksh(3_500), one_way_minor: ksh(2_000) }, 201)).fare_band;
    expect(created).toMatchObject({ name: `Zone A ${s.tag}`, areas: "Kasarani, Roysambu", two_way_minor: ksh(3_500), one_way_minor: ksh(2_000), active: true, stop_count: 0 });
    const noOneWay = (await ok("POST", "/transport/fare-bands", { name: `Zone B ${s.tag}`, two_way_minor: ksh(5_000) }, 201)).fare_band;
    expect(noOneWay).toMatchObject({ areas: "", one_way_minor: null });
    const list = (await ok("GET", "/transport/fare-bands")).fare_bands as Json[];
    expect(list.map((b) => b.id)).toEqual(expect.arrayContaining([created.id, noOneWay.id]));
    // one name per school, ignoring case and spacing
    expect((await api("POST", "/transport/fare-bands", { name: ` zone a ${s.tag.toUpperCase()} `, two_way_minor: ksh(100) })).statusCode).toBe(409);
    // the money rules: whole shillings, more than 0, at most KES 50 million, no unknown field
    for (const payload of [
      { name: "x", two_way_minor: 0 },
      { name: "x", two_way_minor: -100 },
      { name: "x", two_way_minor: 150 },
      { name: "x", two_way_minor: 1.5 },
      { name: "x", two_way_minor: ksh(50_000_001) },
      { name: "x", two_way_minor: ksh(100), one_way_minor: 0 },
      { name: "x", two_way_minor: ksh(100), one_way_minor: 150 },
      { name: "", two_way_minor: ksh(100) },
      { name: "x".repeat(81), two_way_minor: ksh(100) },
      { name: "x", areas: "a".repeat(1001), two_way_minor: ksh(100) },
      { name: "x", two_way_minor: ksh(100), extra: 1 },
      { two_way_minor: ksh(100) },
    ]) {
      expect((await api("POST", "/transport/fare-bands", payload)).statusCode, JSON.stringify(payload)).toBe(400);
    }
    // change: price, one-way price (and clear it), name, areas
    const patched = (await ok("PATCH", `/transport/fare-bands/${created.id}`, { two_way_minor: ksh(3_600), one_way_minor: null, areas: "Kasarani" })).fare_band;
    expect(patched).toMatchObject({ two_way_minor: ksh(3_600), one_way_minor: null, areas: "Kasarani" });
    expect((await ok("PATCH", `/transport/fare-bands/${created.id}`, { one_way_minor: ksh(2_100), name: `Zone A2 ${s.tag}` })).fare_band).toMatchObject({ one_way_minor: ksh(2_100), name: `Zone A2 ${s.tag}` });
    expect((await api("PATCH", `/transport/fare-bands/${created.id}`, {})).statusCode).toBe(400);
    expect((await api("PATCH", `/transport/fare-bands/${created.id}`, { name: `Zone B ${s.tag}` })).statusCode).toBe(409);
    expect((await api("PATCH", `/transport/fare-bands/${created.id}`, { two_way_minor: 150 })).statusCode).toBe(400);
    expect((await api("PATCH", `/transport/fare-bands/${randomUUID()}`, { name: "Nope" })).statusCode).toBe(404);
    expect((await api("PATCH", `/transport/fare-bands/not-a-uuid`, { name: "Nope" })).statusCode).toBe(400);
    // a band a stop uses cannot be switched off; an unused one can, and back on
    const r = await route(s, [{ name: "Stop 1", band: created.id }]);
    expect((await ok("GET", "/transport/fare-bands")).fare_bands.find((b: Json) => b.id === created.id).stop_count).toBe(1);
    const busy = await api("PATCH", `/transport/fare-bands/${created.id}`, { active: false });
    expect(busy.statusCode, busy.body).toBe(409);
    expect((await ok("PATCH", `/transport/fare-bands/${noOneWay.id}`, { active: false })).fare_band.active).toBe(false);
    expect((await ok("GET", "/transport/fare-bands?active=false")).fare_bands.map((b: Json) => b.id)).toContain(noOneWay.id);
    expect((await ok("GET", "/transport/fare-bands?active=true")).fare_bands.map((b: Json) => b.id)).not.toContain(noOneWay.id);
    expect((await ok("PATCH", `/transport/fare-bands/${noOneWay.id}`, { active: true })).fare_band.active).toBe(true);
    expect(r.stops).toHaveLength(1);
    // audit: created twice, updated with before and after, a no-op change writes nothing
    expect(await audit("finance.transport_fare_band.created", `AND detail->>'bandId' = '${created.id}'`)).toHaveLength(1);
    const updates = await audit("finance.transport_fare_band.updated", `AND detail->>'bandId' = '${created.id}'`);
    expect(updates).toHaveLength(2);
    expect(updates[0]!.detail).toMatchObject({ from: { twoWayMinor: ksh(3_500), oneWayMinor: ksh(2_000) }, to: { twoWayMinor: ksh(3_600), oneWayMinor: null } });
    await ok("PATCH", `/transport/fare-bands/${created.id}`, { two_way_minor: ksh(3_600) });
    expect(await audit("finance.transport_fare_band.updated", `AND detail->>'bandId' = '${created.id}'`)).toHaveLength(2);
  });

  it("a stop's band is set in the stop editor and a rider's trip in the learner transport call; both are read back and audited", async () => {
    const s = await school(1);
    const a = await band(s, "Zone A", 3_500, 2_000);
    const b = await band(s, "Zone B", 5_000);
    const off = await band(s, "Zone Off", 1_000);
    await ok("PATCH", `/transport/fare-bands/${off.id}`, { active: false });
    const r = await route(s, [{ name: "Stop 1", band: a.id }, { name: "Stop 2" }]);
    // read back by the stops read and by the stop editor's answer
    const read = (await tok("GET", `/transport-routes/${r.id}/stops`)).stops as Json[];
    expect(read.map((x) => [x.name, x.fare_band_id])).toEqual([["Stop 1", a.id], ["Stop 2", null]]);
    // leaving fare_band_id out keeps it; null clears it; another band changes it
    const keep = await tok("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ id: r.stops[0], name: "Stop 1 renamed" }, { id: r.stops[1], name: "Stop 2", fare_band_id: b.id }] });
    expect(keep.stops.map((x: Json) => x.fare_band_id)).toEqual([a.id, b.id]);
    const cleared = await tok("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ id: r.stops[0], name: "Stop 1 renamed", fare_band_id: null }, { id: r.stops[1], name: "Stop 2", fare_band_id: b.id }] });
    expect(cleared.stops.map((x: Json) => x.fare_band_id)).toEqual([null, b.id]);
    // a band of this school that is switched on, only
    const put = (band: string) => tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ id: r.stops[0], name: "Stop 1 renamed", fare_band_id: band }, { id: r.stops[1], name: "Stop 2", fare_band_id: b.id }] });
    expect((await put(off.id)).statusCode).toBe(409);
    expect((await put(randomUUID())).statusCode).toBe(400);
    expect((await put("not-a-uuid")).statusCode).toBe(400);
    const foreign = (await api("POST", "/transport/fare-bands", { name: `Foreign ${s.tag}`, two_way_minor: ksh(100) }, adminB, ids.tenantB)).json().fare_band.id as string;
    expect((await put(foreign)).statusCode).toBe(400);
    // an unchanged inactive band is not refused (the stop already has it): the editor sends every stop back
    await owner(`UPDATE route_stops SET fare_band_id = $2 WHERE id = $1`, [r.stops[0], off.id]);
    expect((await tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ id: r.stops[0], name: "Stop 1 renamed", fare_band_id: off.id }, { id: r.stops[1], name: "Stop 2", fare_band_id: b.id }] })).statusCode).toBe(200);
    // the single-stop create takes a band too
    const added = await tok("POST", `/transport-routes/${r.id}/stops`, { name: "Stop 3", sequence: 50, fare_band_id: a.id }, 201);
    expect(added.stop.fare_band_id).toBe(a.id);
    expect((await tapi("POST", `/transport-routes/${r.id}/stops`, { name: "Stop 4", sequence: 51, fare_band_id: off.id })).statusCode).toBe(409);
    // audit: every change of band, none for a stop whose band was not touched
    const changes = (await audit("transport.stop.fare_band_changed", `AND detail->>'routeId' = '${r.id}'`)).flatMap((e) => e.detail.changes as Json[]);
    expect(changes).toEqual(expect.arrayContaining([{ stopId: r.stops[1], from: null, to: b.id }, { stopId: r.stops[0], from: a.id, to: null }]));
    expect(await audit("transport.stop.added", `AND detail->>'stopId' = '${added.stop.id}'`)).toMatchObject([{ detail: { fareBandId: a.id } }]);

    // riders: two way by default, a trip type on the same call, kept when the call leaves it out
    const l1 = await learner(s, "r1");
    const first = await ride(l1, r.id, r.stops[1]);
    expect(first.assignment).toMatchObject({ learner_id: l1, stop_id: r.stops[1], trip: "two_way" });
    expect((await ride(l1, r.id, r.stops[1], "one_way")).assignment.trip).toBe("one_way");
    expect((await ride(l1, r.id, r.stops[0])).assignment).toMatchObject({ trip: "one_way", stop_id: r.stops[0] });
    expect((await tapi("PUT", "/learner-transport", { learner_id: l1, route_id: r.id, trip: "both" })).statusCode).toBe(400);
    expect((await tok("GET", `/transport-routes/${r.id}/riders`)).riders[0]).toMatchObject({ learner_id: l1, trip: "one_way" });
    expect((await tok("GET", `/transport-routes/${r.id}/riders-detail`)).riders[0]).toMatchObject({ learner_id: l1, trip: "one_way" });
    expect((await audit("transport.learner.assigned", `AND detail->>'learnerId' = '${l1}'`)).map((e) => e.detail.trip)).toEqual(["two_way", "one_way", "one_way"]);
  });

  it("prices every rider by their stop's band and trip: two way, one way, and per month x N, each line named for the band and the trip", async () => {
    const s = await school(3);
    const a = await band(s, "Zone A", 3_500, 2_000);
    const b = await band(s, "Zone B", 5_000, 3_000);
    const r = await route(s, [{ name: "A stop", band: a.id }, { name: "B stop", band: b.id }]);
    const twoA = await learner(s, "twoA");
    const oneA = await learner(s, "oneA");
    const twoB = await learner(s, "twoB");
    const oneB = await learner(s, "oneB");
    const walker = await learner(s, "walker");
    await ride(twoA, r.id, r.stops[0]);
    await ride(oneA, r.id, r.stops[0], "one_way");
    await ride(twoB, r.id, r.stops[1], "two_way");
    await ride(oneB, r.id, r.stops[1], "one_way");
    // Term 1: a per-term fee. Term 2: per month x 3. Term 3: per month, one month.
    const perTerm = await transportFee(s, "Transport", [0, null, null]);
    await transportFee(s, "Transport x3", [null, 0, null], { unit_period: "month", unit_count: 3 });
    await transportFee(s, "Transport month", [null, null, 0], { unit_period: "month" });
    // the fee reads back with its source and unit, and an item that carries 0
    const fees = (await ok("GET", `/fees?academic_year_id=${s.year}`)).fees as Json[];
    expect(fees.find((f) => f.id === perTerm)).toMatchObject({ source: "transport", unit_period: "term", unit_count: 1, optional: false, items: [{ term_id: s.t[0], amount_minor: 0 }] });
    expect(fees.find((f) => f.name === "Transport x3")).toMatchObject({ source: "transport", unit_period: "month", unit_count: 3 });

    const p1 = await preview(s.t[0]);
    expect(p1).toMatchObject({ would_create: 4, nothing_to_bill: 1, already_billed: 0, problems: [], total_minor: ksh(3_500 + 2_000 + 5_000 + 3_000) });
    // the preview groups by the FEE (its name), not by the line names
    expect(p1.by_fee).toMatchObject([{ fee_id: perTerm, name: "Transport", learners: 4, total_minor: ksh(13_500) }]);
    expect(await bill(s.t[0])).toMatchObject({ created: 4, nothing_to_bill: 1, total_minor: ksh(13_500) });
    expect(await totals(s.t[0])).toEqual({ twoA: ksh(3_500), oneA: ksh(2_000), twoB: ksh(5_000), oneB: ksh(3_000) });
    expect(await lineNames(s.t[0], "twoA")).toEqual([`Transport, ${a.name} (two way)`]);
    expect(await lineNames(s.t[0], "oneA")).toEqual([`Transport, ${a.name} (one way)`]);
    expect(await lineNames(s.t[0], "oneB")).toEqual([`Transport, ${b.name} (one way)`]);
    expect(await lineNames(s.t[0], "walker")).toEqual([]);
    void walker;

    expect(await bill(s.t[1])).toMatchObject({ created: 4, total_minor: 3 * ksh(13_500) });
    expect(await totals(s.t[1])).toEqual({ twoA: ksh(10_500), oneA: ksh(6_000), twoB: ksh(15_000), oneB: ksh(9_000) });
    expect(await lineNames(s.t[1], "twoA")).toEqual([`Transport, ${a.name} (two way) x 3 months`]);
    expect(await lineNames(s.t[1], "oneB")).toEqual([`Transport, ${b.name} (one way) x 3 months`]);

    expect(await bill(s.t[2])).toMatchObject({ created: 4, total_minor: ksh(13_500) });
    expect(await lineNames(s.t[2], "twoA")).toEqual([`Transport, ${a.name} (two way)`]); // one month: no " x N months"

    // a later price change reaches the terms billed afterwards, never an invoice already written
    await ok("PATCH", `/transport/fare-bands/${a.id}`, { two_way_minor: ksh(4_000) });
    expect((await totals(s.t[0])).twoA).toBe(ksh(3_500));
  });

  it("a rider who cannot be priced is listed by the preview and stops the run with a 422 that writes nothing; once fixed it bills", async () => {
    const s = await school(1);
    const full = await band(s, "Full", 3_500, 2_000);
    const noOne = await band(s, "Two-way only", 4_000);
    const old = await band(s, "Old", 1_000, 500);
    const r = await route(s, [{ name: "Full stop", band: full.id }, { name: "Two-way stop", band: noOne.id }, { name: "Bandless stop" }, { name: "Old stop", band: old.id }]);
    const [stopFull, stopNoOne, stopBandless, stopOld] = r.stops as [string, string, string, string];
    await fee(s, "School fees", [10_000]);
    await transportFee(s, "Transport", [0]);
    const good = await learner(s, "good");
    const noStop = await learner(s, "nostop");
    const bandless1 = await learner(s, "bandless1");
    const bandless2 = await learner(s, "bandless2");
    const oneWay = await learner(s, "oneway");
    const twoWayOnNoOne = await learner(s, "twoway");
    const onOld = await learner(s, "onold");
    const walker = await learner(s, "walker");
    await ride(good, r.id, stopFull);
    await ride(noStop, r.id, null);
    await ride(bandless1, r.id, stopBandless);
    await ride(bandless2, r.id, stopBandless);
    await ride(oneWay, r.id, stopNoOne, "one_way");
    await ride(twoWayOnNoOne, r.id, stopNoOne);
    await ride(onOld, r.id, stopOld);
    await owner(`UPDATE transport_fare_bands SET active = false WHERE id = $1`, [old.id]); // the API refuses this while a stop uses it; a hand edit is caught by billing
    void walker;

    const p = await preview(s.t[0]);
    const byCode = (code: string) => p.problems.find((x: Json) => x.code === code) as Json;
    expect(p.problems.map((x: Json) => x.code)).toEqual(["transport_band_inactive", "transport_no_one_way_price", "transport_rider_no_stop", "transport_stop_no_band"]);
    expect(byCode("transport_rider_no_stop")).toMatchObject({ count: 1 });
    expect(byCode("transport_rider_no_stop").message).toContain(`route "Route ${s.tag}"`);
    expect(byCode("transport_rider_no_stop").message).toContain("Learner nostop");
    expect(byCode("transport_stop_no_band")).toMatchObject({ count: 2 });
    expect(byCode("transport_stop_no_band").message).toContain(`Stop "Bandless stop"`);
    expect(byCode("transport_stop_no_band").message).toMatch(/Learner bandless1, Learner bandless2/);
    expect(byCode("transport_no_one_way_price")).toMatchObject({ count: 1 });
    expect(byCode("transport_no_one_way_price").message).toContain(`"${noOne.name}"`);
    expect(byCode("transport_band_inactive")).toMatchObject({ count: 1 });
    expect(byCode("transport_band_inactive").message).toContain(`"${old.name}"`);
    // the learners who ARE priced are not in the list; nothing is billed by a preview
    expect(JSON.stringify(p.problems)).not.toContain("Learner good");
    expect(JSON.stringify(p.problems)).not.toContain("Learner twoway");
    expect(await invoiceCount(s.t[0])).toBe(0);

    // the run refuses with 422 and the same list, and writes nothing (no invoice, no audit event of a run)
    const err = await refusal(s.t[0]);
    expect(err).toMatchObject({ code: "validation_error" });
    expect(err.message).toContain("The term cannot be billed yet");
    expect(err.details).toHaveLength(4);
    expect(err.details.map((d: Json) => d.code).sort()).toEqual(p.problems.map((x: Json) => x.code));
    expect(err.details.map((d: Json) => d.message).sort()).toEqual(p.problems.map((x: Json) => x.message).sort());
    expect(await invoiceCount(s.t[0])).toBe(0);
    expect(await audit("finance.term.billed", `AND detail->>'termId' = '${s.t[0]}'`)).toHaveLength(0);
    // the module throws the same refusal when called directly
    await expect(bill(s.t[0])).rejects.toMatchObject({ statusCode: 422 });
    expect(await invoiceCount(s.t[0])).toBe(0);

    // fix every one of them
    await tok("PUT", `/transport-routes/${r.id}/stops`, {
      stops: [{ id: stopFull, name: "Full stop" }, { id: stopNoOne, name: "Two-way stop" }, { id: stopBandless, name: "Bandless stop", fare_band_id: full.id }, { id: stopOld, name: "Old stop", fare_band_id: full.id }],
    });
    await ok("PATCH", `/transport/fare-bands/${noOne.id}`, { one_way_minor: ksh(2_500) });
    await ride(noStop, r.id, stopFull);
    expect((await preview(s.t[0])).problems).toEqual([]);
    expect(await bill(s.t[0])).toMatchObject({ created: 8, nothing_to_bill: 0 });
    expect(await totals(s.t[0])).toEqual({
      good: ksh(13_500), nostop: ksh(13_500), bandless1: ksh(13_500), bandless2: ksh(13_500), oneway: ksh(12_500), twoway: ksh(14_000), onold: ksh(13_500), walker: ksh(10_000),
    });
    expect(await lineNames(s.t[0], "oneway")).toEqual(["School fees", `Transport, ${noOne.name} (one way)`]);
    expect(await lineNames(s.t[0], "walker")).toEqual(["School fees"]); // a learner who does not ride is not billed transport, and is not a problem
  });

  it("only riders the run would bill can be a problem: another audience, a learner who left, and a learner already billed are not", async () => {
    const s = await school(1);
    const full = await band(s, "Full", 3_500, 2_000);
    const r = await route(s, [{ name: "Stop", band: full.id }]);
    await transportFee(s, "Boarders' transport", [0], { applies_to: "boarders" });
    const day = await learner(s, "day"); // a day learner with a rider row and no stop: the fee is for boarders
    const gone = await learner(s, "gone", { boarding: true, active: false });
    const billed = await learner(s, "billed", { boarding: true });
    const boarder = await learner(s, "boarder", { boarding: true });
    await ride(day, r.id, null);
    await ride(billed, r.id, null);
    await owner(`INSERT INTO learner_transport (tenant_id, learner_id, route_id) VALUES ($1, $2, $3)`, [A(), gone, r.id]); // a learner who left, still with a rider row and no stop
    await ride(boarder, r.id, r.stops[0]);
    // `billed` already has an invoice for the term
    const inv = (await owner<{ id: string }>(`INSERT INTO finance_invoices (tenant_id, learner_id, term_id, due_on) VALUES ($1, $2, $3, '2035-12-31') RETURNING id`, [A(), billed, s.t[0]]))[0]!.id;
    const item = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE term_id = $1`, [s.t[0]]))[0]!.id;
    await owner(`INSERT INTO finance_invoice_lines (tenant_id, invoice_id, fee_item_id, name, amount_minor) VALUES ($1, $2, $3, 'Transport', 100)`, [A(), inv, item]);
    expect((await preview(s.t[0])).problems).toEqual([]);
    expect(await bill(s.t[0])).toMatchObject({ created: 1, already_billed: 1 });
    expect(await totals(s.t[0])).toMatchObject({ boarder: ksh(3_500) });
    // a boarder who rides with no stop IS a problem: the same fee, the same rule
    const late = await learner(s, "late", { boarding: true });
    await ride(late, r.id, null);
    expect((await preview(s.t[0])).problems.map((x: Json) => x.code)).toEqual(["transport_rider_no_stop"]);
  });

  it("the Lite View sheet with a 3,500 two-way band: 16,500 and 20,000 for a continuing learner, 18,000 and 22,500 for a new comer, 18,500 in Term 2", async () => {
    const s = await school(2);
    const zone = await band(s, "Zone 3,500", 3_500, 2_000);
    const r = await route(s, [{ name: "Stop", band: zone.id }]);
    const compulsory = (await ok("POST", "/fee-categories", { name: `Compulsory ${s.tag}`, sort_order: 10 }, 201)).fee_category.id as string;
    const optional = (await ok("POST", "/fee-categories", { name: `Optional ${s.tag}`, sort_order: 20 }, 201)).fee_category.id as string;
    const transportHeading = (await ok("POST", "/fee-categories", { name: `Transport ${s.tag}`, sort_order: 30 }, 201)).fee_category.id as string;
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
    await transportFee(s, "Transport", [0, 0], { category_id: transportHeading });

    await learner(s, "continuing");
    const continuingBus = await learner(s, "continuing-bus");
    await learner(s, "newcomer", { newAdmission: true });
    const newcomerBus = await learner(s, "newcomer-bus", { newAdmission: true });
    await ride(continuingBus, r.id, r.stops[0]);
    await ride(newcomerBus, r.id, r.stops[0]);
    await ok("PUT", `/fees/${remedial}/choices`, { add: [newcomerBus] });

    const p1 = await preview(s.t[0]);
    expect(p1).toMatchObject({ would_create: 4, new_comers_charged: 2, problems: [] });
    expect(p1.by_category.find((c: Json) => c.category_id === transportHeading)).toMatchObject({ learners: 2, total_minor: ksh(7_000) });
    const run = (await ok("POST", "/billing-runs", { term_id: s.t[0], due_on: "2035-12-31" }, 201)).billing_run;
    expect(run).toMatchObject({ created: 4, total_minor: p1.total_minor, new_admissions_cleared: 2 });
    expect(await totals(s.t[0])).toEqual({
      continuing: ksh(16_500),
      "continuing-bus": ksh(20_000),
      newcomer: ksh(18_000),
      "newcomer-bus": ksh(22_500), // 18,000 + transport 3,500 + optional Remedial 1,000 (Karate 1,500 comes with slice 3: 24,000)
    });
    // the invoice line sits under the school's Transport heading
    const heading = await owner<Json>(`SELECT ln.category_name FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id WHERE i.term_id = $1 AND ln.name LIKE 'Transport,%' LIMIT 1`, [s.t[0]]);
    expect(heading[0]!.category_name).toBe(`Transport ${s.tag}`);

    // Term 2: the yearly fees and the new comers' one-off fees are done; transport is billed again, the choice stays
    expect(await bill(s.t[1])).toMatchObject({ created: 4 });
    expect(await totals(s.t[1])).toEqual({
      continuing: ksh(15_000),
      "continuing-bus": ksh(18_500),
      newcomer: ksh(15_000),
      "newcomer-bus": ksh(19_500),
    });
  });

  it("a yearly transport fee and a per-term one together: the yearly one is billed once in the year, concurrent runs never double-bill, a rerun adds nothing", async () => {
    const s = await school(2);
    const zone = await band(s, "Zone", 3_500, 2_000);
    const r = await route(s, [{ name: "Stop", band: zone.id }]);
    await fee(s, "School fees", [1_000, 1_000]);
    await fee(s, "Maintenance", [500, 500], { frequency: "year" });
    const termFee = await transportFee(s, "Transport", [0, 0]);
    const yearFee = await transportFee(s, "Annual bus levy", [0, 0], { frequency: "year", unit_period: "month", unit_count: 10 });
    const riders = [await learner(s, "r1"), await learner(s, "r2"), await learner(s, "r3")];
    for (const l of riders) await ride(l, r.id, r.stops[0]);
    await ride(riders[2]!, r.id, r.stops[0], "one_way");
    await learner(s, "walker");
    expect((await preview(s.t[0])).total_minor).toBe(ksh(4 * 1_000 + 4 * 500 + 2 * (3_500 + 35_000) + (2_000 + 20_000)));
    // T1 and T2 at the same moment, twice each: the school-and-year advisory lock queues them
    const runs = await Promise.all([bill(s.t[0], 1), bill(s.t[1], 2), bill(s.t[0], 3), bill(s.t[1], 1)]);
    expect(runs.reduce((n, x) => n + x.created, 0)).toBe(8); // 4 learners x 2 terms, each billed once
    const lineCount = async (feeId: string, learnerId: string) =>
      (await owner<{ n: number }>(
        `SELECT count(*)::int AS n FROM finance_invoice_lines ln JOIN finance_invoices i ON i.id = ln.invoice_id JOIN finance_fee_items fi ON fi.id = ln.fee_item_id
          WHERE i.voided_at IS NULL AND i.learner_id = $1 AND fi.fee_id = $2`, [learnerId, feeId]))[0]!.n;
    for (const l of riders) {
      expect(await lineCount(yearFee, l), "the yearly transport fee is billed once in the year").toBe(1);
      expect(await lineCount(termFee, l), "the per-term transport fee is billed in each term").toBe(2);
    }
    // the yearly one went on whichever term ran first, and carries its unit in the name
    const annual = await owner<Json>(`SELECT ln.name, ln.amount_minor::int AS amount FROM finance_invoice_lines ln JOIN finance_fee_items fi ON fi.id = ln.fee_item_id WHERE fi.fee_id = $1 AND ln.invoice_id IN (SELECT id FROM finance_invoices WHERE learner_id = $2) ORDER BY ln.amount_minor`, [yearFee, riders[2]]);
    expect(annual).toEqual([{ name: `Transport, ${zone.name} (one way) x 10 months`, amount: ksh(20_000) }]);
    // a rerun adds nothing and writes no second line
    expect(await bill(s.t[0])).toMatchObject({ created: 0, already_billed: 4 });
    expect(await bill(s.t[1])).toMatchObject({ created: 0, already_billed: 4 });
    for (const l of riders) expect(await lineCount(termFee, l)).toBe(2);
    expect((await owner<{ n: number }>(`SELECT count(*)::int AS n FROM finance_invoices WHERE tenant_id = $1 AND term_id = ANY($2::uuid[])`, [A(), s.t]))[0]!.n).toBe(8);
  });

  it("a transport fee is made and changed through /fees with its own rules; a fixed fee keeps its own", async () => {
    const s = await school(2);
    const body = (o: Json) => ({ name: "Transport", applies_to: "all", amounts: [{ term_id: s.t[0], amount_minor: 0 }], source: "transport", ...o });
    // refused: a price on the item, an optional transport fee, a per-term fee of more than one, 13 months, 0 months, an activity fee (slice 3)
    for (const [why, payload] of [
      ["a price on a transport item", body({ amounts: [{ term_id: s.t[0], amount_minor: 100 }] })],
      ["optional", body({ optional: true })],
      ["term x 3", body({ unit_count: 3 })],
      ["13 months", body({ unit_period: "month", unit_count: 13 })],
      ["0 months", body({ unit_period: "month", unit_count: 0 })],
      ["activity", body({ source: "activity" })],
      ["a unit on a fixed fee", body({ source: "fixed", amounts: [{ term_id: s.t[0], amount_minor: 100 }], unit_period: "month" })],
      ["a count on a fixed fee", body({ source: "fixed", amounts: [{ term_id: s.t[0], amount_minor: 100 }], unit_count: 2 })],
      ["a fixed fee of 0", body({ source: "fixed" })],
      ["a negative amount", body({ amounts: [{ term_id: s.t[0], amount_minor: -100 }] })],
    ] as const) {
      expect((await api("POST", "/fees", payload)).statusCode, why).toBe(400);
    }
    expect(await owner(`SELECT 1 FROM finance_fees WHERE tenant_id = $1 AND name = 'Transport' AND created_at > now() - interval '1 minute' AND source = 'transport' AND optional`, [A()])).toHaveLength(0);

    const key = randomUUID();
    const first = await api("POST", "/fees", body({ unit_period: "month", unit_count: 3 }), admin, A(), { "idempotency-key": key });
    expect(first.statusCode, first.body).toBe(201);
    const replay = await api("POST", "/fees", body({ unit_period: "month", unit_count: 3 }), admin, A(), { "idempotency-key": key });
    expect(replay.statusCode).toBe(201);
    expect(replay.headers["idempotent-replayed"]).toBe("true");
    expect(replay.json().fee.id).toBe(first.json().fee.id);
    expect((await api("POST", "/fees", body({ unit_period: "month", unit_count: 4 }), admin, A(), { "idempotency-key": key })).statusCode).toBe(422);
    const id = first.json().fee.id as string;
    expect(first.json().fee).toMatchObject({ source: "transport", unit_period: "month", unit_count: 3, items: [{ term_id: s.t[0], amount_minor: 0 }] });
    expect(await audit("finance.fee.created", `AND detail->>'feeId' = '${id}'`)).toMatchObject([{ detail: { source: "transport", unitPeriod: "month", unitCount: 3 } }]);

    // change: the unit, a term's amount (still 0), never a price
    expect((await ok("PATCH", `/fees/${id}`, { unit_count: 6 })).fee).toMatchObject({ unit_period: "month", unit_count: 6 });
    expect((await ok("PATCH", `/fees/${id}`, { unit_period: "term", unit_count: 1 })).fee).toMatchObject({ unit_period: "term", unit_count: 1 });
    expect((await api("PATCH", `/fees/${id}`, { unit_count: 2 })).statusCode).toBe(400); // a per-term fee is one unit
    expect((await ok("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[1], amount_minor: 0 }] })).fee.items).toHaveLength(2);
    expect((await api("PATCH", `/fees/${id}`, { amounts: [{ term_id: s.t[1], amount_minor: 100 }] })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { optional: true })).statusCode).toBe(400);
    expect((await api("PATCH", `/fees/${id}`, { source: "fixed" })).statusCode).toBe(400); // the source never changes
    const itemId = (await owner<{ id: string }>(`SELECT id FROM finance_fee_items WHERE fee_id = $1 AND term_id = $2`, [id, s.t[0]]))[0]!.id;
    expect((await api("PATCH", `/fee-items/${itemId}`, { amount_minor: 500_000 })).statusCode).toBe(400); // the legacy item endpoint cannot price a transport fee either
    expect((await api("PATCH", `/fee-items/${itemId}`, { name: "Bus" })).statusCode).toBe(200); // a rename still goes through the fee
    const updates = await audit("finance.fee.updated", `AND detail->>'feeId' = '${id}'`);
    expect(updates.some((e) => e.detail.to?.unitCount === 6 && e.detail.from?.unitCount === 3)).toBe(true);
    // a fixed fee refuses a unit change
    const fixed = await fee(s, "School fees", [10_000]);
    expect((await api("PATCH", `/fees/${fixed}`, { unit_period: "month", unit_count: 2 })).statusCode).toBe(400);
    expect((await ok("GET", `/fees?academic_year_id=${s.year}`)).fees.find((f: Json) => f.id === fixed)).toMatchObject({ source: "fixed", unit_period: "term", unit_count: 1 });
    // and the database holds the same line even for a hand-written row
    await expect(owner(`UPDATE finance_fees SET unit_count = 3 WHERE id = $1`, [fixed])).rejects.toMatchObject({ code: "23514" });
  });

  it("a second school cannot read, change, price from or assign any of this school's fare bands", async () => {
    const s = await school(1);
    const a = await band(s, "Iso band", 3_500, 2_000);
    const r = await route(s, [{ name: "Iso stop", band: a.id }]);
    const l = await learner(s, "iso");
    await ride(l, r.id, r.stops[0]);
    const bList = await api("GET", "/transport/fare-bands", undefined, adminB, ids.tenantB);
    expect(bList.statusCode).toBe(200);
    expect(bList.json().fare_bands.some((b: Json) => b.id === a.id)).toBe(false);
    // through the API as school B's administrator: A's band is 404 on B and A's tenant is 403
    for (const [method, path, payload] of [
      ["PATCH", `/transport/fare-bands/${a.id}`, { name: "Hijack" }],
      ["PATCH", `/transport/fare-bands/${a.id}`, { two_way_minor: 100 }],
    ] as const) {
      expect((await api(method, path, payload, adminB, ids.tenantB)).statusCode, `${method} ${path}`).toBe(404);
      expect((await api(method, path, payload, adminB, ids.tenantA)).statusCode, `${method} ${path} on school A`).toBe(403);
    }
    expect((await api("GET", "/transport/fare-bands", undefined, adminB, ids.tenantA)).statusCode).toBe(403);
    // school B cannot put one of its own stops in A's band
    const bRoute = (await tapi("POST", "/transport-routes", { name: `B route ${s.tag}` }, adminB, ids.tenantB)).json().route.id as string;
    const putB = (band: string) => tapi("PUT", `/transport-routes/${bRoute}/stops`, { stops: [{ name: "B stop", fare_band_id: band }] }, adminB, ids.tenantB);
    expect((await putB(a.id)).statusCode).toBe(400);
    expect((await tapi("POST", `/transport-routes/${bRoute}/stops`, { name: "B stop 2", sequence: 9, fare_band_id: a.id }, adminB, ids.tenantB)).statusCode).toBe(400);
    expect((await tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ name: "x" }] }, adminB, ids.tenantB)).statusCode).toBe(404);
    // row level security and the composite keys: B's session sees none of A's bands, cannot write one for A, and A's stop cannot join B's band
    expect(await asApp(ids.tenantB, async (tx) => (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM transport_fare_bands WHERE tenant_id = $1`, [A()])).rows[0]!.n)).toBe(0);
    await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO transport_fare_bands (tenant_id, name, two_way_minor) VALUES ($1, 'sneaky', 100)`, [A()]))).rejects.toMatchObject({ code: "42501" });
    expect(await asApp(ids.tenantB, async (tx) => (await tx.query(`UPDATE transport_fare_bands SET two_way_minor = 100 WHERE id = $1`, [a.id])).rowCount)).toBe(0);
    const bBand = (await api("POST", "/transport/fare-bands", { name: `B band ${s.tag}`, two_way_minor: ksh(100) }, adminB, ids.tenantB)).json().fare_band.id as string;
    await expect(owner(`UPDATE route_stops SET fare_band_id = $2 WHERE id = $1`, [r.stops[0], bBand])).rejects.toMatchObject({ code: "23503" });
    // the application role cannot delete a band, and a band a stop uses cannot be removed by anyone
    await expect(asApp(A(), (tx) => tx.query(`DELETE FROM transport_fare_bands WHERE id = $1`, [a.id]))).rejects.toMatchObject({ code: "42501" });
    await expect(owner(`DELETE FROM transport_fare_bands WHERE id = $1`, [a.id])).rejects.toMatchObject({ code: "23503" });
    // school B's term never sees A's riders: billing B's school from A's data is impossible (its own rows only)
    expect(await owner(`SELECT 1 FROM transport_fare_bands WHERE id = $1 AND two_way_minor = $2`, [a.id, ksh(3_500)])).toHaveLength(1);
  });

  it("fare bands are money: a teacher and a driver are refused every read and write; the stop editor stays with the transport permission", async () => {
    const s = await school(1);
    const a = await band(s, "Perm band", 3_500);
    const r = await route(s, [{ name: "Perm stop" }]);
    for (const token of [teacher, driver]) {
      for (const [method, path, payload] of [
        ["GET", "/transport/fare-bands", undefined],
        ["POST", "/transport/fare-bands", { name: "Refused", two_way_minor: ksh(100) }],
        ["PATCH", `/transport/fare-bands/${a.id}`, { two_way_minor: ksh(1) }],
      ] as const) {
        const res = await api(method, path, payload, token);
        expect(res.statusCode, `${method} ${path} ${res.body}`).toBe(403);
      }
    }
    // a driver and a teacher cannot change a stop or a rider either (the transport write permission)
    for (const token of [teacher, driver]) {
      expect((await tapi("PUT", `/transport-routes/${r.id}/stops`, { stops: [{ id: r.stops[0], name: "Perm stop", fare_band_id: a.id }] }, token)).statusCode).toBe(403);
      expect((await tapi("PUT", "/learner-transport", { learner_id: randomUUID(), route_id: r.id, trip: "one_way" }, token)).statusCode).toBe(403);
    }
    expect((await api("GET", "/transport/fare-bands", undefined, "not-a-token")).statusCode).toBe(401);
    expect(await owner(`SELECT 1 FROM route_stops WHERE id = $1 AND fare_band_id IS NOT NULL`, [r.stops[0]])).toHaveLength(0);
    expect(await owner(`SELECT 1 FROM transport_fare_bands WHERE name = 'Refused' AND tenant_id = $1`, [A()])).toHaveLength(0);
    // the preview that lists unpriced riders is finance too (a teacher is refused, as before)
    expect((await api("GET", `/terms/${s.t[0]}/billing-preview`, undefined, teacher)).statusCode).toBe(403);
  });
  it("a band names a different price for a term: billing, its preview and the report use that term's price, every other term the usual one, and a price left empty is the usual price", async () => {
    const s = await school(3);
    const created = (await ok("POST", "/transport/fare-bands", {
      name: `Zone T ${s.tag}`, two_way_minor: ksh(3_500), one_way_minor: ksh(2_000), term_prices: [{ term_id: s.t[1], two_way_minor: ksh(3_800) }],
    }, 201)).fare_band as Json;
    // read back: only the terms that differ, oldest term first, a price left out is null (the usual price), the term and its year are named
    expect(created.term_prices).toEqual([{ term_id: s.t[1], term_label: expect.stringContaining("T2"), academic_year_id: s.year, academic_year_label: expect.stringContaining("TR"), two_way_minor: ksh(3_800), one_way_minor: null }]);
    // the usual price is still the band's own
    expect(created).toMatchObject({ two_way_minor: ksh(3_500), one_way_minor: ksh(2_000) });
    // a change adds Term 3 with both prices; Term 2 is not named, so it stays
    const patched = (await ok("PATCH", `/transport/fare-bands/${created.id}`, { term_prices: [{ term_id: s.t[2], two_way_minor: ksh(3_200), one_way_minor: ksh(1_800) }] })).fare_band as Json;
    expect(patched.term_prices.map((p: Json) => [p.term_id, p.two_way_minor, p.one_way_minor])).toEqual([[s.t[1], ksh(3_800), null], [s.t[2], ksh(3_200), ksh(1_800)]]);
    const listed = (await ok("GET", "/transport/fare-bands")).fare_bands.find((b: Json) => b.id === created.id) as Json;
    expect(listed.term_prices).toEqual(patched.term_prices);

    const r = await route(s, [{ name: "Zone T stop", band: created.id }]);
    const two = await learner(s, "two");
    const one = await learner(s, "one");
    await ride(two, r.id, r.stops[0]);
    await ride(one, r.id, r.stops[0], "one_way");
    await transportFee(s, "Transport", [0, 0, 0]);

    // Term 1 has no price of its own: the usual 3,500 and 2,000
    expect(await preview(s.t[0])).toMatchObject({ would_create: 2, problems: [], total_minor: ksh(5_500) });
    await bill(s.t[0]);
    expect(await totals(s.t[0])).toEqual({ two: ksh(3_500), one: ksh(2_000) });
    // Term 2: the two-way price is 3,800, the one-way price is left empty so it is the usual 2,000. The preview says what billing then writes.
    expect(await preview(s.t[1])).toMatchObject({ would_create: 2, problems: [], total_minor: ksh(5_800) });
    await bill(s.t[1]);
    expect(await totals(s.t[1])).toEqual({ two: ksh(3_800), one: ksh(2_000) });
    expect(await lineNames(s.t[1], "two")).toEqual([`Transport, ${created.name} (two way)`]);
    // Term 3: both prices differ
    await bill(s.t[2]);
    expect(await totals(s.t[2])).toEqual({ two: ksh(3_200), one: ksh(1_800) });
    // the transport report prices the term the same way (what each term billed, and no rider left without a price)
    for (const [i, billed] of [ksh(5_500), ksh(5_800), ksh(5_000)].entries()) {
      const rep = (await ok("GET", `/reports/transport?term_id=${s.t[i]}`)).transport_report as Json;
      expect(rep.totals).toMatchObject({ riders: 2, billed_learners: 2, billed_minor: billed });
      expect(rep.unpriced_count).toBe(0);
    }
    // a later change to a term's price reaches the terms billed afterwards, never an invoice already written
    await ok("PATCH", `/transport/fare-bands/${created.id}`, { term_prices: [{ term_id: s.t[1], two_way_minor: ksh(9_000) }] });
    expect(await totals(s.t[1])).toEqual({ two: ksh(3_800), one: ksh(2_000) });
    // an entry with both prices empty goes back to the usual prices (the row is emptied, not deleted) and the band lists only the other term
    const cleared = (await ok("PATCH", `/transport/fare-bands/${created.id}`, { term_prices: [{ term_id: s.t[1], two_way_minor: null, one_way_minor: null }] })).fare_band as Json;
    expect(cleared.term_prices.map((p: Json) => p.term_id)).toEqual([s.t[2]]);
    expect((await owner(`SELECT 1 FROM transport_fare_band_terms WHERE band_id = $1 AND term_id = $2 AND two_way_minor IS NULL AND one_way_minor IS NULL`, [created.id, s.t[1]]))).toHaveLength(1);
    // an empty entry for a term that never had a price writes no row at all
    await ok("PATCH", `/transport/fare-bands/${created.id}`, { term_prices: [{ term_id: s.t[0] }] });
    expect(await owner(`SELECT 1 FROM transport_fare_band_terms WHERE band_id = $1 AND term_id = $2`, [created.id, s.t[0]])).toHaveLength(0);

    // audit: created with its term price, updated with before and after per term; a change that changes nothing writes nothing
    expect((await audit("finance.transport_fare_band.created", `AND detail->>'bandId' = '${created.id}'`))[0]!.detail).toMatchObject({
      termPrices: [{ termId: s.t[1], from: { twoWayMinor: null, oneWayMinor: null }, to: { twoWayMinor: ksh(3_800), oneWayMinor: null } }],
    });
    const updates = await audit("finance.transport_fare_band.updated", `AND detail->>'bandId' = '${created.id}'`);
    expect(updates).toHaveLength(3);
    expect(updates[1]!.detail).toMatchObject({ termPrices: [{ termId: s.t[1], from: { twoWayMinor: ksh(3_800) }, to: { twoWayMinor: ksh(9_000) } }] });
    await ok("PATCH", `/transport/fare-bands/${created.id}`, { term_prices: [{ term_id: s.t[2], two_way_minor: ksh(3_200), one_way_minor: ksh(1_800) }] });
    expect(await audit("finance.transport_fare_band.updated", `AND detail->>'bandId' = '${created.id}'`)).toHaveLength(3);
  });

  it("a term price can give a one-way price a band does not have, and the preview lists a one-way rider only in the terms that cannot price them", async () => {
    const s = await school(2);
    const a = await band(s, "Zone Q", 3_500); // no usual one-way price
    await ok("PATCH", `/transport/fare-bands/${a.id}`, { term_prices: [{ term_id: s.t[1], one_way_minor: ksh(2_100) }] });
    const r = await route(s, [{ name: "Q stop", band: a.id }]);
    const one = await learner(s, "one");
    await ride(one, r.id, r.stops[0], "one_way");
    await transportFee(s, "Transport", [0, 0]);
    // Term 1 has no one-way price: the preview names the rider, billing is refused and writes nothing
    const p1 = await preview(s.t[0]);
    expect(p1.problems).toMatchObject([{ code: "transport_no_one_way_price", count: 1 }]);
    expect((await refusal(s.t[0])).message).toContain("no one-way price");
    expect(await invoiceCount(s.t[0])).toBe(0);
    // Term 2 has one: 2,100
    expect(await preview(s.t[1])).toMatchObject({ would_create: 1, problems: [], total_minor: ksh(2_100) });
    await bill(s.t[1]);
    expect(await totals(s.t[1])).toEqual({ one: ksh(2_100) });
    // the transport report lists the same rider for the term that cannot price them, and nobody for the term that can
    expect(((await ok("GET", `/reports/transport?term_id=${s.t[0]}`)).transport_report as Json).unpriced_riders.map((x: Json) => x.code)).toEqual(["transport_no_one_way_price"]);
    expect(((await ok("GET", `/reports/transport?term_id=${s.t[1]}`)).transport_report as Json).unpriced_count).toBe(0);
  });

  it("term prices are checked: one entry per term, a term of this school, whole shillings above 0, nothing unknown, and a refused request changes nothing", async () => {
    const s = await school(2);
    const a = await band(s, "Zone V", 3_500, 2_000);
    const bTerm = await foreignTerm(s.tag);
    const refused = async (term_prices: unknown, status: number, path = `/transport/fare-bands/${a.id}`) => {
      const res = await api("PATCH", path, { term_prices });
      expect(res.statusCode, `${JSON.stringify(term_prices)} ${res.body}`).toBe(status);
    };
    await refused([{ term_id: s.t[0], two_way_minor: ksh(4_000) }, { term_id: s.t[0], two_way_minor: ksh(4_100) }], 400); // the same term twice
    await refused([{ term_id: randomUUID(), two_way_minor: ksh(4_000) }], 400); // no such term
    await refused([{ term_id: bTerm, two_way_minor: ksh(4_000) }], 400); // another school's term
    await refused([{ term_id: s.t[0], two_way_minor: 150 }], 400); // not whole shillings
    await refused([{ term_id: s.t[0], two_way_minor: 0 }], 400); // not more than 0
    await refused([{ term_id: s.t[0], one_way_minor: -100 }], 400);
    await refused([{ term_id: s.t[0], two_way_minor: ksh(60_000_000) }], 400); // above the most a band may charge
    await refused([{ term_id: s.t[0], two_way_minor: ksh(4_000), price: 1 }], 400); // an unknown field
    await refused([{ two_way_minor: ksh(4_000) }], 400); // no term
    await refused([{ term_id: "not-a-uuid", two_way_minor: ksh(4_000) }], 400);
    await refused("everything", 400);
    await refused(Array.from({ length: 49 }, () => ({ term_id: randomUUID() })), 400);
    // a valid entry beside a bad one: the whole request is refused, nothing is written (the band's own change included)
    const mixed = await api("PATCH", `/transport/fare-bands/${a.id}`, { two_way_minor: ksh(4_400), term_prices: [{ term_id: s.t[0], two_way_minor: ksh(4_000) }, { term_id: bTerm, two_way_minor: ksh(4_000) }] });
    expect(mixed.statusCode, mixed.body).toBe(400);
    const after = (await ok("GET", "/transport/fare-bands")).fare_bands.find((b: Json) => b.id === a.id) as Json;
    expect(after).toMatchObject({ two_way_minor: ksh(3_500), term_prices: [] });
    // the same checks on create, and a refused create leaves no band behind
    const bad = await api("POST", "/transport/fare-bands", { name: `Zone W ${s.tag}`, two_way_minor: ksh(3_500), term_prices: [{ term_id: bTerm, two_way_minor: ksh(4_000) }] });
    expect(bad.statusCode, bad.body).toBe(400);
    expect(await owner(`SELECT 1 FROM transport_fare_bands WHERE tenant_id = $1 AND name = $2`, [A(), `Zone W ${s.tag}`])).toHaveLength(0);
    // nothing in a band that does not exist, or in the band of another school
    await refused([{ term_id: s.t[0], two_way_minor: ksh(4_000) }], 404, `/transport/fare-bands/${randomUUID()}`);
  });

  it("term prices belong to one school: another school cannot read or change them, row level security and the keys hold, and the application role cannot delete one", async () => {
    const s = await school(1);
    const a = await band(s, "Zone S", 3_500, 2_000);
    await ok("PATCH", `/transport/fare-bands/${a.id}`, { term_prices: [{ term_id: s.t[0], two_way_minor: ksh(3_900) }] });
    // through the API: school B's administrator gets 404 on A's band and 403 on A's school, and sees none of it in its own list
    const body = { term_prices: [{ term_id: s.t[0], two_way_minor: ksh(1) }] };
    expect((await api("PATCH", `/transport/fare-bands/${a.id}`, body, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await api("PATCH", `/transport/fare-bands/${a.id}`, body, adminB, ids.tenantA)).statusCode).toBe(403);
    expect(((await api("GET", "/transport/fare-bands", undefined, adminB, ids.tenantB)).json().fare_bands as Json[]).some((b) => b.id === a.id)).toBe(false);
    // school B cannot name school A's term on its own band (a term of another school is refused)
    const bBand = (await api("POST", "/transport/fare-bands", { name: `B band ${s.tag}`, two_way_minor: ksh(100) }, adminB, ids.tenantB)).json().fare_band.id as string;
    expect((await api("PATCH", `/transport/fare-bands/${bBand}`, body, adminB, ids.tenantB)).statusCode).toBe(400);
    // row level security: B's session reads none of A's rows, cannot write one for A, cannot change one
    expect(await asApp(ids.tenantB, async (tx) => (await tx.query<{ n: number }>(`SELECT count(*)::int AS n FROM transport_fare_band_terms WHERE tenant_id = $1`, [A()])).rows[0]!.n)).toBe(0);
    await expect(asApp(ids.tenantB, (tx) => tx.query(`INSERT INTO transport_fare_band_terms (tenant_id, band_id, term_id, two_way_minor) VALUES ($1, $2, $3, 100)`, [A(), a.id, s.t[0]]))).rejects.toMatchObject({ code: "42501" });
    expect(await asApp(ids.tenantB, async (tx) => (await tx.query(`UPDATE transport_fare_band_terms SET two_way_minor = 100 WHERE band_id = $1`, [a.id])).rowCount)).toBe(0);
    // the composite keys: A's band cannot take a price for B's term, and B's band cannot take A's term
    const bTermId = await foreignTerm(s.tag);
    await expect(owner(`INSERT INTO transport_fare_band_terms (tenant_id, band_id, term_id, two_way_minor) VALUES ($1, $2, $3, 100)`, [A(), a.id, bTermId])).rejects.toMatchObject({ code: "23503" });
    await expect(owner(`INSERT INTO transport_fare_band_terms (tenant_id, band_id, term_id, two_way_minor) VALUES ($1, $2, $3, 100)`, [ids.tenantB, bBand, s.t[0]])).rejects.toMatchObject({ code: "23503" });
    // the money rules hold in the database too (whole shillings, more than 0), and the key is one row per band and term
    await expect(owner(`UPDATE transport_fare_band_terms SET two_way_minor = 150 WHERE band_id = $1`, [a.id])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`UPDATE transport_fare_band_terms SET one_way_minor = 0 WHERE band_id = $1`, [a.id])).rejects.toMatchObject({ code: "23514" });
    await expect(owner(`INSERT INTO transport_fare_band_terms (tenant_id, band_id, term_id) VALUES ($1, $2, $3)`, [A(), a.id, s.t[0]])).rejects.toMatchObject({ code: "23505" });
    // grants: the application role adds and changes the two prices, never deletes, never moves a row; the row survives an attempt
    await expect(asApp(A(), (tx) => tx.query(`DELETE FROM transport_fare_band_terms WHERE band_id = $1`, [a.id]))).rejects.toMatchObject({ code: "42501" });
    await expect(asApp(A(), (tx) => tx.query(`UPDATE transport_fare_band_terms SET term_id = $2 WHERE band_id = $1`, [a.id, s.t[0]]))).rejects.toMatchObject({ code: "42501" });
    expect((await owner<Json>(`SELECT has_table_privilege('figbloom_app', 'transport_fare_band_terms', 'DELETE') AS del, has_column_privilege('figbloom_app', 'transport_fare_band_terms', 'two_way_minor', 'UPDATE') AS two, has_column_privilege('figbloom_app', 'transport_fare_band_terms', 'band_id', 'UPDATE') AS band`))[0]).toEqual({ del: false, two: true, band: false });
    // a band with term prices cannot be removed from under them, and nor can their term
    await expect(owner(`DELETE FROM transport_fare_bands WHERE id = $1`, [a.id])).rejects.toMatchObject({ code: "23503" });
    await expect(owner(`DELETE FROM academic_terms WHERE id = $1`, [s.t[0]])).rejects.toMatchObject({ code: "23503" });
    expect(await owner(`SELECT 1 FROM transport_fare_band_terms WHERE band_id = $1 AND two_way_minor = $2`, [a.id, ksh(3_900)])).toHaveLength(1);
  });

});
