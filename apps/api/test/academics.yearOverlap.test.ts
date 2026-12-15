import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * A school's academic years do not overlap (docs/ACADEMIC-YEARS.md; owner decision of 5 Dec 2026). The rule is checked in
 * code, inside the create's own transaction, behind a per-school advisory lock: there is no database constraint, because
 * a school that already holds overlapping years must keep reading them. Both ends are inclusive days.
 *
 * Nothing edits a year's dates (the only writes are create and set-current), so there is no update route to check;
 * the last test pins that, so whoever adds one has to read the document and apply the rule there too.
 */

type Ctx = Awaited<ReturnType<typeof createTestApp>>;

const OVERLAP_SENTENCE = "The dates overlap another academic year of this school. Two academic years cannot share a day.";
const LABEL_SENTENCE = "An academic year with this label already exists";

describe("academic years may not overlap", () => {
  let ctx: Ctx;
  let ids: FixtureIds;
  let admin: string;

  const post = (body: Record<string, unknown>, key?: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/v1/tenants/${ids.tenantA}/academic-years`,
      headers: { authorization: `Bearer ${admin}`, "x-tenant-id": ids.tenantA, ...(key ? { "idempotency-key": key } : {}) },
      payload: body,
    });
  const get = (path: string) =>
    ctx.app.inject({ method: "GET", url: `/v1/tenants/${ids.tenantA}${path}`, headers: { authorization: `Bearer ${admin}`, "x-tenant-id": ids.tenantA } });
  const yearsOf = async (tenantId: string) =>
    (await ctx.pool.query<{ label: string; starts_on: string; ends_on: string; is_current: boolean }>(
      `SELECT label, to_char(starts_on, 'YYYY-MM-DD') AS starts_on, to_char(ends_on, 'YYYY-MM-DD') AS ends_on, is_current
       FROM academic_years WHERE tenant_id = $1 ORDER BY starts_on`,
      [tenantId],
    )).rows;
  const insertYear = (tenantId: string, label: string, from: string, to: string) =>
    ctx.pool.query(`INSERT INTO academic_years (tenant_id, label, starts_on, ends_on) VALUES ($1, $2, $3, $4)`, [tenantId, label, from, to]);

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    const login = await ctx.app.inject({
      method: "POST",
      url: "/v1/auth/login/email",
      payload: { email: "admin-a@example.com", password: "correct-horse-battery" },
    });
    expect(login.statusCode).toBe(200);
    admin = login.json().token as string;
    // The base year every overlap case below is measured against: 1 Jan to 31 Dec 2030, and current.
    const base = await post({ label: "Base", starts_on: "2030-01-01", ends_on: "2030-12-31", is_current: true });
    expect(base.statusCode, base.body).toBe(201);
  }, 120_000);

  afterAll(async () => {
    await ctx.app.close();
    await ctx.pool.end();
  });

  describe("refused: 409 conflict, and nothing is written", () => {
    const cases: Array<[string, string, string]> = [
      ["starts inside the other year", "2030-06-01", "2031-05-31"],
      ["ends inside the other year", "2029-06-01", "2030-06-30"],
      ["contains the other year", "2029-01-01", "2031-12-31"],
      ["is contained in the other year", "2030-03-01", "2030-04-30"],
      ["has exactly the same dates", "2030-01-01", "2030-12-31"],
      ["is a single day inside the other year", "2030-07-04", "2030-07-04"],
      ["starts on the day the other year ends (both ends count)", "2030-12-31", "2031-12-30"],
      ["ends on the day the other year starts (both ends count)", "2029-01-02", "2030-01-01"],
    ];
    it.each(cases)("a year that %s", async (_name, from, to) => {
      const before = await yearsOf(ids.tenantA);
      const res = await post({ label: `Clash ${from}`, starts_on: from, ends_on: to });
      expect(res.statusCode, res.body).toBe(409);
      expect(res.json().error.code).toBe("conflict");
      expect(res.json().error.message).toBe(OVERLAP_SENTENCE);
      expect(await yearsOf(ids.tenantA)).toEqual(before);
    });

    it("the sentence names nothing: no label, date or id of the other year", async () => {
      const res = await post({ label: "Clash names", starts_on: "2030-02-01", ends_on: "2030-02-28" });
      expect(res.statusCode).toBe(409);
      const text = JSON.stringify(res.json());
      for (const secret of ["Base", "2030-01-01", "2030-12-31", ids.tenantA]) expect(text).not.toContain(secret);
    });

    it("a refused year asked to be current leaves the current year as it was", async () => {
      const res = await post({ label: "Clash current", starts_on: "2030-06-01", ends_on: "2031-05-31", is_current: true });
      expect(res.statusCode).toBe(409);
      const current = (await yearsOf(ids.tenantA)).filter((y) => y.is_current);
      expect(current.map((y) => y.label)).toEqual(["Base"]);
    });

    it("a label already used still answers the label's own 409, whatever the dates", async () => {
      const overlapping = await post({ label: "base", starts_on: "2030-03-01", ends_on: "2030-04-30" });
      expect(overlapping.statusCode).toBe(409);
      expect(overlapping.json().error.message).toBe(LABEL_SENTENCE);
      const apart = await post({ label: " BASE ", starts_on: "2090-01-01", ends_on: "2090-12-31" });
      expect(apart.statusCode).toBe(409);
      expect(apart.json().error.message).toBe(LABEL_SENTENCE);
    });

    it("a malformed or backwards range is still the 400 it was, not a conflict", async () => {
      const backwards = await post({ label: "Backwards", starts_on: "2030-06-01", ends_on: "2030-05-01" });
      expect(backwards.statusCode).toBe(400);
      const impossible = await post({ label: "Impossible", starts_on: "2030-02-30", ends_on: "2030-12-31" });
      expect(impossible.statusCode).toBe(400);
    });
  });

  describe("allowed", () => {
    it("the year that starts the day after another ends, and the one that ends the day before another starts", async () => {
      const next = await post({ label: "After", starts_on: "2031-01-01", ends_on: "2031-12-31" });
      expect(next.statusCode, next.body).toBe(201);
      const previous = await post({ label: "Before", starts_on: "2029-01-01", ends_on: "2029-12-31" });
      expect(previous.statusCode, previous.body).toBe(201);
      // And one that fits exactly between two others.
      await insertYear(ids.tenantA, "Gap left", "2100-01-01", "2100-06-30");
      await insertYear(ids.tenantA, "Gap right", "2100-09-01", "2100-12-31");
      const between = await post({ label: "Between", starts_on: "2100-07-01", ends_on: "2100-08-31" });
      expect(between.statusCode, between.body).toBe(201);
    });

    it("a year of another school never counts, in either direction", async () => {
      await insertYear(ids.tenantB, "B 2050", "2050-01-01", "2050-12-31");
      const same = await post({ label: "A 2050", starts_on: "2050-01-01", ends_on: "2050-12-31" });
      expect(same.statusCode, same.body).toBe(201);
      // A's own new year did not reach B either: B still holds exactly its one year.
      expect((await yearsOf(ids.tenantB)).map((y) => y.label)).toEqual(["B 2050"]);
      // And the rule for A still holds on the same dates.
      const again = await post({ label: "A 2050 again", starts_on: "2050-03-01", ends_on: "2050-04-01" });
      expect(again.statusCode).toBe(409);
    });

    it("a replay of a create that already succeeded is answered again, not refused for overlapping itself", async () => {
      const key = "overlap-replay-0001";
      const first = await post({ label: "Replay", starts_on: "2060-01-01", ends_on: "2060-12-31" }, key);
      expect(first.statusCode, first.body).toBe(201);
      const replay = await post({ label: "Replay", starts_on: "2060-01-01", ends_on: "2060-12-31" }, key);
      expect(replay.statusCode, replay.body).toBe(201);
      expect(replay.headers["idempotent-replayed"]).toBe("true");
      expect(replay.json()).toEqual(first.json());
    });
  });

  describe("a school that already holds overlapping years (made before this rule)", () => {
    it("still reads them all, and only a NEW year is checked, against all of them", async () => {
      await insertYear(ids.tenantA, "Legacy 1", "2070-01-01", "2070-12-31");
      await insertYear(ids.tenantA, "Legacy 2", "2070-06-01", "2071-05-31");
      const list = await get("/academic-years?limit=200");
      expect(list.statusCode).toBe(200);
      const labels = (list.json().academic_years as Array<{ label: string }>).map((y) => y.label);
      expect(labels).toEqual(expect.arrayContaining(["Legacy 1", "Legacy 2"]));
      const one = (list.json().academic_years as Array<{ id: string; label: string }>).find((y) => y.label === "Legacy 2")!;
      expect((await get(`/academic-years/${one.id}`)).statusCode).toBe(200);
      // Making one of them current is not a date change and is not examined.
      const current = await ctx.app.inject({
        method: "POST",
        url: `/v1/tenants/${ids.tenantA}/academic-years/${one.id}/set-current`,
        headers: { authorization: `Bearer ${admin}`, "x-tenant-id": ids.tenantA },
        payload: {},
      });
      expect(current.statusCode, current.body).toBe(200);
      // A new year is refused if it overlaps either of them, accepted next to both.
      expect((await post({ label: "Over legacy 1 only", starts_on: "2070-02-01", ends_on: "2070-03-01" })).statusCode).toBe(409);
      expect((await post({ label: "Over legacy 2 only", starts_on: "2071-03-01", ends_on: "2071-04-01" })).statusCode).toBe(409);
      expect((await post({ label: "After both", starts_on: "2071-06-01", ends_on: "2072-05-31" })).statusCode).toBe(201);
    });
  });

  describe("two creates at once", () => {
    it("overlapping years in a school with no year near them: exactly one wins, the other is refused", async () => {
      const rounds: Array<{ a: [string, string]; b: [string, string] }> = [
        { a: ["2200-01-01", "2200-12-31"], b: ["2200-06-01", "2201-05-31"] },
        { a: ["2300-01-01", "2300-12-31"], b: ["2300-01-01", "2300-12-31"] },
        { a: ["2400-03-01", "2400-04-30"], b: ["2400-01-01", "2400-12-31"] },
      ];
      for (const [i, { a, b }] of rounds.entries()) {
        const [x, y] = await Promise.all([
          post({ label: `Race ${i} A`, starts_on: a[0], ends_on: a[1] }),
          post({ label: `Race ${i} B`, starts_on: b[0], ends_on: b[1] }),
        ]);
        expect([x.statusCode, y.statusCode].sort(), `${x.body} / ${y.body}`).toEqual([201, 409]);
        const refused = x.statusCode === 409 ? x : y;
        expect(refused.json().error.message).toBe(OVERLAP_SENTENCE);
        const made = (await yearsOf(ids.tenantA)).filter((r) => r.label.startsWith(`Race ${i} `));
        expect(made).toHaveLength(1);
      }
    });

    it("six identical-date creates under different labels: one 201, five 409, one row", async () => {
      const results = await Promise.all(
        [0, 1, 2, 3, 4, 5].map((n) => post({ label: `Six ${n}`, starts_on: "2500-01-01", ends_on: "2500-12-31" })),
      );
      expect(results.map((r) => r.statusCode).sort(), results.map((r) => r.body).join(" | ")).toEqual([201, 409, 409, 409, 409, 409]);
      expect((await yearsOf(ids.tenantA)).filter((r) => r.label.startsWith("Six "))).toHaveLength(1);
    });

    it("two creates for non-overlapping years at once both succeed", async () => {
      const [x, y] = await Promise.all([
        post({ label: "Apart A", starts_on: "2600-01-01", ends_on: "2600-12-31" }),
        post({ label: "Apart B", starts_on: "2601-01-01", ends_on: "2601-12-31" }),
      ]);
      expect([x.statusCode, y.statusCode]).toEqual([201, 201]);
    });
  });

  describe("no route changes a year's dates", () => {
    it("PATCH and PUT on a year are not routes (add the overlap rule to one if it is ever added: docs/ACADEMIC-YEARS.md)", async () => {
      const id = (await ctx.pool.query<{ id: string }>(`SELECT id FROM academic_years WHERE tenant_id = $1 AND label = 'Base'`, [ids.tenantA])).rows[0]!.id;
      for (const method of ["PATCH", "PUT"] as const) {
        const res = await ctx.app.inject({
          method,
          url: `/v1/tenants/${ids.tenantA}/academic-years/${id}`,
          headers: { authorization: `Bearer ${admin}`, "x-tenant-id": ids.tenantA },
          payload: { starts_on: "2030-01-02" },
        });
        expect(res.statusCode, `${method} ${res.body}`).toBe(404);
      }
      expect((await yearsOf(ids.tenantA)).find((y) => y.label === "Base")?.starts_on).toBe("2030-01-01");
    });
  });
});
