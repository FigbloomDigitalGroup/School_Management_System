import { randomUUID } from "node:crypto";
import type pg from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "../src/modules/identity/password.js";
import { validateLearnerFields } from "../src/modules/directory/learners.js";
import { parseLearnerCsv } from "../src/modules/imports/learnersCsv.js";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Fee structure slice 1b: the "new admission" tick on a learner (migration 183). It is set on create, edited on update, read back on every
 * learner answer, and accepted by the CSV import as an optional column (yes/no, true/false, 1/0, case-insensitive, blank = no). Billing
 * reads the tick (finance.feeStructure.test.ts); here we prove the learner API and the import carry it.
 */

type Json = Record<string, any>;
const PASSWORD = "correct-horse-battery";

describe("learner new_admission: API, import and the shared validator", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let admin: string;
  let teacher: string;
  let adminB: string;
  let seq = 0;
  const A = () => ids.tenantA;
  const owner = async <T extends pg.QueryResultRow = pg.QueryResultRow>(sql: string, params: unknown[] = []) => (await ctx.pool.query<T>(sql, params)).rows;
  const call = (method: "GET" | "POST" | "PATCH", path: string, payload?: unknown, token = admin, tenant = A()) =>
    ctx.app.inject({
      method,
      url: `/v1/tenants/${tenant}${path}`,
      headers: { authorization: `Bearer ${token}`, "x-tenant-id": tenant },
      ...(payload === undefined ? {} : { payload: payload as Json }),
    });
  const tag = () => `NA${++seq}${randomUUID().slice(0, 4)}`;
  const preview = async (csv: string, token = admin) => call("POST", "/imports/learners/preview", { csv }, token);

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
    const email = `na-admin-b-${randomUUID().slice(0, 6)}@example.com`;
    const uid = (await owner<{ id: string }>(`INSERT INTO users (email, password_hash, full_name, status) VALUES ($1, $2, 'NA Admin B', 'active') RETURNING id`, [email, await hashPassword(PASSWORD)]))[0]!.id;
    await owner(`INSERT INTO school_memberships (user_id, tenant_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-7778')`, [uid, ids.tenantB]);
    adminB = await login({ email, password: PASSWORD });
  }, 180_000);
  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("create: the tick defaults to false, can be set, and is read back from create, get and list", async () => {
    const t = tag();
    const plain = await call("POST", "/learners", { admission_no: `${t}-A`, full_name: "Plain Learner", gender: "female" });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json().learner.new_admission).toBe(false);

    const ticked = await call("POST", "/learners", { admission_no: `${t}-B`, full_name: "Ticked Learner", gender: "male", new_admission: true });
    expect(ticked.statusCode, ticked.body).toBe(201);
    expect(ticked.json().learner.new_admission).toBe(true);
    const id = ticked.json().learner.id as string;

    const got = await call("GET", `/learners/${id}`);
    expect(got.json().learner).toMatchObject({ id, new_admission: true });
    const listed = await call("GET", `/learners?q=${t}&limit=10`);
    const byNo = Object.fromEntries((listed.json().learners as Json[]).map((l) => [l.admission_no, l.new_admission]));
    expect(byNo).toEqual({ [`${t}-A`]: false, [`${t}-B`]: true });
    expect((await owner<{ new_admission: boolean }>(`SELECT new_admission FROM learners WHERE id = $1`, [id]))[0]!.new_admission).toBe(true);
  });

  it("create: a request without the field is still valid, and a non-boolean value is a 400", async () => {
    const t = tag();
    const old = await call("POST", "/learners", { admission_no: `${t}-OLD`, full_name: "Old Client", gender: "female", boarding: true, date_of_birth: "2015-03-04" });
    expect(old.statusCode, old.body).toBe(201);
    expect(old.json().learner).toMatchObject({ boarding: true, new_admission: false, date_of_birth: "2015-03-04" });
    for (const bad of ["yes", 1, null]) {
      const res = await call("POST", "/learners", { admission_no: `${t}-BAD`, full_name: "Bad Flag", gender: "female", new_admission: bad });
      expect(res.statusCode, `${JSON.stringify(bad)} ${res.body}`).toBe(400);
    }
    expect(await owner(`SELECT 1 FROM learners WHERE admission_no = $1`, [`${t}-BAD`])).toHaveLength(0);
  });

  it("update: the tick can be set and cleared, other edits leave it alone, and a closed PATCH body still refuses unknown fields", async () => {
    const t = tag();
    const id = (await call("POST", "/learners", { admission_no: `${t}-U`, full_name: "Update Me", gender: "female" })).json().learner.id as string;
    const on = await call("PATCH", `/learners/${id}`, { new_admission: true });
    expect(on.statusCode, on.body).toBe(200);
    expect(on.json().learner.new_admission).toBe(true);
    const rename = await call("PATCH", `/learners/${id}`, { full_name: "Update Me Too" });
    expect(rename.json().learner).toMatchObject({ full_name: "Update Me Too", new_admission: true });
    const off = await call("PATCH", `/learners/${id}`, { new_admission: false });
    expect(off.json().learner.new_admission).toBe(false);
    expect((await call("PATCH", `/learners/${id}`, { new_admission: "yes" })).statusCode).toBe(400);
    expect((await call("PATCH", `/learners/${id}`, { is_new: true })).statusCode).toBe(400);
    // archive and restore carry the tick in their answers too
    await call("PATCH", `/learners/${id}`, { new_admission: true });
    const archived = await call("POST", `/learners/${id}/archive`, {});
    expect(archived.json().learner).toMatchObject({ active: false, new_admission: true });
    const restored = await call("POST", `/learners/${id}/restore`, {});
    expect(restored.json().learner).toMatchObject({ active: true, new_admission: true });
  });

  it("idempotent replay of a create returns the learner with its tick", async () => {
    const t = tag();
    const key = randomUUID();
    const body = { admission_no: `${t}-I`, full_name: "Replay", gender: "male", new_admission: true };
    const send = () =>
      ctx.app.inject({ method: "POST", url: `/v1/tenants/${A()}/learners`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": A(), "idempotency-key": key }, payload: body });
    const first = await send();
    const second = await send();
    expect(first.statusCode, first.body).toBe(201);
    expect(second.statusCode, second.body).toBe(201);
    expect(second.headers["idempotent-replayed"]).toBe("true");
    expect(second.json().learner).toMatchObject({ id: first.json().learner.id, new_admission: true });
  });

  it("a teacher cannot create or tick a learner, and a second school cannot change this school's learner", async () => {
    const t = tag();
    const id = (await call("POST", "/learners", { admission_no: `${t}-P`, full_name: "Protected", gender: "female" })).json().learner.id as string;
    expect((await call("POST", "/learners", { admission_no: `${t}-T`, full_name: "By Teacher", gender: "female", new_admission: true }, teacher)).statusCode).toBe(403);
    expect((await call("PATCH", `/learners/${id}`, { new_admission: true }, teacher)).statusCode).toBe(403);
    // school B's administrator: wrong tenant in the path (403) and the learner is invisible from their own school (404)
    expect((await call("PATCH", `/learners/${id}`, { new_admission: true }, adminB, A())).statusCode).toBe(403);
    expect((await call("PATCH", `/learners/${id}`, { new_admission: true }, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await call("GET", `/learners/${id}`, undefined, adminB, ids.tenantB)).statusCode).toBe(404);
    expect((await owner<{ new_admission: boolean }>(`SELECT new_admission FROM learners WHERE id = $1`, [id]))[0]!.new_admission).toBe(false);
  });

  describe("CSV import", () => {
    it("accepts yes/no, true/false and 1/0 in any case, and a blank cell as no; applies them", async () => {
      const t = tag();
      const csv = [
        "admission_no,full_name,gender,date_of_birth,boarding,new_admission",
        `${t}-1,Row One,female,2014-01-01,false,yes`,
        `${t}-2,Row Two,male,2013-06-15,true,NO`,
        `${t}-3,Row Three,female,,,True`,
        `${t}-4,Row Four,male,,,0`,
        `${t}-5,Row Five,female,,,`,
        `${t}-6,Row Six,male,,,1`,
        `${t}-7,Row Seven,female,,,  yes  `,
        `${t}-8,Row Eight,male,,,FALSE`,
      ].join("\n");
      const res = await preview(csv);
      expect(res.statusCode, res.body).toBe(200);
      const pv = res.json().preview;
      expect(pv).toMatchObject({ row_count: 8, valid_count: 8, error_count: 0 });
      expect(pv.sample_valid.map((r: Json) => r.new_admission)).toEqual([true, false, true, false, false, true, true, false]);
      const applied = await call("POST", "/imports/learners/apply", { import_id: pv.import_id });
      expect(applied.statusCode, applied.body).toBe(200);
      expect(applied.json().result.created_count).toBe(8);
      const rows = await owner<{ admission_no: string; new_admission: boolean }>(`SELECT admission_no, new_admission FROM learners WHERE admission_no LIKE $1 ORDER BY admission_no`, [`${t}-%`]);
      expect(rows.map((r) => r.new_admission)).toEqual([true, false, true, false, false, true, true, false]);
    });

    it("a file without the column is exactly as before: every learner is not new", async () => {
      const t = tag();
      const res = await preview(["admission_no,full_name,gender", `${t}-1,No Column,female`].join("\n"));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json().preview.sample_valid[0]).toMatchObject({ admission_no: `${t}-1`, new_admission: false });
      const applied = await call("POST", "/imports/learners/apply", { import_id: res.json().preview.import_id });
      expect(applied.statusCode, applied.body).toBe(200);
      expect((await owner<{ new_admission: boolean }>(`SELECT new_admission FROM learners WHERE admission_no = $1`, [`${t}-1`]))[0]!.new_admission).toBe(false);
    });

    it("anything else is a row error that names the column and the line, and the batch cannot be applied", async () => {
      const t = tag();
      const csv = [
        "admission_no,full_name,gender,new_admission",
        `${t}-1,Good Row,female,yes`,
        `${t}-2,Maybe Row,male,maybe`,
        `${t}-3,Two Row,female,2`,
        `${t}-4,Y Row,male,y`,
      ].join("\n");
      const res = await preview(csv);
      expect(res.statusCode, res.body).toBe(200);
      const pv = res.json().preview;
      expect(pv).toMatchObject({ row_count: 4, valid_count: 1, error_count: 3 });
      expect(pv.errors).toEqual([
        { line: 3, message: "new_admission must be true/false, yes/no, or 1/0" },
        { line: 4, message: "new_admission must be true/false, yes/no, or 1/0" },
        { line: 5, message: "new_admission must be true/false, yes/no, or 1/0" },
      ]);
      const applied = await call("POST", "/imports/learners/apply", { import_id: pv.import_id });
      expect(applied.statusCode).toBe(400);
      expect(await owner(`SELECT 1 FROM learners WHERE admission_no LIKE $1`, [`${t}-%`])).toHaveLength(0);
    });

    it("the other columns' errors and a bad new_admission are reported together on one row; a duplicate header is still refused", async () => {
      const t = tag();
      const res = await preview(["admission_no,full_name,gender,boarding,new_admission", `${t}-1,Both Wrong,female,sometimes,perhaps`].join("\n"));
      expect(res.json().preview.errors[0].message).toBe("boarding must be true/false, yes/no, or 1/0; new_admission must be true/false, yes/no, or 1/0");
      const dup = await preview(["admission_no,full_name,gender,new_admission,new_admission", `${t}-2,Dup,female,yes,yes`].join("\n"));
      expect(dup.statusCode).toBe(400);
      expect(dup.body).toContain("duplicate column: new_admission");
    });

    it("a preview stored before the column existed (rows without the field) still applies, as not new", async () => {
      const t = tag();
      const res = await preview(["admission_no,full_name,gender,new_admission", `${t}-1,Old Preview,female,yes`].join("\n"));
      expect(res.statusCode, res.body).toBe(200);
      const importId = res.json().preview.import_id as string;
      await owner(`UPDATE import_batches SET preview_json = jsonb_set(preview_json, '{rows}', (SELECT jsonb_agg(r - 'new_admission') FROM jsonb_array_elements(preview_json->'rows') r)) WHERE id = $1`, [importId]);
      const applied = await call("POST", "/imports/learners/apply", { import_id: importId });
      expect(applied.statusCode, applied.body).toBe(200);
      expect((await owner<{ new_admission: boolean }>(`SELECT new_admission FROM learners WHERE admission_no = $1`, [`${t}-1`]))[0]!.new_admission).toBe(false);
    });

    it("a teacher cannot import and a second school's import never touches this school's learners", async () => {
      const t = tag();
      const csv = ["admission_no,full_name,gender,new_admission", `${t}-1,Other School,female,yes`].join("\n");
      expect((await preview(csv, teacher)).statusCode).toBe(403);
      const res = await call("POST", "/imports/learners/preview", { csv }, adminB, ids.tenantB);
      expect(res.statusCode, res.body).toBe(200);
      const applied = await call("POST", "/imports/learners/apply", { import_id: res.json().preview.import_id }, adminB, ids.tenantB);
      expect(applied.statusCode, applied.body).toBe(200);
      const rows = await owner<{ tenant_id: string; new_admission: boolean }>(`SELECT tenant_id, new_admission FROM learners WHERE admission_no = $1`, [`${t}-1`]);
      expect(rows).toEqual([{ tenant_id: ids.tenantB, new_admission: true }]);
      // school A cannot apply school B's preview
      const second = await preview(csv.replace(`${t}-1`, `${t}-2`), admin);
      expect((await call("POST", "/imports/learners/apply", { import_id: second.json().preview.import_id }, adminB, ids.tenantB)).statusCode).toBe(404);
    });
  });

  describe("shared validator", () => {
    const base = { admission_no: "V1", full_name: "Valid Name", gender: "female" };
    it("reads booleans and yes/no text; blank and missing mean no; anything else is a message", () => {
      expect(validateLearnerFields(base).value?.new_admission).toBe(false);
      expect(validateLearnerFields({ ...base, new_admission: true }).value?.new_admission).toBe(true);
      expect(validateLearnerFields({ ...base, new_admission: false }).value?.new_admission).toBe(false);
      expect(validateLearnerFields({ ...base, new_admission: null }).value?.new_admission).toBe(false);
      expect(validateLearnerFields({ ...base, new_admission: "" }).value?.new_admission).toBe(false);
      expect(validateLearnerFields({ ...base, new_admission: "   " }).value?.new_admission).toBe(false);
      for (const yes of ["yes", "YES", "Yes", "true", "TRUE", "1", " 1 "]) expect(validateLearnerFields({ ...base, new_admission: yes }).value?.new_admission, yes).toBe(true);
      for (const no of ["no", "NO", "false", "False", "0"]) expect(validateLearnerFields({ ...base, new_admission: no }).value?.new_admission, no).toBe(false);
      const bad = validateLearnerFields({ ...base, new_admission: "sometimes" });
      expect(bad.valid).toBe(false);
      expect(bad.messages).toEqual(["new_admission must be true/false, yes/no, or 1/0"]);
    });
    it("the CSV parser keeps the header order flexible and reports the physical line of a bad cell", () => {
      const out = parseLearnerCsv("new_admission,gender,full_name,admission_no\nyes,female,Ann,P1\nmaybe,male,Bob,P2\n", "2030-01-01");
      expect(out.rows).toMatchObject([{ line: 2, admission_no: "P1", new_admission: true }]);
      expect(out.errors).toEqual([{ line: 3, message: "new_admission must be true/false, yes/no, or 1/0" }]);
    });
  });
});
