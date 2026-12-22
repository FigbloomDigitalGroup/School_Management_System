import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_IMPORT_ROWS } from "../src/modules/imports/learnersCsv.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";

/** Learner updates CSV import (migration 195): what each group of columns does, what it refuses, and who may do it. */
describe("learner updates CSV import", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminToken: string;
  let adminBToken: string;
  let teacherToken: string;
  let parentToken: string;
  let secondAdminToken: string;
  let staffToken: string;
  let staffUserId: string;
  let adminAId: string;

  // school fixtures made once
  const y = { cur: "", old: "" };
  const cls = { g3: "", g3old: "", g4: "", g5: "", g7old: "", formA: "", formAdot: "", archived: "" };
  const rt = { r2: "", r5: "", small: "" };
  const stop = { kahawa: "", ruiru: "", thika: "", closed: "", zimmerman: "", only: "" };
  const act = { chess: "", drama: "", ballet: "", karate: "", old: "" };
  const house = { mara: "", tsavo: "", old: "" };
  let activityFeeId = "";

  const q = (sql: string, params: unknown[] = []) => ctx.pool.query(sql, params);
  const headers = (token = adminToken, tenantId = ids.tenantA) => ({ authorization: `Bearer ${token}`, "x-tenant-id": tenantId });
  const post = (path: string, token: string, payload: unknown, tenantId = ids.tenantA) =>
    ctx.app.inject({ method: "POST", url: `/v1/tenants/${tenantId}${path}`, headers: headers(token, tenantId), payload: payload as never });
  const preview = (csv: string, token = adminToken) => post("/imports/learner-updates/preview", token, { csv });
  const apply = (importId: string, token = adminToken) => post("/imports/learner-updates/apply", token, { import_id: importId });
  const file = (...lines: string[]) => lines.join("\n");

  async function login(path: "email" | "login-id", payload: Record<string, string>): Promise<string> {
    return (await ctx.app.inject({ method: "POST", url: `/v1/auth/login/${path}`, payload })).json().token;
  }

  async function learner(
    admission_no: string,
    opts: { name?: string; gender?: "male" | "female"; boarding?: boolean; extra?: Record<string, unknown> } = {},
  ): Promise<string> {
    const r = await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender, boarding) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [
      ids.tenantA,
      admission_no,
      opts.name ?? `Learner ${admission_no}`,
      opts.gender ?? "female",
      opts.boarding ?? false,
    ]);
    const id = r.rows[0].id as string;
    for (const [col, value] of Object.entries(opts.extra ?? {})) {
      await q(`UPDATE learners SET ${col} = $2 WHERE id = $1`, [id, value]);
    }
    return id;
  }

  /** line -> message of a preview's errors (or notices). */
  const lines = (list: Array<{ line: number; message: string }>): Map<number, string> => new Map(list.map((e) => [e.line, e.message]));
  const learnerRow = async (adm: string) => (await q(`SELECT * FROM learners WHERE tenant_id = $1 AND admission_no = $2`, [ids.tenantA, adm])).rows[0];
  const eventCount = async (type: string, learnerId: string): Promise<number> =>
    Number(
      (await q(`SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1 AND event_type = $2 AND detail->>'learnerId' = $3`, [ids.tenantA, type, learnerId]))
        .rows[0].n,
    );

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    adminToken = await login("email", { email: "admin-a@example.com", password: PASSWORD });
    teacherToken = await login("login-id", { tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD });
    parentToken = await login("login-id", { tenantId: ids.tenantA, loginId: "PT-0001", password: PASSWORD });
    adminBToken = await login("login-id", { tenantId: ids.tenantB, loginId: "TC-0001", password: PASSWORD });
    adminAId = ids.adminA;

    const hash = await q(`SELECT password_hash FROM users WHERE id = $1`, [ids.adminA]);
    const passwordHash = hash.rows[0].password_hash as string;
    const u2 = await q(`INSERT INTO users (email, full_name, password_hash, status) VALUES ('admin-a2-lucsv@example.com', 'Second Admin', $1, 'active') RETURNING id`, [passwordHash]);
    await q(`INSERT INTO school_memberships (tenant_id, user_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0098')`, [ids.tenantA, u2.rows[0].id]);
    secondAdminToken = await login("email", { email: "admin-a2-lucsv@example.com", password: PASSWORD });

    // A member of staff who may import (the right is the school administrator's only, so it is lent to the role for this file) and who holds
    // admin areas one at a time: that is how the per-group rights are told apart.
    await q(`INSERT INTO role_permissions (role, permission_code) VALUES ('staff', 'resource.import.write') ON CONFLICT DO NOTHING`);
    const su = await q(`INSERT INTO users (email, full_name, password_hash, status) VALUES (NULL, 'Import Staff', $1, 'active') RETURNING id`, [passwordHash]);
    staffUserId = su.rows[0].id as string;
    await q(`INSERT INTO school_memberships (tenant_id, user_id, role, login_id) VALUES ($1, $2, 'staff', 'SF-0777')`, [ids.tenantA, staffUserId]);
    staffToken = await login("login-id", { tenantId: ids.tenantA, loginId: "SF-0777", password: PASSWORD });

    const year = async (label: string, from: string, to: string, current: boolean) =>
      (await q(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on, is_current) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [ids.tenantA, label, from, to, current])).rows[0].id as string;
    y.cur = await year("LU 2026", "2026-01-01", "2026-12-31", true);
    y.old = await year("LU 2025", "2025-01-01", "2025-12-31", false);
    const klass = async (name: string, yearId: string, active = true) =>
      (await q(`INSERT INTO classes (tenant_id, academic_year_id, name, active, archived_at) VALUES ($1, $2, $3, $4, CASE WHEN $4 THEN NULL ELSE now() END) RETURNING id`, [ids.tenantA, yearId, name, active]))
        .rows[0].id as string;
    cls.g3 = await klass("Grade 3", y.cur);
    cls.g3old = await klass("Grade 3", y.old);
    cls.g4 = await klass("Grade 4", y.cur);
    cls.g5 = await klass("Grade 5", y.cur);
    cls.g7old = await klass("Grade 7", y.old);
    cls.formA = await klass("Form A", y.cur);
    cls.formAdot = await klass("Form A.", y.cur);
    cls.archived = await klass("Grade 9", y.cur, false);

    const band = async (name: string, two: number, one: number | null) =>
      (await q(`INSERT INTO transport_fare_bands (tenant_id, name, two_way_minor, one_way_minor) VALUES ($1, $2, $3, $4) RETURNING id`, [ids.tenantA, name, two, one])).rows[0].id as string;
    const bandBoth = await band("LU Zone A", 350000, 200000);
    const bandTwoOnly = await band("LU Zone B", 400000, null);
    const route = async (name: string) => (await q(`INSERT INTO transport_routes (tenant_id, name) VALUES ($1, $2) RETURNING id`, [ids.tenantA, name])).rows[0].id as string;
    const stopOf = async (routeId: string, name: string, seq: number, bandId: string | null, active = true) =>
      (await q(`INSERT INTO route_stops (tenant_id, route_id, name, sequence, fare_band_id, active) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`, [ids.tenantA, routeId, name, seq, bandId, active]))
        .rows[0].id as string;
    rt.r2 = await route("Route 2");
    rt.r5 = await route("Route 5");
    rt.small = await route("Small Route");
    stop.kahawa = await stopOf(rt.r2, "Kahawa", 1, bandBoth);
    stop.ruiru = await stopOf(rt.r2, "Ruiru", 2, null);
    stop.thika = await stopOf(rt.r2, "Thika Rd", 3, bandTwoOnly);
    stop.closed = await stopOf(rt.r2, "Closed Stop", 4, bandBoth, false);
    stop.zimmerman = await stopOf(rt.r5, "Zimmerman", 1, bandBoth);
    stop.only = await stopOf(rt.small, "Only Stop", 1, bandBoth);
    const vehicle = (await q(`INSERT INTO vehicles (tenant_id, plate_number, capacity) VALUES ($1, 'KLU 001A', 1) RETURNING id`, [ids.tenantA])).rows[0].id as string;
    await q(`INSERT INTO vehicle_assignments (tenant_id, vehicle_id, driver_user_id, route_id, active) VALUES ($1, $2, $3, $4, true)`, [ids.tenantA, vehicle, ids.teacherA, rt.small]);

    activityFeeId = (await q(`INSERT INTO finance_fees (tenant_id, name, source) VALUES ($1, 'LU Activity fee', 'activity') RETURNING id`, [ids.tenantA])).rows[0].id as string;
    const activity = async (name: string, feeId: string | null, open = true) =>
      (await q(`INSERT INTO activities (tenant_id, name, category, fee_id, active, archived_at) VALUES ($1, $2, 'club', $3, $4, CASE WHEN $4 THEN NULL ELSE now() END) RETURNING id`, [ids.tenantA, name, feeId, open]))
        .rows[0].id as string;
    act.chess = await activity("Chess Club", null);
    act.drama = await activity("Drama", null);
    act.ballet = await activity("Ballet", activityFeeId);
    act.karate = await activity("Karate", activityFeeId);
    act.old = await activity("Old Club", null, false);

    const houseOf = async (name: string, gender: string, capacity: number, active = true) =>
      (await q(`INSERT INTO boarding_houses (tenant_id, name, gender, capacity, active) VALUES ($1, $2, $3, $4, $5) RETURNING id`, [ids.tenantA, name, gender, capacity, active])).rows[0].id as string;
    house.mara = await houseOf("Mara", "mixed", 2);
    house.tsavo = await houseOf("Tsavo", "boys", 5);
    house.old = await houseOf("Old House", "mixed", 5, false);
  }, 180_000);

  afterAll(async () => {
    await q(`DELETE FROM role_permissions WHERE role = 'staff' AND permission_code = 'resource.import.write'`);
    await ctx.app.close();
    await ctx.pool.end();
  });

  // ------------------------------------------------------------------ details

  it("details: sets what the file gives and differs, leaves a blank cell alone, and counts an unchanged row as unchanged", async () => {
    const a = await learner("LD-001", { name: "Amina Otieno", extra: { nationality: "Kenyan", home_address: "Old street", upi_no: "OLD1" } });
    await learner("LD-002", { name: "Brian Kamau", extra: { date_of_birth: "2014-05-06", nationality: "Kenyan" } });
    await learner("LD-003", { name: "Carol Njeri", extra: { home_address: "Keep me" } });
    const csv = file(
      "admission_no,full_name,date_of_birth,home_address,home_lat,home_lng,upi_no,nationality,boarding",
      'LD-001,Amina W Otieno,2015-03-02,"12 Moi Avenue, Nairobi",-1.2186,36.9258,upi123,,yes',
      "LD-002,Brian Kamau,2014-05-06,,,,,Kenyan,no", // every value is what the school has
      "LD-003,,,,,,,,",
    );
    const p = await preview(csv);
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv).toMatchObject({ row_count: 3, valid_count: 3, error_count: 0, errors: [], notices: [], groups: ["details"], errors_truncated: false, notices_truncated: false });
    expect(pv.summary).toEqual({ learners_changed: 1, unchanged_rows: 2, details_changed: 1, class_placed: 0, bus_set: 0, activities_added: 0, houses_allocated: 0 });
    expect(pv.sample).toEqual([
      { line: 2, admission_no: "LD-001", full_name: "Amina Otieno", changes: ["Details: name, date of birth, boarding, home address, UPI number, home location"] },
    ]);
    // A preview writes nothing to the learner.
    expect((await learnerRow("LD-001")).home_address).toBe("Old street");

    const ap = await apply(pv.import_id);
    expect(ap.statusCode, ap.body).toBe(200);
    expect(ap.json().result).toEqual({ import_id: pv.import_id, learners_changed: 1, unchanged_rows: 2, details_changed: 1, class_placed: 0, bus_set: 0, activities_added: 0, houses_allocated: 0, replayed: false });

    expect(await learnerRow("LD-001")).toMatchObject({
      full_name: "Amina W Otieno",
      home_address: "12 Moi Avenue, Nairobi",
      home_lat: -1.2186,
      home_lng: 36.9258,
      upi_no: "UPI123", // upper-cased like the learner screen does
      nationality: "Kenyan", // blank in the file: untouched
      boarding: true,
    });
    expect((await q(`SELECT date_of_birth::text AS d FROM learners WHERE id = $1`, [a])).rows[0].d).toBe("2015-03-02");
    expect(await learnerRow("LD-003")).toMatchObject({ full_name: "Carol Njeri", home_address: "Keep me" });
    expect(await eventCount("directory.learner.updated", a)).toBe(1);

    // The same file again changes nothing.
    const again = await preview(csv);
    expect(again.json().preview.summary).toMatchObject({ learners_changed: 0, unchanged_rows: 3 });
    expect(again.json().preview.sample).toEqual([]);
    expect((await apply(again.json().preview.import_id)).json().result).toMatchObject({ learners_changed: 0, unchanged_rows: 3, replayed: false });
    expect(await eventCount("directory.learner.updated", a)).toBe(1);
  });

  it("details: refuses what the learner screens refuse, names each line, and refuses to apply a file with any", async () => {
    for (let i = 1; i <= 14; i++) await learner(`LE-${String(i).padStart(3, "0")}`);
    const p = await preview(
      file(
        "admission_no,full_name,gender,date_of_birth,boarding,new_admission,home_address,home_lat,home_lng,upi_no",
        "LE-001,=SUM(A1),,,,,,,,", // 2
        "LE-002,,robot,,,,,,,", // 3
        "LE-003,,,2099-01-01,,,,,,", // 4
        "LE-004,,,31-12-2010,,,,,,", // 5
        "LE-005,,,,maybe,,,,,", // 6
        "LE-006,,,,,perhaps,,,,", // 7
        `LE-007,,,,,,${"x".repeat(301)},,,`, // 8
        "LE-008,,,,,,,-1.2,,", // 9: latitude alone
        "LE-009,,,,,,,91,36.8,", // 10
        "LE-010,,,,,,,north,36.8,", // 11
        `LE-011,,,,,,,,,${"U".repeat(21)}`, // 12
        "LE-012,,,,,,+254 street,,,", // 13
        "LE-013,,,,,,,-1.5,-36.5,", // 14: negative numbers are fine
        "LE-014,,,,,,,,,", // 15: nothing to change
      ),
    );
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv).toMatchObject({ row_count: 14, error_count: 12, valid_count: 2 });
    const byLine = lines(pv.errors);
    expect(byLine.get(2)).toMatch(/full_name cannot start with a formula character/);
    expect(byLine.get(3)).toMatch(/gender must be male or female/);
    expect(byLine.get(4)).toMatch(/date_of_birth cannot be in the future/);
    expect(byLine.get(5)).toMatch(/date_of_birth must be YYYY-MM-DD/);
    expect(byLine.get(6)).toMatch(/boarding must be true\/false, yes\/no, or 1\/0/);
    expect(byLine.get(7)).toMatch(/new_admission must be true\/false, yes\/no, or 1\/0/);
    expect(byLine.get(8)).toMatch(/home_address is too long \(at most 300 characters\)/);
    expect(byLine.get(9)).toMatch(/home_lat and home_lng must be given together/);
    expect(byLine.get(10)).toMatch(/home_lat must be a number between -90 and 90/);
    expect(byLine.get(11)).toMatch(/home_lat must be a number between -90 and 90/);
    expect(byLine.get(12)).toMatch(/upi_no is too long \(at most 20 characters\)/);
    expect(byLine.get(13)).toMatch(/home_address cannot start with a formula character/);
    expect(byLine.has(14)).toBe(false);
    expect(byLine.has(15)).toBe(false);

    const refused = await apply(pv.import_id);
    expect(refused.statusCode, refused.body).toBe(400);
    expect((await learnerRow("LE-013")).home_lat).toBeNull();
    // A file with problems keeps no rows at all.
    const stored = await q(`SELECT jsonb_array_length(preview_json->'rows') AS n FROM import_batches WHERE id = $1`, [pv.import_id]);
    expect(stored.rows[0].n).toBe(0);
  });

  it("refuses a file whose header is wrong, names health columns, and keeps the size limits", async () => {
    const bad = async (csv: string) => {
      const r = await preview(csv);
      expect(r.statusCode, r.body).toBe(400);
      return r.body;
    };
    expect(await bad("admission_no\nLD-001")).toMatch(/at least one column besides admission_no/);
    expect(await bad("full_name,gender\nX,male")).toMatch(/missing required column: admission_no/);
    expect(await bad("admission_no,allergies\nLD-001,peanuts")).toMatch(/allergies \(health information is not imported\)/);
    expect(await bad("admission_no,mobile\nLD-001,07")).toMatch(/Unsupported CSV header column: mobile/);
    expect(await bad("admission_no,full_name,full_name\nLD-001,A,B")).toMatch(/duplicate column: full_name/);
    expect(await bad("admission_no,full_name")).toMatch(/header row and at least one data row/);
    const many = ["admission_no,full_name", ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `LD-${i},N ${i}`)].join("\n");
    expect(await bad(many)).toMatch(/maximum row limit/);
    // The header is trimmed and lower-cased like the other imports'.
    const ok = await preview(" Admission_No , FULL_NAME \nLD-003,Carol Njeri");
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json().preview.groups).toEqual(["details"]);
    expect(ok.json().preview.summary.unchanged_rows).toBe(1);
  });

  it("finds each learner by admission number: unknown, archived and repeated numbers are row errors", async () => {
    await learner("LA-001", { name: "Old Name" });
    const archived = await learner("LA-002");
    await learner("LA-003", { name: "Case Name" });
    expect((await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/learners/${archived}/archive`, headers: headers() })).statusCode).toBe(200);
    const p = await preview(
      file(
        "admission_no,full_name",
        "LA-001,New Name", // 2
        "NOPE-1,Whoever", // 3
        "LA-002,Archived One", // 4
        "la-001,Again", // 5: the same learner twice
        "la-003,Fixed Name", // 6: case does not matter
      ),
    );
    const pv = p.json().preview;
    const byLine = lines(pv.errors);
    expect(byLine.get(3)).toMatch(/NOPE-1 is not in the school: add them with Import learners first/);
    expect(byLine.get(4)).toMatch(/LA-002 is archived/);
    expect(byLine.get(5)).toMatch(/already on line 2/);
    expect(byLine.has(2)).toBe(false);
    expect(byLine.has(6)).toBe(false);
    expect(pv.error_count).toBe(3);
    expect((await apply(pv.import_id)).statusCode).toBe(400);
    expect((await learnerRow("LA-001")).full_name).toBe("Old Name");
  });

  // ------------------------------------------------------------------ class

  it("class: gives a class only to a learner who has none that year, and says so about the rest", async () => {
    const lc1 = await learner("LC-001");
    const lc2 = await learner("LC-002");
    const lc3 = await learner("LC-003");
    const lc4 = await learner("LC-004");
    await learner("LC-005");
    await learner("LC-006");
    await learner("LC-007");
    const lc8 = await learner("LC-008");
    const member = (learnerId: string, classId: string, yearId: string) =>
      q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) VALUES ($1, $2, $3, $4)`, [ids.tenantA, learnerId, classId, yearId]);
    await member(lc2, cls.g3, y.cur);
    await member(lc3, cls.g4, y.cur);
    await member(lc8, cls.g3old, y.old);

    const all = await preview(
      file(
        "admission_no,class",
        "LC-001,Grade 3", // 2: "Grade 3" is in two years: this year's is meant
        "LC-002,grade  3 .", // 3: already there (forgiving name)
        "LC-003,Grade 3", // 4: another class this year
        "LC-004,Grade 7", // 5: only a past year has it
        "LC-005,Grade 99", // 6
        "LC-006,Form A", // 7: "Form A" and "Form A." read the same
        "LC-007,Grade 9", // 8: archived
        "LC-008,Grade 3", // 9: only a class of a past year so far
      ),
    );
    expect(all.statusCode, all.body).toBe(200);
    const pv = all.json().preview;
    const errs = lines(pv.errors);
    expect(errs.get(6)).toMatch(/class "Grade 99" is not one of this school's classes/);
    expect(errs.get(7)).toMatch(/matches more than one class/);
    expect(errs.get(8)).toMatch(/class "Grade 9" is not one of this school's classes/);
    expect(pv.error_count).toBe(3);
    expect((await apply(pv.import_id)).statusCode).toBe(400);

    const good = await preview(file("admission_no,class", "LC-001,Grade 3", "LC-002,grade  3 .", "LC-003,Grade 3", "LC-004,Grade 7", "LC-008,Grade 3"));
    const gv = good.json().preview;
    expect(gv.error_count, JSON.stringify(gv.errors)).toBe(0);
    expect(gv.groups).toEqual(["class"]);
    expect(gv.summary).toEqual({ learners_changed: 3, unchanged_rows: 2, details_changed: 0, class_placed: 3, bus_set: 0, activities_added: 0, houses_allocated: 0 });
    expect(gv.notices).toEqual([
      { line: 4, message: "already in Grade 4; class Grade 3 not given (move them from Manage)" },
      { line: 5, message: "class Grade 7 is in academic year LU 2025, not the current year" },
    ]);
    expect(gv.sample.map((s: { admission_no: string; changes: string[] }) => [s.admission_no, s.changes])).toEqual([
      ["LC-001", ["Class: Grade 3"]],
      ["LC-004", ["Class: Grade 7"]],
      ["LC-008", ["Class: Grade 3"]],
    ]);
    expect((await apply(gv.import_id)).json().result).toMatchObject({ learners_changed: 3, class_placed: 3 });

    const placed = async (learnerId: string) =>
      (await q(`SELECT class_id FROM class_memberships WHERE tenant_id = $1 AND learner_id = $2 AND active ORDER BY created_at`, [ids.tenantA, learnerId])).rows.map((r) => r.class_id);
    expect(await placed(lc1)).toEqual([cls.g3]);
    expect(await placed(lc2)).toEqual([cls.g3]);
    expect(await placed(lc3)).toEqual([cls.g4]); // left where they were
    expect(await placed(lc4)).toEqual([cls.g7old]);
    expect(await placed(lc8)).toEqual([cls.g3old, cls.g3]);
    expect(await eventCount("academics.membership.assigned", lc1)).toBe(1);
    expect(await eventCount("academics.membership.assigned", lc3)).toBe(0);
  });

  // ------------------------------------------------------------------ bus

  it("bus: sets route, stop and trip, refuses what the school does not have, and keeps a rider's trip when the cell is blank", async () => {
    for (let i = 1; i <= 13; i++) await learner(`LB-${String(i).padStart(3, "0")}`);
    const all = await preview(
      file(
        "admission_no,route,stop,trip",
        "LB-001,Route 2,Kahawa,two way", // 2
        "LB-002, ROUTE  2 ,kahawa,One-Way", // 3
        "LB-003,Route 2,Ruiru,", // 4: stop with no fare band
        "LB-004,Route 2,Thika Rd,one_way", // 5: band with no one-way price
        "LB-005,Route 9,Kahawa,", // 6
        "LB-006,Route 2,Nowhere,", // 7
        "LB-007,Route 2,Closed Stop,", // 8
        "LB-008,Route 2,,", // 9
        "LB-009,,Kahawa,", // 10
        "LB-010,,,two_way", // 11
        "LB-011,Route 2,Kahawa,sideways", // 12
        "LB-012,Route 5,Zimmerman,", // 13
        "LB-013,Route 5,Kahawa,", // 14: Kahawa is a stop of Route 2
      ),
    );
    expect(all.statusCode, all.body).toBe(200);
    const pv = all.json().preview;
    const errs = lines(pv.errors);
    expect(errs.get(6)).toMatch(/route "Route 9" is not one of this school's bus routes/);
    expect(errs.get(7)).toMatch(/stop "Nowhere" is not a stop of route Route 2/);
    expect(errs.get(8)).toMatch(/stop "Closed Stop" is not a stop of route Route 2/);
    expect(errs.get(9)).toMatch(/route is given without a stop/);
    expect(errs.get(10)).toMatch(/stop is given without a route/);
    expect(errs.get(11)).toMatch(/trip is given without a route and a stop/);
    expect(errs.get(12)).toMatch(/trip must be two_way or one_way/);
    expect(errs.get(14)).toMatch(/stop "Kahawa" is not a stop of route Route 5/);
    expect(pv.error_count).toBe(8);
    expect((await apply(pv.import_id)).statusCode).toBe(400);
    expect((await q(`SELECT count(*)::int AS n FROM learner_transport WHERE tenant_id = $1`, [ids.tenantA])).rows[0].n).toBe(0);

    const good = await preview(
      file(
        "admission_no,route,stop,trip",
        "LB-001,Route 2,Kahawa,two way",
        "LB-002, ROUTE  2 ,kahawa,One-Way",
        "LB-003,Route 2,Ruiru,",
        "LB-004,Route 2,Thika Rd,one_way",
        "LB-012,Route 5,Zimmerman,",
      ),
    );
    const gv = good.json().preview;
    expect(gv.error_count, JSON.stringify(gv.errors)).toBe(0);
    expect(gv.groups).toEqual(["bus"]);
    expect(gv.summary).toMatchObject({ learners_changed: 5, bus_set: 5 });
    expect(gv.notices).toEqual([
      { line: 4, message: "LB-003 cannot be billed transport until Ruiru has a fare band" },
      { line: 5, message: "the fare band of Thika Rd has no one-way price, so a one-way rider there cannot be billed" },
    ]);
    expect(gv.sample[0]).toMatchObject({ admission_no: "LB-001", changes: ["Bus: Route 2, Kahawa stop, two way"] });
    expect(gv.sample[1]).toMatchObject({ admission_no: "LB-002", changes: ["Bus: Route 2, Kahawa stop, one way"] });
    expect((await apply(gv.import_id)).json().result).toMatchObject({ learners_changed: 5, bus_set: 5 });

    const rider = async (adm: string) =>
      (await q(`SELECT lt.route_id, lt.stop_id, lt.trip FROM learner_transport lt JOIN learners l ON l.id = lt.learner_id WHERE l.tenant_id = $1 AND l.admission_no = $2`, [ids.tenantA, adm])).rows[0];
    expect(await rider("LB-001")).toEqual({ route_id: rt.r2, stop_id: stop.kahawa, trip: "two_way" });
    expect(await rider("LB-002")).toEqual({ route_id: rt.r2, stop_id: stop.kahawa, trip: "one_way" });
    expect(await rider("LB-003")).toEqual({ route_id: rt.r2, stop_id: stop.ruiru, trip: "two_way" });
    expect(await rider("LB-004")).toEqual({ route_id: rt.r2, stop_id: stop.thika, trip: "one_way" });
    expect(await rider("LB-012")).toEqual({ route_id: rt.r5, stop_id: stop.zimmerman, trip: "two_way" });

    // Riders already on the bus: the same place is no change, a blank trip keeps the trip, a new place is simply set.
    const again = await preview(
      file(
        "admission_no,route,stop,trip",
        "LB-001,Route 2,Kahawa,", // same
        "LB-002,Route 2,Ruiru,", // moves, stays one way
        "LB-003,Route 2,Ruiru,two way", // same
        "LB-004,Route 5,Zimmerman,", // other route, stays one way
      ),
    );
    const av = again.json().preview;
    expect(av.summary).toMatchObject({ learners_changed: 2, unchanged_rows: 2, bus_set: 2 });
    expect(av.sample.map((s: { changes: string[] }) => s.changes)).toEqual([["Bus: Route 2, Ruiru stop, one way"], ["Bus: Route 5, Zimmerman stop, one way"]]);
    expect((await apply(av.import_id)).statusCode).toBe(200);
    expect(await rider("LB-001")).toMatchObject({ stop_id: stop.kahawa, trip: "two_way" });
    expect(await rider("LB-002")).toEqual({ route_id: rt.r2, stop_id: stop.ruiru, trip: "one_way" });
    expect(await rider("LB-004")).toEqual({ route_id: rt.r5, stop_id: stop.zimmerman, trip: "one_way" });
    expect((await q(`SELECT count(*)::int AS n FROM learner_transport lt JOIN learners l ON l.id = lt.learner_id WHERE l.tenant_id = $1 AND l.admission_no = 'LB-001'`, [ids.tenantA])).rows[0].n).toBe(1);
  });

  it("bus: a boarder is not put on a bus (counting this row's own change), and a vehicle's seats are counted across rows", async () => {
    await learner("LB-020", { boarding: true });
    await learner("LB-021");
    await learner("LB-022", { boarding: true });
    await learner("LB-030");
    await learner("LB-031");
    const p = await preview(
      file(
        "admission_no,boarding,route,stop",
        "LB-020,,Route 2,Kahawa", // 2: a boarder
        "LB-021,yes,Route 2,Kahawa", // 3: becomes a boarder in this very row
        "LB-022,no,Route 2,Kahawa", // 4: stops boarding and rides
      ),
    );
    const pv = p.json().preview;
    const errs = lines(pv.errors);
    expect(errs.get(2)).toMatch(/boarders are not put on a bus/);
    expect(errs.get(3)).toMatch(/boarders are not put on a bus/);
    expect(errs.has(4)).toBe(false);
    expect(pv.error_count).toBe(2);
    expect(pv.sample[0].changes).toEqual(["Details: boarding", "Bus: Route 2, Kahawa stop, two way"]);

    const solo = await preview(file("admission_no,boarding,route,stop", "LB-022,no,Route 2,Kahawa"));
    expect((await apply(solo.json().preview.import_id)).statusCode).toBe(200);
    expect(await learnerRow("LB-022")).toMatchObject({ boarding: false });
    expect((await q(`SELECT count(*)::int AS n FROM learner_transport lt JOIN learners l ON l.id = lt.learner_id WHERE l.admission_no = 'LB-022'`)).rows[0].n).toBe(1);

    // "Small Route" has a vehicle with one seat.
    const full = await preview(file("admission_no,route,stop", "LB-030,Small Route,Only Stop", "LB-031,Small Route,Only Stop"));
    const fv = full.json().preview;
    expect(fv.errors).toEqual([{ line: 3, message: "route Small Route is full: its vehicle takes 1 riders" }]);
    const one = await preview(file("admission_no,route,stop", "LB-030,Small Route,Only Stop"));
    expect((await apply(one.json().preview.import_id)).statusCode).toBe(200);
    const next = await preview(file("admission_no,route,stop", "LB-031,Small Route,Only Stop"));
    expect(next.json().preview.errors).toEqual([{ line: 2, message: "route Small Route is full: its vehicle takes 1 riders" }]);
  });

  // ------------------------------------------------------------------ activities

  it("activities: only ever adds, matches names forgivingly, and leaves a learner in another activity of the same fee alone", async () => {
    const ids1 = [] as string[];
    for (let i = 1; i <= 8; i++) ids1.push(await learner(`LAC-${String(i).padStart(3, "0")}`));
    const join = (learnerId: string, activityId: string) => q(`INSERT INTO activity_members (activity_id, tenant_id, learner_id) VALUES ($1, $2, $3)`, [activityId, ids.tenantA, learnerId]);
    await join(ids1[1]!, act.chess);
    await join(ids1[2]!, act.ballet);
    await join(ids1[6]!, act.chess);
    await join(ids1[7]!, act.drama);

    const all = await preview(
      file(
        "admission_no,activities",
        "LAC-001,Chess Club; drama ; Ballet", // 2
        "LAC-002,chess club;Drama", // 3: already in Chess Club
        "LAC-003,Karate; Chess Club", // 4: in Ballet, which shares the fee with Karate
        "LAC-004,Ballet; Karate", // 5: the same, inside one row
        "LAC-005,Underwater Chess", // 6
        "LAC-006,Old Club", // 7
        "LAC-007,CHESS CLUB;", // 8: already a member
        "LAC-008,Chess Club", // 9: keeps Drama
      ),
    );
    const pv = all.json().preview;
    const errs = lines(pv.errors);
    expect(errs.get(6)).toMatch(/activity "Underwater Chess" is not one of this school's activities/);
    expect(errs.get(7)).toMatch(/activity "Old Club" is closed or archived and takes no members/);
    expect(pv.error_count).toBe(2);
    expect((await apply(pv.import_id)).statusCode).toBe(400);

    const good = await preview(
      file(
        "admission_no,activities",
        "LAC-001,Chess Club; drama ; Ballet",
        "LAC-002,chess club;Drama",
        "LAC-003,Karate; Chess Club",
        "LAC-004,Ballet; Karate",
        "LAC-007,CHESS CLUB;",
        "LAC-008,Chess Club",
      ),
    );
    const gv = good.json().preview;
    expect(gv.error_count, JSON.stringify(gv.errors)).toBe(0);
    expect(gv.groups).toEqual(["activities"]);
    expect(gv.summary).toEqual({ learners_changed: 5, unchanged_rows: 1, details_changed: 0, class_placed: 0, bus_set: 0, activities_added: 7, houses_allocated: 0 });
    expect(gv.notices[0]).toEqual({ line: 0, message: "A learner added to a paid activity is not charged on an invoice that has already been billed." });
    expect(gv.notices.slice(1)).toEqual([
      { line: 4, message: "already in Ballet, which is charged the same fee; Karate not added (a learner takes one activity per fee)" },
      { line: 5, message: "already in Ballet, which is charged the same fee; Karate not added (a learner takes one activity per fee)" },
    ]);
    expect((await apply(gv.import_id)).json().result).toMatchObject({ learners_changed: 5, activities_added: 7 });

    const inActivities = async (learnerId: string) =>
      (await q(`SELECT a.name FROM activity_members m JOIN activities a ON a.id = m.activity_id WHERE m.tenant_id = $1 AND m.learner_id = $2 ORDER BY a.name`, [ids.tenantA, learnerId])).rows.map((r) => r.name);
    expect(await inActivities(ids1[0]!)).toEqual(["Ballet", "Chess Club", "Drama"]);
    expect(await inActivities(ids1[1]!)).toEqual(["Chess Club", "Drama"]);
    expect(await inActivities(ids1[2]!)).toEqual(["Ballet", "Chess Club"]); // Karate refused by the fee rule, nothing removed
    expect(await inActivities(ids1[3]!)).toEqual(["Ballet"]);
    expect(await inActivities(ids1[7]!)).toEqual(["Chess Club", "Drama"]); // never removed
    expect(await eventCount("activities.member.added", ids1[0]!)).toBe(3);
  });

  // ------------------------------------------------------------------ house

  it("house: allocates only learners with no house, counts a house's beds across rows, and says so about the rest", async () => {
    const lh = [] as string[];
    for (let i = 1; i <= 10; i++) lh.push(await learner(`LH-${String(i).padStart(3, "0")}`, { boarding: i !== 6, gender: i === 6 ? "female" : "male" }));
    const allocate = (learnerId: string, houseId: string, bed: string) =>
      q(`INSERT INTO boarding_allocations (tenant_id, house_id, learner_id, bed_label, allocated_by) VALUES ($1, $2, $3, $4, $5)`, [ids.tenantA, houseId, learnerId, bed, adminAId]);
    await allocate(lh[3]!, house.tsavo, "T9");
    await allocate(lh[4]!, house.tsavo, "T8");

    const all = await preview(
      file(
        "admission_no,house,bed",
        "LH-001,Mara,B1", // 2
        "LH-002,mara,B2", // 3
        "LH-003,Mara,B3", // 4: Mara has two beds
        "LH-004,Mara,B4", // 5: already in Tsavo
        "LH-005,Tsavo,T8", // 6: already there
        "LH-006,Tsavo,T1", // 7: a day scholar, a girl, in the boys' house
        "LH-007,Mara,", // 8
        "LH-008,,B9", // 9
        "LH-009,Kilimanjaro,B1", // 10
        "LH-010,Old House,B1", // 11
      ),
    );
    expect(all.statusCode, all.body).toBe(200);
    const pv = all.json().preview;
    const errs = lines(pv.errors);
    expect(errs.get(4)).toMatch(/house Mara is full: it has 2 beds/);
    expect(errs.get(8)).toMatch(/house is given without a bed/);
    expect(errs.get(9)).toMatch(/bed is given without a house/);
    expect(errs.get(10)).toMatch(/house "Kilimanjaro" is not one of this school's boarding houses/);
    expect(errs.get(11)).toMatch(/house "Old House" is not one of this school's boarding houses/);
    expect(pv.error_count).toBe(5);
    expect((await apply(pv.import_id)).statusCode).toBe(400);

    const good = await preview(
      file("admission_no,house,bed", "LH-001,Mara,B1", "LH-002,mara,B2", "LH-004,Mara,B4", "LH-005,Tsavo,T8", "LH-006,Tsavo,T1"),
    );
    const gv = good.json().preview;
    expect(gv.error_count, JSON.stringify(gv.errors)).toBe(0);
    expect(gv.groups).toEqual(["house"]);
    expect(gv.summary).toEqual({ learners_changed: 3, unchanged_rows: 2, details_changed: 0, class_placed: 0, bus_set: 0, activities_added: 0, houses_allocated: 3 });
    expect(gv.notices).toEqual([
      { line: 4, message: "already in Tsavo; Mara not given (left as is)" },
      { line: 6, message: "LH-006 is not marked as a boarder but is given a bed in Tsavo" },
      { line: 6, message: "Tsavo is a boys' house" },
    ]);
    expect((await apply(gv.import_id)).json().result).toMatchObject({ houses_allocated: 3, learners_changed: 3 });
    const where = async (learnerId: string) =>
      (await q(`SELECT h.name, a.bed_label FROM boarding_allocations a JOIN boarding_houses h ON h.id = a.house_id WHERE a.tenant_id = $1 AND a.learner_id = $2 AND a.status = 'active'`, [ids.tenantA, learnerId])).rows;
    expect(await where(lh[0]!)).toEqual([{ name: "Mara", bed_label: "B1" }]);
    expect(await where(lh[3]!)).toEqual([{ name: "Tsavo", bed_label: "T9" }]); // left in Tsavo
    expect(await where(lh[5]!)).toEqual([{ name: "Tsavo", bed_label: "T1" }]);
    expect(await eventCount("boarding.allocation.created", lh[0]!)).toBe(1);
  });

  // ------------------------------------------------------------------ everything together

  it("one file for every group: applies through each write path, replays, keeps no personal details, and audits counts only", async () => {
    const m1 = await learner("LM-001", { name: "Mike Mwangi", gender: "male", boarding: true });
    const m2 = await learner("LM-002", { name: "Mary Muthoni" });
    const csv = file(
      "admission_no,full_name,home_address,class,route,stop,trip,activities,house,bed",
      "LM-001,Mike M Mwangi,Secret Lane 5,Grade 5,,,,Chess Club;Karate,Tsavo,M1",
      "LM-002,,,Grade 5,Route 5,Zimmerman,one way,Drama,,",
    );
    const p = await preview(csv);
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv.error_count, JSON.stringify(pv.errors)).toBe(0);
    expect(pv.groups).toEqual(["details", "class", "bus", "activities", "house"]);
    expect(pv.summary).toEqual({ learners_changed: 2, unchanged_rows: 0, details_changed: 1, class_placed: 2, bus_set: 1, activities_added: 3, houses_allocated: 1 });
    expect(pv.sample[0].changes).toEqual(["Details: name, home address", "Class: Grade 5", "Activities: Chess Club, Karate", "House: Tsavo, bed M1"]);

    const ap = await apply(pv.import_id);
    expect(ap.statusCode, ap.body).toBe(200);
    expect(ap.json().result).toEqual({ import_id: pv.import_id, learners_changed: 2, unchanged_rows: 0, details_changed: 1, class_placed: 2, bus_set: 1, activities_added: 3, houses_allocated: 1, replayed: false });
    expect(await learnerRow("LM-001")).toMatchObject({ full_name: "Mike M Mwangi", home_address: "Secret Lane 5" });
    expect((await q(`SELECT count(*)::int AS n FROM class_memberships WHERE tenant_id = $1 AND class_id = $2 AND active`, [ids.tenantA, cls.g5])).rows[0].n).toBe(2);
    expect((await q(`SELECT trip FROM learner_transport WHERE learner_id = $1`, [m2])).rows).toEqual([{ trip: "one_way" }]);
    expect((await q(`SELECT count(*)::int AS n FROM boarding_allocations WHERE learner_id = $1 AND status = 'active'`, [m1])).rows[0].n).toBe(1);
    // each write path left its own audit event
    expect(await eventCount("directory.learner.updated", m1)).toBe(1);
    expect(await eventCount("academics.membership.assigned", m2)).toBe(1);
    expect(await eventCount("transport.learner.assigned", m2)).toBe(1);
    expect(await eventCount("activities.member.added", m1)).toBe(2);

    // Applying again returns the first answer and writes nothing more.
    const again = await apply(pv.import_id);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().result).toEqual({ ...ap.json().result, replayed: true });
    expect(await eventCount("activities.member.added", m1)).toBe(2);

    // The batch no longer holds anyone's details, and the trail carries counts, never names or values.
    const batch = await q(`SELECT status, kind, created_count, preview_json::text AS j FROM import_batches WHERE id = $1`, [pv.import_id]);
    expect(batch.rows[0]).toMatchObject({ status: "applied", kind: "learner_updates_csv", created_count: 2 });
    expect(batch.rows[0].j).not.toMatch(/Mike|Mwangi|Secret Lane|Muthoni|LM-00/);
    const stored = JSON.parse(batch.rows[0].j);
    expect(stored).toMatchObject({ redacted: true, groups: ["details", "class", "bus", "activities", "house"], result: { learners_changed: 2 } });
    const events = await q(
      `SELECT event_type, detail::text AS d FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'import.learner_updates.%' AND detail->>'importId' = $2 ORDER BY occurred_at`,
      [ids.tenantA, pv.import_id],
    );
    expect(events.rows.map((e) => e.event_type)).toEqual(["import.learner_updates.previewed", "import.learner_updates.applied"]);
    for (const e of events.rows) expect(e.d).not.toMatch(/Mike|Mwangi|Secret Lane|Muthoni|LM-00/);
  });

  // ------------------------------------------------------------------ who, when

  it("only the person who previewed may apply; a changed school answers 409; an expired or other kind of batch is refused", async () => {
    await learner("LW-001");
    const lw2 = await learner("LW-002");
    const csv = file("admission_no,class", "LW-001,Grade 5");
    const p = await preview(csv);
    const importId = p.json().preview.import_id as string;

    expect((await apply(importId, secondAdminToken)).statusCode).toBe(403);
    const other = await post("/imports/learner-updates/apply", adminBToken, { import_id: importId }, ids.tenantB);
    expect([403, 404]).toContain(other.statusCode);
    expect((await apply(randomUUID())).statusCode).toBe(404);
    // a learner import's batch is not a learner updates batch
    const learnersBatch = await post("/imports/learners/preview", adminToken, { csv: "admission_no,full_name,gender\nLW-900,Some Learner,female" });
    expect((await apply(learnersBatch.json().preview.import_id)).statusCode).toBe(404);
    expect((await q(`SELECT count(*)::int AS n FROM class_memberships cm JOIN learners l ON l.id = cm.learner_id WHERE l.admission_no = 'LW-001'`)).rows[0].n).toBe(0);

    // The school changed after the preview: the learner now has a class that year, so the file would do something else.
    await q(`INSERT INTO class_memberships (tenant_id, learner_id, class_id, academic_year_id) SELECT $1, id, $2, $3 FROM learners WHERE tenant_id = $1 AND admission_no = 'LW-001'`, [ids.tenantA, cls.g4, y.cur]);
    const drift = await apply(importId);
    expect(drift.statusCode, drift.body).toBe(409);
    expect(drift.body).toMatch(/preview the file again/);
    expect((await q(`SELECT status FROM import_batches WHERE id = $1`, [importId])).rows[0].status).toBe("previewed");
    expect((await q(`SELECT count(*)::int AS n FROM class_memberships cm JOIN learners l ON l.id = cm.learner_id WHERE l.admission_no = 'LW-001' AND cm.active`)).rows[0].n).toBe(1);

    // A learner archived after the preview.
    const p2 = await preview(file("admission_no,full_name", "LW-002,Renamed"));
    expect((await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/learners/${lw2}/archive`, headers: headers() })).statusCode).toBe(200);
    const archived = await apply(p2.json().preview.import_id);
    expect(archived.statusCode, archived.body).toBe(409);
    expect(archived.body).toMatch(/is archived/);

    // An expired preview can never be applied.
    await learner("LW-003");
    const p3 = await preview(file("admission_no,full_name", "LW-003,Late Name"));
    await q(`UPDATE import_batches SET expires_at = now() - interval '1 second' WHERE id = $1`, [p3.json().preview.import_id]);
    const expired = await apply(p3.json().preview.import_id);
    expect(expired.statusCode, expired.body).toBe(409);
    expect(expired.body).toMatch(/expired/);
    expect((await learnerRow("LW-003")).full_name).toBe("Learner LW-003");
  });

  it("is refused before the body is read to anyone without the import and learner read rights, and each group needs its own screen's right", async () => {
    await learner("LP-001");
    await learner("LP-002");
    const csvDetails = file("admission_no,full_name", "LP-001,Perm One");
    expect((await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/imports/learner-updates/preview`, payload: { csv: csvDetails } })).statusCode).toBe(401);
    for (const token of [teacherToken, parentToken, staffToken]) {
      // 403 comes first, whatever is wrong with the body
      expect((await post("/imports/learner-updates/preview", token, { csv: csvDetails })).statusCode).toBe(403);
      expect((await post("/imports/learner-updates/preview", token, {})).statusCode).toBe(403);
      expect((await post("/imports/learner-updates/preview", token, { csv: "nonsense" })).statusCode).toBe(403);
      expect((await post("/imports/learner-updates/apply", token, { import_id: randomUUID() })).statusCode).toBe(403);
      expect((await post("/imports/learner-updates/apply", token, {})).statusCode).toBe(403);
    }
    // staff can import (right lent to the role) but holds no area yet: still no learner read, still 403
    const grant = (area: string) => q(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING`, [ids.tenantA, staffUserId, area]);
    const revoke = (area: string) => q(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2 AND area = $3`, [ids.tenantA, staffUserId, area]);
    await grant("people"); // learner.read and learner.write
    expect((await preview(csvDetails, staffToken)).statusCode).toBe(200);
    expect((await preview(file("admission_no,house,bed", "LP-001,Mara,Z1"), staffToken)).statusCode).toBe(200); // house needs learner.write too
    const denied = async (csv: string, permission: string) => {
      const r = await preview(csv, staffToken);
      expect(r.statusCode, r.body).toBe(403);
      const ev = await q(
        `SELECT count(*)::int AS n FROM security_audit_events WHERE tenant_id = $1 AND actor_user_id = $2 AND event_type = 'rbac.permission.denied' AND detail->>'permission' = $3`,
        [ids.tenantA, staffUserId, permission],
      );
      expect(ev.rows[0].n, permission).toBeGreaterThan(0);
    };
    await denied(file("admission_no,class", "LP-001,Grade 5"), "resource.academics.write");
    await denied(file("admission_no,full_name,route,stop", "LP-001,X,Route 2,Kahawa"), "resource.transport.write");
    await denied(file("admission_no,activities", "LP-001,Chess Club"), "resource.activity.write");
    await grant("academics");
    expect((await preview(file("admission_no,class", "LP-001,Grade 5"), staffToken)).statusCode).toBe(200);
    await grant("transport");
    await grant("activities");
    const both = await preview(file("admission_no,full_name,route,stop,activities", "LP-002,Perm Two,Route 5,Zimmerman,Chess Club"), staffToken);
    expect(both.statusCode, both.body).toBe(200);
    expect(both.json().preview.error_count).toBe(0);

    // the same checks on the apply, from the groups the batch remembers
    await revoke("transport");
    const refused = await apply(both.json().preview.import_id, staffToken);
    expect(refused.statusCode, refused.body).toBe(403);
    expect((await learnerRow("LP-002")).full_name).toBe("Learner LP-002");
    await grant("transport");
    const allowed = await apply(both.json().preview.import_id, staffToken);
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(await learnerRow("LP-002")).toMatchObject({ full_name: "Perm Two" });
    await q(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2`, [ids.tenantA, staffUserId]);
  });

  // ------------------------------------------------------------------ the boarding allocation route, now shared with the import

  it("the boarding allocation route answers as before", async () => {
    const h = (await q(`INSERT INTO boarding_houses (tenant_id, name, gender, capacity) VALUES ($1, 'Route House', 'mixed', 1) RETURNING id`, [ids.tenantA])).rows[0].id as string;
    const inactiveHouse = (await q(`INSERT INTO boarding_houses (tenant_id, name, gender, capacity, active) VALUES ($1, 'Route Closed', 'mixed', 3, false) RETURNING id`, [ids.tenantA])).rows[0].id as string;
    const a = await learner("LR-001");
    const b = await learner("LR-002");
    const gone = await learner("LR-003");
    await q(`UPDATE learners SET active = false, archived_at = now() WHERE id = $1`, [gone]);

    const create = (token: string, body: Record<string, unknown>) => post("/boarding/allocations", token, body);
    const ok = await create(adminToken, { house_id: h, learner_id: a, bed_label: "  A1  ", academic_year_id: y.cur, notes: "first" });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json()).toEqual({
      allocation: {
        id: expect.any(String),
        house_id: h,
        learner_id: a,
        academic_year_id: y.cur,
        bed_label: "A1",
        allocated_at: expect.stringMatching(/^\d{4}-\d{2}-\d{2}T/),
        status: "active",
        notes: "first",
        vacated_at: null,
      },
    });
    const dup = await create(adminToken, { house_id: h, learner_id: a, bed_label: "A2" });
    expect(dup.statusCode).toBe(409);
    expect(dup.body).toMatch(/Learner already has an active boarding allocation/);
    const full = await create(adminToken, { house_id: h, learner_id: b, bed_label: "A2" });
    expect(full.statusCode).toBe(409);
    expect(full.body).toMatch(/Boarding house is at full capacity/);
    const closed = await create(adminToken, { house_id: inactiveHouse, learner_id: b, bed_label: "A2" });
    expect(closed.statusCode).toBe(404);
    expect(closed.body).toMatch(/Active boarding house not found/);
    const archivedLearner = await create(adminToken, { house_id: house.tsavo, learner_id: gone, bed_label: "A2" });
    expect(archivedLearner.statusCode).toBe(404);
    expect(archivedLearner.body).toMatch(/Active learner not found/);
    expect((await create(adminToken, { house_id: h, learner_id: b })).statusCode).toBe(400);
    expect((await create(teacherToken, { house_id: house.tsavo, learner_id: b, bed_label: "B1" })).statusCode).toBe(403);
    const ev = await q(`SELECT detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'boarding.allocation.created' AND detail->>'learnerId' = $2`, [ids.tenantA, a]);
    expect(ev.rows).toHaveLength(1);
    expect(ev.rows[0].detail).toMatchObject({ houseId: h, learnerId: a, allocationId: ok.json().allocation.id });
    expect((await q(`SELECT academic_year_id, notes FROM boarding_allocations WHERE learner_id = $1`, [a])).rows[0]).toEqual({ academic_year_id: y.cur, notes: "first" });
  });

  // ------------------------------------------------------------------ timing (measured on demand)

  it("refuses, before anything is kept, a file that would make more than 2,000 changes", async () => {
    const T = ids.tenantA;
    const N = 401; // 401 learners x 5 writes (details, class, bus, activity, house) = 2,005
    await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) SELECT $1, 'CAP-' || lpad(g::text, 4, '0'), 'Cap ' || g, 'female' FROM generate_series(1, $2::int) g`, [T, N]);
    await q(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, 'Cap Class')`, [T, y.cur]);
    const capRoute = (await q(`INSERT INTO transport_routes (tenant_id, name) VALUES ($1, 'Cap Route') RETURNING id`, [T])).rows[0].id as string;
    await q(`INSERT INTO route_stops (tenant_id, route_id, name, sequence) VALUES ($1, $2, 'Cap Stop', 1)`, [T, capRoute]);
    await q(`INSERT INTO activities (tenant_id, name, category) VALUES ($1, 'Cap Club', 'club')`, [T]);
    await q(`INSERT INTO boarding_houses (tenant_id, name, gender, capacity) VALUES ($1, 'Cap House', 'mixed', $2)`, [T, N]);
    const batchesBefore = Number((await q(`SELECT count(*)::int AS n FROM import_batches WHERE tenant_id = $1`, [T])).rows[0].n);
    const row = (i: number): string => {
      const n = String(i).padStart(4, "0");
      return `CAP-${n},Cap Renamed ${n},Cap Class,Cap Route,Cap Stop,Cap Club,Cap House,C${n}`;
    };
    const header = "admission_no,full_name,class,route,stop,activities,house,bed";
    const over = await preview([header, ...Array.from({ length: N }, (_, i) => row(i + 1))].join("\n"));
    expect(over.statusCode, over.body.slice(0, 300)).toBe(400);
    expect(over.body).toContain("would make 2,005 changes");
    expect(over.body).toContain("at most 2,000");
    expect(Number((await q(`SELECT count(*)::int AS n FROM import_batches WHERE tenant_id = $1`, [T])).rows[0].n)).toBe(batchesBefore);
    // Exactly at the limit is accepted.
    const at = await preview([header, ...Array.from({ length: 400 }, (_, i) => row(i + 1))].join("\n"));
    expect(at.statusCode, at.body.slice(0, 300)).toBe(200);
    expect(at.json().preview.error_count).toBe(0);
  }, 120_000);

  it.skipIf(!process.env.LU_TIMING)("measures a file at the 2,000-change limit (400 rows touching every group)", async () => {
    const T = ids.tenantA;
    const N = Number(process.env.LU_ROWS ?? 400);
    await q(`INSERT INTO learners (tenant_id, admission_no, full_name, gender) SELECT $1, 'TM-' || lpad(g::text, 4, '0'), 'Timing ' || g, 'female' FROM generate_series(1, $2::int) g`, [T, N]);
    const tClass = (await q(`INSERT INTO classes (tenant_id, academic_year_id, name) VALUES ($1, $2, 'Timing Class') RETURNING id`, [T, y.cur])).rows[0].id as string;
    const tRoute = (await q(`INSERT INTO transport_routes (tenant_id, name) VALUES ($1, 'Timing Route') RETURNING id`, [T])).rows[0].id as string;
    await q(`INSERT INTO route_stops (tenant_id, route_id, name, sequence) VALUES ($1, $2, 'Timing Stop', 1)`, [T, tRoute]);
    await q(`INSERT INTO activities (tenant_id, name, category) VALUES ($1, 'Timing Club', 'club')`, [T]);
    await q(`INSERT INTO boarding_houses (tenant_id, name, gender, capacity) VALUES ($1, 'Timing House', 'mixed', $2)`, [T, Math.max(N, 1)]);
    expect(tClass).toBeTruthy();
    const rows = Array.from({ length: N }, (_, i) => {
      const n = String(i + 1).padStart(4, "0");
      return `TM-${n},Timing Renamed ${n},"${n} Timing Road, Nairobi",Timing Class,Timing Route,Timing Stop,two way,Timing Club,Timing House,B${n}`;
    });
    const csv = ["admission_no,full_name,home_address,class,route,stop,trip,activities,house,bed", ...rows].join("\n");
    const t0 = Date.now();
    const p = await preview(csv);
    const t1 = Date.now();
    expect(p.statusCode, p.body.slice(0, 500)).toBe(200);
    expect(p.json().preview.error_count, JSON.stringify(p.json().preview.errors.slice(0, 3))).toBe(0);
    const ap = await apply(p.json().preview.import_id);
    const t2 = Date.now();
    expect(ap.statusCode, ap.body.slice(0, 500)).toBe(200);
    expect(ap.json().result).toMatchObject({ learners_changed: N, details_changed: N, class_placed: N, bus_set: N, activities_added: N, houses_allocated: N });
    const line = `[learner-updates timing] preview ${t1 - t0} ms, apply ${t2 - t1} ms for ${N} rows touching every group\n`;
    process.stdout.write(line);
    if (process.env.LU_TIMING_OUT) appendFileSync(process.env.LU_TIMING_OUT, line);
  }, 300_000);
});
