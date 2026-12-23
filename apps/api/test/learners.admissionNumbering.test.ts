import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { formatAdmissionNo, parseLastAdmissionNo, rosterPatternOf } from "../src/modules/directory/admissionNumbering.js";
import { parseLearnerCsv } from "../src/modules/imports/learnersCsv.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Automatic admission numbers (migration 208): a school turns them on with its last number as the example ("KR-1042"), and a learner
 * added without a number (one at a time or in the CSV import) gets the next free one in that format. Off by default: a blank number is
 * refused as before. Each test file's fixture schools are new, so this file owns school A's setting.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";

describe("automatic admission numbers", () => {
  describe("reading the school's example", () => {
    it("takes everything before the trailing digits as the prefix and their count as the padding", () => {
      expect(parseLastAdmissionNo("KR-1042")).toEqual({ prefix: "KR-", digits: 4, last_number: 1042 });
      expect(parseLastAdmissionNo(" 1042 ")).toEqual({ prefix: "", digits: 4, last_number: 1042 });
      expect(parseLastAdmissionNo("KR-0000")).toEqual({ prefix: "KR-", digits: 4, last_number: 0 });
      expect(parseLastAdmissionNo("GDS/2027/015")).toEqual({ prefix: "GDS/2027/", digits: 3, last_number: 15 });
      expect(parseLastAdmissionNo("ADM7")).toEqual({ prefix: "ADM", digits: 1, last_number: 7 });
    });

    it("refuses what cannot be carried on from, in words", () => {
      const refused = (raw: string) => {
        try {
          parseLastAdmissionNo(raw);
        } catch (err) {
          return (err as { statusCode?: number; message: string }).statusCode === 400 ? (err as Error).message : `not a 400: ${String(err)}`;
        }
        return "accepted";
      };
      expect(refused("")).toMatch(/last admission number/);
      expect(refused("KR-")).toMatch(/must end in its number/);
      expect(refused("=KR1")).toMatch(/cannot start with/);
      expect(refused("-12")).toMatch(/cannot start with/);
      expect(refused("KR- 12")).toMatch(/no space/);
      expect(refused("ABCDEFGHIJKLMNOPQ1")).toMatch(/at most 16 characters/);
      expect(refused("KR-1234567890123")).toMatch(/at most 12 digits/);
      expect(refused("K".repeat(30) + "123")).toMatch(/at most 32 characters/);
      expect(refused("KR\u0007-1")).toMatch(/not allowed/);
      expect(refused("KR-999999999999")).toMatch(/too large/);
    });

    it("pads to the school's digits and keeps every digit once a number outgrows them", () => {
      expect(formatAdmissionNo({ prefix: "KR-", digits: 4 }, 43)).toBe("KR-0043");
      expect(formatAdmissionNo({ prefix: "KR-", digits: 4 }, 1043)).toBe("KR-1043");
      expect(formatAdmissionNo({ prefix: "KR-", digits: 4 }, 10000)).toBe("KR-10000");
      expect(formatAdmissionNo({ prefix: "", digits: 1 }, 5)).toBe("5");
    });

    it("finds the roster's own pattern: the prefix most learners share, then the highest number", () => {
      expect(rosterPatternOf([])).toBeNull();
      expect(rosterPatternOf(["Brian", "N/A"])).toBeNull();
      expect(rosterPatternOf(["KR-0007", "KR-1042", "KR-0999", "OLD12", "X-5"])).toEqual({
        prefix: "KR-", digits: 4, highest_number: 1042, highest_admission_no: "KR-1042", learners: 3,
      });
      // a tie on learners goes to the prefix reaching the higher number
      expect(rosterPatternOf(["A-1", "A-2", "B-7", "B-30"])?.highest_admission_no).toBe("B-30");
      expect(rosterPatternOf(["120", "77"])).toMatchObject({ prefix: "", highest_number: 120, digits: 3 });
    });

    it("the CSV parser accepts a blank number (and no column) only when the school numbers automatically", () => {
      const blank = "admission_no,full_name,gender\n,Ann,female\n";
      expect(parseLearnerCsv(blank, "2030-01-01").errors[0]?.message).toMatch(/admission_no is required/);
      expect(parseLearnerCsv(blank, "2030-01-01", { autoAdmission: true }).rows).toEqual([
        expect.objectContaining({ line: 2, admission_no: "", full_name: "Ann" }),
      ]);
      expect(() => parseLearnerCsv("full_name,gender\nAnn,female\n", "2030-01-01")).toThrow(/missing required column: admission_no/);
      expect(parseLearnerCsv("full_name,gender\nAnn,female\n", "2030-01-01", { autoAdmission: true }).rows).toHaveLength(1);
    });
  });

  describe("the API", () => {
    let ctx: Awaited<ReturnType<typeof createTestApp>>;
    let ids: FixtureIds;
    let admin: string;
    let teacher: string;
    let adminB: string;
    const A = () => ids.tenantA;
    const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
    const call = (method: "GET" | "POST" | "PUT" | "PATCH", path: string, payload?: unknown, token = admin, tenant = A()) =>
      ctx.app.inject({
        method,
        url: `/v1/tenants/${tenant}${path}`,
        headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant },
        ...(payload === undefined ? {} : { payload: payload as Json }),
      });
    const setting = async (token = admin, tenant = A()) => {
      const res = await call("GET", "/admission-numbering", undefined, token, tenant);
      expect(res.statusCode, res.body).toBe(200);
      return res.json().numbering as Json;
    };
    const save = (body: Json, token = admin, tenant = A()) => call("PUT", "/admission-numbering", body, token, tenant);
    const add = (body: Json = {}, token = admin) => call("POST", "/learners", { full_name: "Auto Learner", gender: "female", ...body }, token);
    // A prefix of this run's own, so no other learner in the school shares it
    const P = `AN${randomUUID().slice(0, 4).toUpperCase()}-`;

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
      const email = `an-admin-b-${randomUUID().slice(0, 6)}@example.com`;
      const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'AN Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
      await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7779')`, [uid, ids.tenantB]);
      adminB = await login({ email, password: PASSWORD });
    }, 180_000);
    afterAll(async () => {
      await ctx.app.close();
      await ctx.pool.end();
    });

    it("off until set up: the school reads defaults with its roster's pattern, and a learner without a number is refused as before", async () => {
      for (const n of ["0007", "0412", "0398"]) {
        expect((await add({ admission_no: `${P}${n}`, full_name: `Roster ${n}` })).statusCode).toBe(201);
      }
      const before = await setting();
      expect(before).toMatchObject({
        enabled: false, configured: false, prefix: "", digits: 4, next_number: 1, next_admission_no: null, last_admission_no: null, updated_at: null,
      });
      expect(before.roster_pattern).toEqual({ prefix: P, digits: 4, highest_number: 412, highest_admission_no: `${P}0412`, learners: 3 });

      const blank = await add({ admission_no: "" });
      expect(blank.statusCode, blank.body).toBe(400);
      expect(blank.json().error.message).toBe("admission_no is required");
      expect((await add()).statusCode).toBe(400);
      expect(await owner(`SELECT 1 FROM learners WHERE tenant_id = $1 AND full_name = 'Auto Learner'`, [A()])).toHaveLength(0);
    });

    it("turning it on needs the school's last number; a bad example is a 400 that saves nothing", async () => {
      const none = await save({ enabled: true });
      expect(none.statusCode, none.body).toBe(400);
      expect(none.json().error.message).toMatch(/last admission number/);
      for (const bad of ["KR-", "=1", "KR- 5"]) {
        expect((await save({ enabled: true, last_admission_no: bad })).statusCode, bad).toBe(400);
      }
      expect((await save({ enabled: "yes" })).statusCode).toBe(400);
      expect((await save({ enabled: true, last_admission_no: "KR-1", prefix: "KR-" })).statusCode).toBe(400);
      expect(await owner(`SELECT 1 FROM learner_admission_numbering WHERE tenant_id = $1`, [A()])).toHaveLength(0);
    });

    it("only the school administrator changes it; whoever adds learners reads it; another school never sees or changes it", async () => {
      expect((await save({ enabled: true, last_admission_no: "T-1" }, teacher)).statusCode).toBe(403);
      expect((await call("GET", "/admission-numbering", undefined, teacher)).statusCode).toBe(403);
      // school B's administrator, on school A's path
      expect((await save({ enabled: true, last_admission_no: "B-1" }, adminB, A())).statusCode).toBe(403);
      expect((await call("GET", "/admission-numbering", undefined, adminB, A())).statusCode).toBe(403);
      expect(await owner(`SELECT 1 FROM learner_admission_numbering WHERE tenant_id = $1`, [A()])).toHaveLength(0);

      // a teacher holding the People area adds learners, so reads the setting, but still may not change it
      await owner(`INSERT INTO staff_area_grants (tenant_id, user_id, area) VALUES ($1, $2, 'people') ON CONFLICT DO NOTHING`, [A(), ids.teacherA]);
      try {
        expect((await setting(teacher)).enabled).toBe(false);
        expect((await save({ enabled: true, last_admission_no: "T-1" }, teacher)).statusCode).toBe(403);
      } finally {
        await owner(`DELETE FROM staff_area_grants WHERE tenant_id = $1 AND user_id = $2 AND area = 'people'`, [A(), ids.teacherA]);
      }
    });

    it("carries on from the school's last number: KR-0412 makes the next KR-0413, then KR-0414, and records who changed it", async () => {
      const res = await save({ enabled: true, last_admission_no: `${P}0412` });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().numbering).toMatchObject({
        enabled: true, configured: true, prefix: P, digits: 4, next_number: 413, next_admission_no: `${P}0413`, last_admission_no: `${P}0412`,
      });
      expect(res.json().numbering.updated_at).toEqual(expect.any(String));

      const first = await add({ full_name: "First Auto" });
      expect(first.statusCode, first.body).toBe(201);
      expect(first.json().learner).toMatchObject({ admission_no: `${P}0413`, full_name: "First Auto" });
      const second = await add({ admission_no: "   ", full_name: "Second Auto" });
      expect(second.statusCode, second.body).toBe(201);
      expect(second.json().learner.admission_no).toBe(`${P}0414`);
      expect((await setting()).next_admission_no).toBe(`${P}0415`);

      const audit = await owner<{ actor_user_id: string; detail: Json }>(
        `SELECT actor_user_id, detail FROM security_audit_events WHERE tenant_id = $1 AND event_type = 'directory.admission_numbering.updated' ORDER BY occurred_at`,
        [A()],
      );
      expect(audit).toHaveLength(1);
      expect(audit[0]!.actor_user_id).toBe(ids.adminA);
      expect(audit[0]!.detail).toMatchObject({ enabled: true, prefix: P, digits: 4, nextNumber: 413, previous: null });
    });

    it("a number the office types is kept, and the automatic numbers skip it, even once that learner is archived", async () => {
      const typed = await add({ admission_no: `${P}0415`, full_name: "Typed By Hand" });
      expect(typed.statusCode, typed.body).toBe(201);
      expect(typed.json().learner.admission_no).toBe(`${P}0415`);
      // the same number in other capitals is the same number (migration 006)
      const id416 = (await add({ admission_no: `${P.toLowerCase()}0416`, full_name: "Lower Case" })).json().learner.id as string;
      expect((await call("POST", `/learners/${id416}/archive`, {})).statusCode).toBe(200);
      expect((await setting()).next_admission_no).toBe(`${P}0417`);
      expect((await add({ full_name: "After The Typed" })).json().learner.admission_no).toBe(`${P}0417`);
    });

    it("a refused learner takes no number", async () => {
      const before = (await setting()).next_number;
      expect((await add({ gender: "other" })).statusCode).toBe(400);
      expect((await add({ full_name: "" })).statusCode).toBe(400);
      // refused by the learner checks themselves (a spreadsheet formula, a birthday in the future), not the request's shape
      expect((await add({ full_name: "=SUM(A1)" })).statusCode).toBe(400);
      expect((await add({ date_of_birth: "2999-01-01" })).statusCode).toBe(400);
      expect((await setting()).next_number).toBe(before);
    });

    it("learners added at the same moment get different numbers, one after another", async () => {
      const start = (await setting()).next_number as number;
      const results = await Promise.all(Array.from({ length: 6 }, (_, i) => add({ full_name: `Together ${i}` })));
      for (const r of results) expect(r.statusCode, r.body).toBe(201);
      const numbers = results.map((r) => r.json().learner.admission_no as string).sort();
      expect(new Set(numbers).size).toBe(6);
      expect(numbers).toEqual(Array.from({ length: 6 }, (_, i) => formatAdmissionNo({ prefix: P, digits: 4 }, start + i)));
    });

    it("turning it off keeps the format and the counter; turning it back on without an example carries on", async () => {
      const next = (await setting()).next_number as number;
      const off = await save({ enabled: false });
      expect(off.statusCode, off.body).toBe(200);
      expect(off.json().numbering).toMatchObject({ enabled: false, configured: true, prefix: P, next_number: next, next_admission_no: null });
      expect((await add()).statusCode).toBe(400);
      // typing still works while it is off
      expect((await add({ admission_no: `${P}MANUAL`, full_name: "Manual While Off" })).statusCode).toBe(201);
      const on = await save({ enabled: true });
      expect(on.json().numbering).toMatchObject({ enabled: true, next_number: next });
      expect((await add({ full_name: "Back On" })).json().learner.admission_no).toBe(formatAdmissionNo({ prefix: P, digits: 4 }, next));
    });

    it("a number that outgrows its digits keeps every digit", async () => {
      const Q = `${P}X`;
      expect((await save({ enabled: true, last_admission_no: `${Q}99` })).json().numbering.next_admission_no).toBe(`${Q}100`);
      expect((await add({ full_name: "Hundred" })).json().learner.admission_no).toBe(`${Q}100`);
      // a plain number with no prefix
      const plainStart = 900_000 + Math.floor(Math.random() * 90_000);
      expect((await save({ enabled: true, last_admission_no: String(plainStart) })).json().numbering).toMatchObject({ prefix: "", next_number: plainStart + 1 });
      expect((await add({ full_name: "Plain Number" })).json().learner.admission_no).toBe(String(plainStart + 1));
    });

    it("another school's setting is its own", async () => {
      const b = await setting(adminB, ids.tenantB);
      expect(b).toMatchObject({ enabled: false, configured: false });
      const blankB = await call("POST", "/learners", { full_name: "B Learner", gender: "male" }, adminB, ids.tenantB);
      expect(blankB.statusCode).toBe(400);
    });

    describe("CSV import", () => {
      const preview = (csv: string) => call("POST", "/imports/learners/preview", { csv });
      const apply = (importId: string) => call("POST", "/imports/learners/apply", { import_id: importId });

      it("rows left blank get the next numbers in file order, never one the file itself gives; the result says which", async () => {
        const R = `${P}C`;
        expect((await save({ enabled: true, last_admission_no: `${R}0010` })).statusCode).toBe(200);
        const csv = [
          "admission_no,full_name,gender",
          ",Csv One,female",
          `${R}0012,Csv Typed,male`,
          ",Csv Two,male",
          ",Csv Three,female",
        ].join("\n");
        const pv = await preview(csv);
        expect(pv.statusCode, pv.body).toBe(200);
        expect(pv.json().preview).toMatchObject({ valid_count: 4, error_count: 0, auto_numbered_count: 3 });
        expect(pv.json().preview.sample_valid[0]).toMatchObject({ line: 2, admission_no: "" });

        const applied = await apply(pv.json().preview.import_id);
        expect(applied.statusCode, applied.body).toBe(200);
        const result = applied.json().result;
        expect(result.created_count).toBe(4);
        expect((result.learners as Json[]).map((l) => [l.line, l.admission_no])).toEqual([
          [2, `${R}0011`],
          [3, `${R}0012`],
          [4, `${R}0013`],
          [5, `${R}0014`],
        ]);
        for (const l of result.learners as Json[]) {
          const row = await owner<{ admission_no: string }>(`SELECT admission_no FROM learners WHERE id = $1 AND tenant_id = $2`, [l.id, A()]);
          expect(row[0]!.admission_no).toBe(l.admission_no);
        }
        expect((await setting()).next_admission_no).toBe(`${R}0015`);
        // applying again replays the counts, without a second set of learners
        const again = await apply(pv.json().preview.import_id);
        expect(again.json().result).toMatchObject({ created_count: 4, replayed: true });
        expect(await owner(`SELECT 1 FROM learners WHERE tenant_id = $1 AND full_name LIKE 'Csv %'`, [A()])).toHaveLength(4);
      });

      it("a file with no admission_no column at all is fine while it is on", async () => {
        const pv = await preview("full_name,gender\nNo Column One,female\nNo Column Two,male\n");
        expect(pv.statusCode, pv.body).toBe(200);
        expect(pv.json().preview).toMatchObject({ valid_count: 2, auto_numbered_count: 2 });
        const applied = await apply(pv.json().preview.import_id);
        expect(applied.statusCode, applied.body).toBe(200);
        expect(applied.json().result.learners).toHaveLength(2);
      });

      it("turned off after the file was checked: the apply is refused and makes no one", async () => {
        const pv = await preview("admission_no,full_name,gender\n,Late Off,female\n");
        expect(pv.json().preview.auto_numbered_count).toBe(1);
        const next = (await setting()).next_number;
        expect((await save({ enabled: false })).statusCode).toBe(200);
        const applied = await apply(pv.json().preview.import_id);
        expect(applied.statusCode, applied.body).toBe(400);
        expect(applied.json().error.message).toMatch(/turned off after this file was checked/);
        expect(await owner(`SELECT 1 FROM learners WHERE tenant_id = $1 AND full_name = 'Late Off'`, [A()])).toHaveLength(0);
        expect((await setting()).next_number).toBe(next);
      });

      it("while it is off a blank number is a row error, and a file where every row has a number is unchanged", async () => {
        const pv = await preview("admission_no,full_name,gender\n,Off Blank,female\n");
        expect(pv.statusCode, pv.body).toBe(200);
        expect(pv.json().preview).toMatchObject({ valid_count: 0, error_count: 1, auto_numbered_count: 0 });
        expect(pv.json().preview.errors[0].message).toMatch(/admission_no is required/);

        const full = await preview(`admission_no,full_name,gender\n${P}FULL1,Full Row,female\n`);
        expect(full.json().preview).toMatchObject({ valid_count: 1, auto_numbered_count: 0 });
        const applied = await apply(full.json().preview.import_id);
        expect(applied.statusCode, applied.body).toBe(200);
        expect(applied.json().result.learners).toEqual([{ line: 2, id: expect.any(String), admission_no: `${P}FULL1` }]);
      });
    });
  });
});
