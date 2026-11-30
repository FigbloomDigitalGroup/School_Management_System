import { randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * W1.10c: clearing a competency rating back to "unrated" (migration 134, apps/api/docs/COMPETENCY-RATINGS.md).
 * A rating is never deleted: the row is kept with cleared_at, every reader skips it, rating again revives the same row.
 */
describe("Competency rating: clear (W1.10c)", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminToken: string;
  let teacherToken: string;
  let termId: string;
  let classId: string;
  let learnerId: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    adminToken = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/email",
        payload: { email: "admin-a@example.com", password: "correct-horse-battery" },
      })
    ).json().token;
    teacherToken = (
      await ctx.app.inject({
        method: "POST",
        url: "/v1/auth/login/login-id",
        payload: { tenantId: ids.tenantA, loginId: "TC-0001", password: "correct-horse-battery" },
      })
    ).json().token;

    const year = await admin("POST", `/v1/tenants/${ids.tenantA}/academic-years`, {
      label: "Clear Year",
      starts_on: "2020-01-01",
      ends_on: "2035-12-31",
    });
    const yearId = year.json().academic_year.id as string;
    const term = await admin("POST", `/v1/tenants/${ids.tenantA}/academic-terms`, {
      academic_year_id: yearId,
      index: 1,
      label: "T1",
      starts_on: "2020-01-01",
      ends_on: "2035-12-31",
    });
    termId = term.json().term.id as string;
    const klass = await admin("POST", `/v1/tenants/${ids.tenantA}/classes`, {
      academic_year_id: yearId,
      name: "Clear Grade 4",
      form_level: 4,
      education_level: "primary",
    });
    classId = klass.json().school_class.id as string;
    const learner = await admin("POST", `/v1/tenants/${ids.tenantA}/learners`, {
      admission_no: "CLR-001",
      full_name: "Clear Learner",
      gender: "female",
    });
    learnerId = learner.json().learner.id as string;
    await admin("POST", `/v1/tenants/${ids.tenantA}/class-memberships`, { learner_id: learnerId, class_id: classId });
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  async function call(
    token: string,
    method: "GET" | "POST" | "DELETE",
    url: string,
    payload?: Record<string, unknown>,
    tenantId: string = ids.tenantA,
  ) {
    return ctx.app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${token}`,
        "x-tenant-id": tenantId,
        ...(payload ? { "idempotency-key": randomUUID() } : {}),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  }
  const admin = (method: "GET" | "POST" | "DELETE", url: string, payload?: Record<string, unknown>) =>
    call(adminToken, method, url, payload);

  const T = () => `/v1/tenants/${ids.tenantA}`;
  const rate = (item: string, level: string, rowVersion?: number, kind: "competency" | "value" = "competency") =>
    admin("POST", `${T()}/competency-ratings`, {
      term_id: termId,
      learner_id: learnerId,
      kind,
      item,
      level_code: level,
      ...(rowVersion === undefined ? {} : { row_version: rowVersion }),
    });
  const listed = async (): Promise<Array<{ id: string; item: string; level_code: string; row_version: number }>> =>
    (await admin("GET", `${T()}/competency-ratings?termId=${termId}&learnerId=${learnerId}`)).json().ratings;
  const dbRow = async (id: string) =>
    (
      await ctx.pool.query<{
        level_code: string;
        row_version: number;
        cleared_at: Date | null;
        cleared_by: string | null;
      }>(`SELECT level_code, row_version, cleared_at, cleared_by FROM learner_competency_ratings WHERE id = $1`, [id])
    ).rows[0]!;

  it("clears a rating: 200, gone from the list, row and level kept, version moves on, audited", async () => {
    const created = await rate("communication", "EE");
    expect(created.statusCode).toBe(201);
    const id = created.json().rating.id as string;
    expect((await listed()).map((r) => r.item)).toContain("communication");

    const cleared = await admin("DELETE", `${T()}/competency-ratings/${id}`);
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toEqual({ cleared: true });

    expect((await listed()).map((r) => r.item)).not.toContain("communication");
    const row = await dbRow(id);
    expect(row.level_code).toBe("EE"); // nothing is lost
    expect(row.cleared_at).not.toBeNull();
    expect(row.cleared_by).toBe(ids.adminA);
    expect(row.row_version).toBe(2);

    const audit = await ctx.pool.query<{ detail: Record<string, unknown> }>(
      `SELECT detail FROM security_audit_events WHERE event_type = 'academics.competency.cleared' AND tenant_id = $1`,
      [ids.tenantA],
    );
    expect(audit.rows).toHaveLength(1);
    expect(audit.rows[0]!.detail).toMatchObject({ ratingId: id, item: "communication", fromRowVersion: 1, toRowVersion: 2 });
    expect(JSON.stringify(audit.rows[0]!.detail)).not.toContain("EE"); // the level is not copied into the log
  });

  it("clearing again is a no-op (idempotent): 200 with cleared false and the version does not move", async () => {
    const created = await rate("respect", "ME", undefined, "value");
    const id = created.json().rating.id as string;
    const firstClear = await admin("DELETE", `${T()}/competency-ratings/${id}`);
    expect(firstClear.statusCode).toBe(200);
    expect(firstClear.json()).toEqual({ cleared: true });
    const first = await dbRow(id);
    const secondClear = await admin("DELETE", `${T()}/competency-ratings/${id}`);
    expect(secondClear.statusCode).toBe(200);
    expect(secondClear.json()).toEqual({ cleared: false });
    const second = await dbRow(id);
    expect(second.row_version).toBe(first.row_version);
    expect(second.cleared_at).toEqual(first.cleared_at);
    const events = await ctx.pool.query(
      `SELECT 1 FROM security_audit_events
        WHERE event_type = 'academics.competency.cleared' AND detail->>'ratingId' = $1`,
      [id],
    );
    expect(events.rowCount).toBe(1);
  });

  it("rating a cleared item again makes a new current rating (201) on the same row and keeps the history", async () => {
    const created = await rate("creativity", "BE");
    const id = created.json().rating.id as string;
    await admin("DELETE", `${T()}/competency-ratings/${id}`);

    // The list no longer shows the row, so the client has no row_version to send: none is needed.
    const again = await rate("creativity", "AE");
    expect(again.statusCode).toBe(201);
    expect(again.json().outcome).toBe("created");
    expect(again.json().rating.id).toBe(id);
    expect(again.json().rating.level_code).toBe("AE");
    expect(again.json().rating.row_version).toBe(3);

    const row = await dbRow(id);
    expect(row.cleared_at).toBeNull();
    expect(row.cleared_by).toBeNull();
    expect((await listed()).find((r) => r.item === "creativity")?.level_code).toBe("AE");

    const revisions = await ctx.pool.query<{ previous_level_code: string; new_level_code: string; resulting_row_version: number }>(
      `SELECT previous_level_code, new_level_code, resulting_row_version
         FROM learner_competency_rating_revisions WHERE rating_id = $1`,
      [id],
    );
    expect(revisions.rows).toEqual([{ previous_level_code: "BE", new_level_code: "AE", resulting_row_version: 3 }]);

    // And it can be changed and cleared again like any other rating.
    expect((await rate("creativity", "ME", 3)).statusCode).toBe(200);
    expect((await admin("DELETE", `${T()}/competency-ratings/${id}`)).statusCode).toBe(200);
  });

  it("a stale row_version is refused (409), on a clear and on rating a cleared item", async () => {
    const created = await rate("critical_thinking", "ME");
    const id = created.json().rating.id as string;
    expect((await admin("DELETE", `${T()}/competency-ratings/${id}?row_version=5`)).statusCode).toBe(409);
    expect((await listed()).map((r) => r.item)).toContain("critical_thinking");

    expect((await admin("DELETE", `${T()}/competency-ratings/${id}?row_version=1`)).statusCode).toBe(200);
    // someone holding the old version (1) cannot overwrite the clear: the cleared row is at version 2
    expect((await rate("critical_thinking", "AE", 7)).statusCode).toBe(409);
    expect((await rate("critical_thinking", "AE", 2)).statusCode).toBe(201);
  });

  it("refuses a bad ratingId or row_version (400) and an unknown rating (404)", async () => {
    expect((await admin("DELETE", `${T()}/competency-ratings/not-a-uuid`)).statusCode).toBe(400);
    const created = await rate("learning_to_learn", "ME");
    const id = created.json().rating.id as string;
    for (const bad of ["abc", "0", "-1", "1.5", ""]) {
      expect((await admin("DELETE", `${T()}/competency-ratings/${id}?row_version=${bad}`)).statusCode).toBe(400);
    }
    expect((await admin("DELETE", `${T()}/competency-ratings/${randomUUID()}`)).statusCode).toBe(404);
    expect((await dbRow(id)).cleared_at).toBeNull();
  });

  it("needs resource.academics.write: a teacher is refused (403) and nothing changes", async () => {
    const created = await rate("digital_literacy", "ME");
    const id = created.json().rating.id as string;
    const res = await call(teacherToken, "DELETE", `${T()}/competency-ratings/${id}`);
    expect(res.statusCode).toBe(403);
    expect((await dbRow(id)).cleared_at).toBeNull();
  });

  it("is school-scoped: an admin of another school cannot clear it", async () => {
    const created = await rate("self_efficacy", "ME");
    const id = created.json().rating.id as string;
    // admin A is not a member of school B
    const crossPath = await call(adminToken, "DELETE", `/v1/tenants/${ids.tenantB}/competency-ratings/${id}`, undefined, ids.tenantB);
    expect([403, 404]).toContain(crossPath.statusCode);
    expect((await dbRow(id)).cleared_at).toBeNull();
  });

  it("a cleared rating leaves the next report card, but a card already published keeps what it was published with", async () => {
    const created = await rate("citizenship", "EE");
    const id = created.json().rating.id as string;

    const before = await admin("POST", `${T()}/report-cards`, { term_id: termId, class_id: classId });
    expect(before.statusCode).toBe(201);
    const inBefore = (before.json().report_card.figures.competencies.learners as Array<{ ratings: Array<{ item: string }> }>)
      .flatMap((l) => l.ratings.map((r) => r.item));
    expect(inBefore).toContain("citizenship");

    expect((await admin("DELETE", `${T()}/competency-ratings/${id}`)).statusCode).toBe(200);

    // the published card is a snapshot: clearing the live rating does not change it
    const stored = await ctx.pool.query<{ figures: { competencies: { learners: Array<{ ratings: Array<{ item: string }> }> } } }>(
      `SELECT figures FROM report_card_publications WHERE id = $1`,
      [before.json().report_card.id],
    );
    expect(stored.rows[0]!.figures.competencies.learners.flatMap((l) => l.ratings.map((r) => r.item))).toContain("citizenship");

    // the next card does not carry it
    const after = await admin("POST", `${T()}/report-cards`, { term_id: termId, class_id: classId });
    expect(after.statusCode).toBe(201);
    const inAfter = (after.json().report_card.figures.competencies.learners as Array<{ ratings: Array<{ item: string }> }>)
      .flatMap((l) => l.ratings.map((r) => r.item));
    expect(inAfter).not.toContain("citizenship");
  });

  it("the academics summary does not count a cleared rating", async () => {
    const created = await rate("communication", "BE"); // revives the first test's cleared row
    const id = created.json().rating.id as string;
    const count = async () => {
      const res = await admin("GET", `${T()}/reports/academics-summary`);
      expect(res.statusCode).toBe(200);
      return JSON.stringify(res.json());
    };
    const live = await ctx.pool.query<{ n: number }>(
      `SELECT count(*)::int AS n FROM learner_competency_ratings WHERE tenant_id = $1 AND cleared_at IS NULL`,
      [ids.tenantA],
    );
    expect(await count()).toContain(`"competency_ratings":${live.rows[0]!.n}`);
    await admin("DELETE", `${T()}/competency-ratings/${id}`);
    expect(await count()).toContain(`"competency_ratings":${live.rows[0]!.n - 1}`);
  });
});
