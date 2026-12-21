import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { MAX_IMPORT_ROWS } from "../src/modules/imports/learnersCsv.js";
import { createTestApp, type FixtureIds } from "./support.js";

const PASSWORD = "correct-horse-battery";
const HEADER = "admission_no,guardian_name,relationship,phone,alt_phone,email,pays_fees";

/** Guardian CSV import (migration 187): preview, apply, matching, and who may do it. */
describe("guardian CSV import", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminToken: string;
  let adminBToken: string;
  let teacherToken: string;
  let parentToken: string;
  let secondAdminToken: string;

  const headers = (token = adminToken, tenantId = ids.tenantA) => ({ authorization: `Bearer ${token}`, "x-tenant-id": tenantId });

  async function login(path: "email" | "login-id", payload: Record<string, string>): Promise<string> {
    return (await ctx.app.inject({ method: "POST", url: `/v1/auth/login/${path}`, payload })).json().token;
  }

  async function addLearner(admission_no: string, full_name = `Learner ${admission_no}`): Promise<string> {
    const r = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/learners`,
      headers: headers(),
      payload: { admission_no, full_name, gender: "female" },
    });
    expect(r.statusCode, r.body).toBe(201);
    return r.json().learner.id as string;
  }

  async function addGuardian(learnerId: string, body: Record<string, unknown>): Promise<{ id: string; linkId: string }> {
    const r = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/guardians`,
      headers: headers(),
      payload: { ...body, learners: [{ learner_id: learnerId, relationship: "mother" }] },
    });
    expect(r.statusCode, r.body).toBe(201);
    return { id: r.json().guardian.id as string, linkId: r.json().guardian.links[0].id as string };
  }

  const preview = (csv: string, token = adminToken) =>
    ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/imports/guardians/preview`, headers: headers(token), payload: { csv } });
  const apply = (importId: string, token = adminToken) =>
    ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/imports/guardians/apply`, headers: headers(token), payload: { import_id: importId } });
  const file = (...lines: string[]) => [HEADER, ...lines].join("\n");

  async function guardiansNamed(name: string): Promise<Array<{ id: string; email: string | null; phone: string | null; links: number; payer: boolean[] }>> {
    const r = await ctx.pool.query(
      `SELECT g.id, g.email, g.phone,
              (SELECT count(*)::int FROM guardian_links l WHERE l.guardian_id = g.id) AS links,
              COALESCE((SELECT array_agg(l.is_primary_payer ORDER BY l.created_at) FROM guardian_links l WHERE l.guardian_id = g.id), '{}') AS payer
         FROM guardians g WHERE g.tenant_id = $1 AND g.full_name = $2 ORDER BY g.created_at`,
      [ids.tenantA, name],
    );
    return r.rows;
  }

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    adminToken = await login("email", { email: "admin-a@example.com", password: PASSWORD });
    teacherToken = await login("login-id", { tenantId: ids.tenantA, loginId: "TC-0001", password: PASSWORD });
    parentToken = await login("login-id", { tenantId: ids.tenantA, loginId: "PT-0001", password: PASSWORD });
    adminBToken = await login("login-id", { tenantId: ids.tenantB, loginId: "TC-0001", password: PASSWORD });

    const hash = await ctx.pool.query<{ password_hash: string }>(`SELECT password_hash FROM users WHERE id = $1`, [ids.adminA]);
    const u2 = await ctx.pool.query<{ id: string }>(
      `INSERT INTO users (email, full_name, password_hash, status) VALUES ('admin-a2-gcsv@example.com', 'Second Admin', $1, 'active') RETURNING id`,
      [hash.rows[0]!.password_hash],
    );
    await ctx.pool.query(`INSERT INTO school_memberships (tenant_id, user_id, role, login_id) VALUES ($1, $2, 'school_admin', 'AD-0099')`, [
      ids.tenantA,
      u2.rows[0]!.id,
    ]);
    secondAdminToken = await login("email", { email: "admin-a2-gcsv@example.com", password: PASSWORD });
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  it("previews and applies: a parent with two children becomes one guardian linked to both", async () => {
    const a = await addLearner("GC-001", "Amani Wanjiru");
    const b = await addLearner("GC-002", "Baraka Wanjiru");
    const c = await addLearner("GC-003", "Chebet Kosgei");

    const csv = file(
      "GC-001,Jane Wanjiru,mother,0712 345 678,,jane@example.com,yes",
      "GC-002,jane  wanjiru,MOTHER,0712345678,,JANE@example.com,yes", // same person: name ignoring case/spaces, same e-mail and same phone digits
      "GC-001,Peter Wanjiru,father,0722000111,,,no",
      "GC-003,Grace Kosgei,guardian,,0733000222,,",
    );
    const p = await preview(csv);
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv).toMatchObject({ row_count: 4, valid_count: 4, error_count: 0, errors_truncated: false, errors: [] });
    expect(pv.summary).toEqual({
      guardians_to_create: 3,
      links_to_create: 4,
      existing_guardians_linked: 0,
      already_linked: 0,
      without_email: 2, // Peter and Grace
      without_any_contact: 0,
    });
    expect(pv.sample_valid.map((r: { outcome: string }) => r.outcome)).toEqual(["create", "link_new", "create", "create"]);
    expect(pv.sample_valid[0]).toMatchObject({ line: 2, admission_no: "GC-001", learner_name: "Amani Wanjiru", guardian_name: "Jane Wanjiru", relationship: "mother", is_primary_payer: true });

    // Nothing is made by a preview.
    expect(await guardiansNamed("Jane Wanjiru")).toHaveLength(0);

    const ap = await apply(pv.import_id);
    expect(ap.statusCode, ap.body).toBe(200);
    expect(ap.json().result).toEqual({ import_id: pv.import_id, guardians_created: 3, links_created: 4, already_linked: 0, replayed: false });

    const jane = await guardiansNamed("Jane Wanjiru");
    expect(jane).toHaveLength(1);
    expect(jane[0]).toMatchObject({ email: "jane@example.com", phone: "0712 345 678", links: 2, payer: [true, true] });
    expect(await guardiansNamed("Peter Wanjiru")).toMatchObject([{ links: 1, payer: [false] }]);
    expect(await guardiansNamed("Grace Kosgei")).toMatchObject([{ phone: null, links: 1 }]);

    // The read side sees them under each learner.
    const list = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/learners/${a}/guardians`, headers: headers() });
    expect(list.statusCode, list.body).toBe(200);
    expect(list.json().items.map((g: { full_name: string }) => g.full_name).sort()).toEqual(["Jane Wanjiru", "Peter Wanjiru"]);
    const listB = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/learners/${b}/guardians`, headers: headers() });
    expect(listB.json().items.map((g: { full_name: string }) => g.full_name)).toEqual(["Jane Wanjiru"]);
    const listC = await ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}/learners/${c}/guardians`, headers: headers() });
    expect(listC.json().items[0]).toMatchObject({ full_name: "Grace Kosgei", relationship: "guardian", alt_phone: "0733000222" });

    // Applying again returns the first answer and changes nothing.
    const again = await apply(pv.import_id);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().result).toEqual({ import_id: pv.import_id, guardians_created: 3, links_created: 4, already_linked: 0, replayed: true });
    expect(await guardiansNamed("Jane Wanjiru")).toHaveLength(1);

    // The batch no longer holds the people's details, and the audit trail carries counts, never names.
    const batch = await ctx.pool.query(`SELECT status, kind, created_count, preview_json::text AS j FROM import_batches WHERE id = $1`, [pv.import_id]);
    expect(batch.rows[0]).toMatchObject({ status: "applied", kind: "guardians_csv", created_count: 3 });
    expect(batch.rows[0].j).not.toMatch(/Jane|jane@|0712/);
    const events = await ctx.pool.query(
      `SELECT event_type, detail::text AS d FROM security_audit_events WHERE tenant_id = $1 AND event_type LIKE 'import.guardians.%' AND detail->>'importId' = $2 ORDER BY occurred_at`,
      [ids.tenantA, pv.import_id],
    );
    expect(events.rows.map((e) => e.event_type)).toEqual(["import.guardians.previewed", "import.guardians.applied"]);
    for (const e of events.rows) expect(e.d).not.toMatch(/Jane|jane@|0712/);

    // The same file again changes nothing: every row is already there.
    const second = await preview(csv);
    expect(second.json().preview.summary).toMatchObject({ guardians_to_create: 0, links_to_create: 0, already_linked: 4, existing_guardians_linked: 0 });
    expect(second.json().preview.sample_valid.every((r: { outcome: string }) => r.outcome === "already_linked")).toBe(true);
    const noop = await apply(second.json().preview.import_id);
    expect(noop.json().result).toMatchObject({ guardians_created: 0, links_created: 0, already_linked: 4 });
    expect(await guardiansNamed("Jane Wanjiru")).toHaveLength(1);
  });

  it("links a guardian already on file instead of making the person twice, and never edits them", async () => {
    const l1 = await addLearner("GC-010");
    await addLearner("GC-011");
    const onFile = await addGuardian(l1, { full_name: "Pat Njeri", phone: "0711 222 333", email: "pat@example.com" });

    const p = await preview(
      file(
        "GC-010,pat njeri,mother,0711222333,0799000000,,yes", // already linked (same digits)
        "GC-011,Pat Njeri,mother,+254 711 222 333,,pat-new@example.com,no", // phone digits differ (+254 prefix): not the same phone; e-mail differs: a NEW person
        "GC-011,PAT NJERI,mother,,,pat@example.com,yes", // same e-mail: the one on file
      ),
    );
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv.error_count, JSON.stringify(pv.errors)).toBe(0);
    expect(pv.sample_valid.map((r: { outcome: string }) => r.outcome)).toEqual(["already_linked", "create", "link_existing"]);
    expect(pv.summary).toMatchObject({ guardians_to_create: 1, links_to_create: 2, existing_guardians_linked: 1, already_linked: 1 });

    expect((await apply(pv.import_id)).statusCode).toBe(200);
    const pats = await guardiansNamed("Pat Njeri");
    expect(pats).toHaveLength(2);
    const old = pats.find((g) => g.id === onFile.id)!;
    expect(old).toMatchObject({ email: "pat@example.com", phone: "0711 222 333", links: 2 }); // got GC-011; contact details untouched
    const fresh = pats.find((g) => g.id !== onFile.id)!;
    expect(fresh).toMatchObject({ email: "pat-new@example.com", links: 1 });
  });

  it("does not merge people on a name alone, and fills a blank from the row that has it", async () => {
    await addLearner("GC-020");
    await addLearner("GC-021");
    await addLearner("GC-022");
    const p = await preview(
      file(
        "GC-020,Mary Achieng,mother,0701000001,,,no",
        "GC-021,Mary Achieng,mother,0701000002,,,no", // same name, nothing in common: a different Mary
        "GC-022,Joyce Otieno,mother,0701000003,,,no",
        "GC-020,Joyce Otieno,mother,0701000003,,joyce@example.com,no", // same Joyce: her e-mail is filled in
      ),
    );
    expect(p.json().preview.error_count, p.body).toBe(0);
    expect(p.json().preview.summary).toMatchObject({ guardians_to_create: 3, links_to_create: 4 });
    expect((await apply(p.json().preview.import_id)).statusCode).toBe(200);
    expect(await guardiansNamed("Mary Achieng")).toHaveLength(2);
    const joyce = await guardiansNamed("Joyce Otieno");
    expect(joyce).toHaveLength(1);
    expect(joyce[0]).toMatchObject({ email: "joyce@example.com", links: 2 });
  });

  it("matches a guardian given by name only to the same name already linked to that learner, so the same file can be run twice", async () => {
    await addLearner("GC-025");
    await addLearner("GC-026");
    const csv = file("GC-025,Name Only,guardian,,,,no");
    const first = await preview(csv);
    expect(first.json().preview.summary).toMatchObject({ guardians_to_create: 1, links_to_create: 1, without_any_contact: 1 });
    expect((await apply(first.json().preview.import_id)).json().result).toMatchObject({ guardians_created: 1, links_created: 1 });

    const again = await preview(csv);
    expect(again.json().preview.summary).toMatchObject({ guardians_to_create: 0, links_to_create: 0, already_linked: 1 });
    expect(again.json().preview.sample_valid[0].outcome).toBe("already_linked");
    expect((await apply(again.json().preview.import_id)).json().result).toMatchObject({ guardians_created: 0, links_created: 0, already_linked: 1 });
    expect(await guardiansNamed("Name Only")).toHaveLength(1);

    // For another learner the same name is a new person (nothing says it is the same one); twice for one learner in a file is a mistake.
    const other = await preview(file("GC-026,Name Only,guardian,,,,no", "GC-026,name  only,guardian,,,,no"));
    expect(other.json().preview.errors).toEqual([{ line: 3, message: "Name Only is already listed for learner GC-026 on line 2" }]);
    const alone = await preview(file("GC-026,Name Only,guardian,,,,no"));
    expect(alone.json().preview.summary).toMatchObject({ guardians_to_create: 1, links_to_create: 1 });
  });

  it("names every problem by its line and refuses to apply a file with any", async () => {
    await addLearner("GC-030");
    const archivedId = await addLearner("GC-031");
    expect(
      (await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/learners/${archivedId}/archive`, headers: headers() })).statusCode,
    ).toBe(200);

    const p = await preview(
      file(
        "GC-030,Fine Parent,mother,0700000030,,fine@example.com,no", // 2: fine
        "NOPE-1,Lost Parent,mother,0700000031,,,no", // 3: no such learner
        "GC-031,Archived Parent,father,0700000032,,,no", // 4: archived learner
        "GC-030,Odd Relation,aunt,0700000033,,,no", // 5: relationship
        "GC-030,Bad Phone,mother,call me,,,no", // 6: phone
        "GC-030,Bad Mail,mother,,,not-an-address,no", // 7: e-mail
        "GC-030,Bad Flag,mother,0700000034,,,maybe", // 8: pays_fees
        "GC-030,=SUM(A1),mother,0700000035,,,no", // 9: formula
        ",Nameless Learner,mother,0700000036,,,no", // 10: no admission_no
        "GC-030,,mother,0700000037,,,no", // 11: no name
        "GC-030,Short Row,mother", // 12: columns
        "GC-030,Fine Parent,mother,0700000030,,fine@example.com,no", // 13: same guardian twice for one learner
      ),
    );
    expect(p.statusCode, p.body).toBe(200);
    const pv = p.json().preview;
    expect(pv.row_count).toBe(12);
    expect(pv.error_count).toBe(11);
    expect(pv.valid_count).toBe(1);
    const byLine = new Map<number, string>(pv.errors.map((e: { line: number; message: string }) => [e.line, e.message]));
    expect(byLine.get(3)).toMatch(/no learner with admission_no NOPE-1/);
    expect(byLine.get(4)).toMatch(/GC-031 is archived/);
    expect(byLine.get(5)).toMatch(/relationship must be mother, father or guardian/);
    expect(byLine.get(6)).toMatch(/phone is not a valid phone number/);
    expect(byLine.get(7)).toMatch(/email is not a valid e-mail address/);
    expect(byLine.get(8)).toMatch(/pays_fees must be/);
    expect(byLine.get(9)).toMatch(/guardian_name cannot start with a formula character/);
    expect(byLine.get(10)).toMatch(/admission_no is required/);
    expect(byLine.get(11)).toMatch(/guardian_name is required/);
    expect(byLine.get(12)).toMatch(/expected 7 columns but found 3/);
    expect(byLine.get(13)).toMatch(/already listed for learner GC-030 on line 2/);

    const refused = await apply(pv.import_id);
    expect(refused.statusCode, refused.body).toBe(400);
    expect(await guardiansNamed("Fine Parent")).toHaveLength(0);
    // A file with problems keeps no rows at all.
    const stored = await ctx.pool.query(`SELECT jsonb_array_length(preview_json->'rows') AS n FROM import_batches WHERE id = $1`, [pv.import_id]);
    expect(stored.rows[0].n).toBe(0);
  });

  it("refuses details that disagree for one person, and a link that was removed earlier", async () => {
    const l1 = await addLearner("GC-040");
    await addLearner("GC-041");
    const g = await addGuardian(l1, { full_name: "Removed Link", phone: "0700000040", email: "removed@example.com" });
    expect(
      (await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/guardians/${g.id}/links/${g.linkId}/archive`, headers: headers() })).statusCode,
    ).toBe(200);

    const p = await preview(
      file(
        "GC-040,Removed Link,mother,0700000040,,removed@example.com,no", // 2: the link was removed on purpose
        "GC-040,Two Faces,mother,0700000050,,two@example.com,no", // 3
        "GC-041,Two Faces,mother,0700000051,,two@example.com,no", // 4: same e-mail, another phone
      ),
    );
    const byLine = new Map<number, string>(p.json().preview.errors.map((e: { line: number; message: string }) => [e.line, e.message]));
    expect(byLine.get(2)).toMatch(/earlier link to learner GC-040 was removed/);
    expect(byLine.get(4)).toMatch(/phone differs from line 3/);
    expect(byLine.has(3)).toBe(false);
  });

  it("refuses to apply when the school's records changed after the preview", async () => {
    const id = await addLearner("GC-050");
    const p = await preview(file("GC-050,Late Change,mother,0700000050,,,no"));
    expect(p.json().preview.error_count).toBe(0);
    expect((await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/learners/${id}/archive`, headers: headers() })).statusCode).toBe(200);
    const ap = await apply(p.json().preview.import_id);
    expect(ap.statusCode, ap.body).toBe(409);
    expect(ap.json().error?.message ?? ap.body).toMatch(/preview the file again/);
    expect(await guardiansNamed("Late Change")).toHaveLength(0);
  });

  it("checks the header and the size of the file", async () => {
    const bad = async (csv: string) => {
      const r = await preview(csv);
      expect(r.statusCode, r.body).toBe(400);
      return r.body;
    };
    expect(await bad("admission_no,guardian_name\nGC-001,X")).toMatch(/missing required column: relationship/);
    expect(await bad("admission_no,guardian_name,relationship,mobile\nGC-001,X,mother,07")).toMatch(/Unsupported CSV header column: mobile/);
    expect(await bad(`${HEADER},phone\nGC-001,X,mother,,,,,`)).toMatch(/duplicate column: phone/);
    expect(await bad(HEADER)).toMatch(/header row and at least one data row/);
    const many = [HEADER, ...Array.from({ length: MAX_IMPORT_ROWS + 1 }, (_, i) => `GC-${i},P ${i},mother,,,,`)].join("\n");
    expect(await bad(many)).toMatch(/maximum row limit/);
  });

  it("is for full administrators who previewed the file, in their own school", async () => {
    await addLearner("GC-060");
    const p = await preview(file("GC-060,Guarded Parent,mother,0700000060,,,no"));
    const importId = p.json().preview.import_id as string;

    expect((await ctx.app.inject({ method: "POST", url: `/v1/tenants/${ids.tenantA}/imports/guardians/preview`, payload: { csv: file("a,b,mother") } })).statusCode).toBe(401);
    for (const token of [teacherToken, parentToken]) {
      expect((await preview(file("GC-060,X,mother"), token)).statusCode).toBe(403);
      expect((await apply(importId, token)).statusCode).toBe(403);
    }
    // another administrator of the same school did not preview it
    expect((await apply(importId, secondAdminToken)).statusCode).toBe(403);
    // another school
    const other = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantB}/imports/guardians/apply`,
      headers: headers(adminBToken, ids.tenantB),
      payload: { import_id: importId },
    });
    expect([403, 404]).toContain(other.statusCode);
    // a learner of this school is not one of that school's
    const crossPreview = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/imports/guardians/preview`,
      headers: headers(adminBToken, ids.tenantB),
      payload: { csv: file("GC-060,X,mother") },
    });
    expect([403, 404]).toContain(crossPreview.statusCode);
    // a learner import's batch is not a guardian import's
    const learnerPreview = await ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/imports/learners/preview`,
      headers: headers(),
      payload: { csv: "admission_no,full_name,gender\nGC-061,Some Learner,female" },
    });
    expect((await apply(learnerPreview.json().preview.import_id)).statusCode).toBe(404);

    expect((await apply(importId)).statusCode).toBe(200);
    expect(await guardiansNamed("Guarded Parent")).toHaveLength(1);
  });
});
