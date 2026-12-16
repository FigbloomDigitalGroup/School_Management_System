import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createTestApp, type FixtureIds } from "./support.js";

/**
 * Migration 182: the KICD learning areas "Add from KICD" offers, for every level. The expected lists below are typed out by hand from
 * KICD's own published lists (its Lower Primary, Upper Primary, Junior School and Senior School design pages, and its Senior School
 * pathways and subject list), NOT read back from the migration, so a typo or a dropped row in the migration fails here.
 */

const PASSWORD = "correct-horse-battery";

/** level | grade band | pathway ("-" for none) -> titles. Includes the nine rows migration 084 already seeded. */
const EXPECTED: Record<string, string[]> = {
  "pre_primary|PP1-PP2|-": [
    "Language Activities", "Mathematical Activities", "Creative Activities", "Environmental Activities", "Religious Education Activities",
  ],
  "primary|Grade 1-3|-": ["Environmental Activities", "Creative Activities"],
  "primary|Grade 4-6|-": [
    "Science and Technology", "Social Studies", "Agriculture", "Creative Arts", "Arabic", "French", "German", "Mandarin",
  ],
  "primary|Grade 1-6|-": [
    "English", "Kiswahili", "Mathematics", "Christian Religious Education", "Islamic Religious Education", "Hindu Religious Education",
    "Indigenous Language",
  ],
  "junior_secondary|Grade 7-9|-": [
    "English", "Kiswahili", "Mathematics", "Integrated Science", "Social Studies", "Pre-Technical Studies", "Agriculture",
    "Creative Arts and Sports", "Christian Religious Education", "Islamic Religious Education", "Hindu Religious Education",
    "Indigenous Language", "Arabic", "French", "German", "Mandarin",
  ],
  "senior_school|Grade 10-12|-": [
    "English", "Kiswahili", "Core Mathematics", "Essential Mathematics", "Community Service Learning", "Physical Education", "ICT",
  ],
  "senior_school|Grade 10-12|arts_sports": ["Sports and Recreation", "Music and Dance", "Theatre and Film", "Fine Arts"],
  "senior_school|Grade 10-12|social_sciences": [
    "Literature in English", "Indigenous Languages", "Fasihi ya Kiswahili", "Sign Language", "Arabic", "French", "German", "Mandarin Chinese",
    "Christian Religious Education", "Islamic Religious Education", "Hindu Religious Education", "Business Studies",
    "History and Citizenship", "Geography",
  ],
  "senior_school|Grade 10-12|stem": [
    "Biology", "Chemistry", "Physics", "General Science", "Agriculture", "Computer Studies", "Home Science", "Aviation",
    "Building and Construction", "Electricity", "Metalwork", "Power Mechanics", "Woodwork", "Media Technology",
    "Marine and Fisheries Technology",
  ],
};

interface Row {
  code: string; title: string; education_level: string; grade_band: string; pathway: string | null;
  verification_status: string; source_uri: string | null; source_title: string; known_limitations: string | null; tenant_id: string | null;
}

describe("Migration 182: KICD learning areas for every level", () => {
  let ctx: Awaited<ReturnType<typeof createTestApp>>;
  let ids: FixtureIds;
  let adminToken: string;

  beforeAll(async () => {
    ctx = await createTestApp();
    ids = ctx.ids;
    adminToken = (
      await ctx.app.inject({ method: "POST", url: "/v1/auth/login/email", payload: { email: "admin-a@example.com", password: PASSWORD } })
    ).json().token as string;
  }, 120_000);

  afterAll(async () => {
    if (ctx) {
      await ctx.app.close();
      await ctx.pool.end();
    }
  });

  async function admin(method: "GET" | "POST", url: string, payload?: Record<string, unknown>) {
    return ctx.app.inject({
      method,
      url,
      headers: {
        authorization: `Bearer ${adminToken}`,
        "x-tenant-id": ids.tenantA,
        ...(payload ? { "idempotency-key": randomUUID() } : {}),
      },
      ...(payload === undefined ? {} : { payload }),
    });
  }

  async function platformAreas(): Promise<Row[]> {
    const res = await ctx.pool.query<Row>(
      `SELECT code, title, education_level, grade_band, pathway, verification_status, source_uri, source_title, known_limitations, tenant_id
         FROM curriculum_reference_entries WHERE entry_kind = 'learning_area' AND tenant_id IS NULL ORDER BY lower(code)`,
    );
    return res.rows;
  }

  it("offers exactly KICD's learning areas for each level, year band and pathway", async () => {
    const rows = await platformAreas();
    const got: Record<string, string[]> = {};
    for (const r of rows) (got[`${r.education_level}|${r.grade_band}|${r.pathway ?? "-"}`] ??= []).push(r.title);
    const sorted = (m: Record<string, string[]>) => Object.fromEntries(Object.entries(m).sort().map(([k, v]) => [k, [...v].sort()]));
    expect(sorted(got)).toEqual(sorted(EXPECTED));
    expect(rows.length).toBe(Object.values(EXPECTED).reduce((n, t) => n + t.length, 0));
  });

  it("keeps every row honest: unverified, platform-level, sourced, and a code a school's own learning area can carry", async () => {
    const rows = await platformAreas();
    for (const r of rows) {
      expect(r.tenant_id).toBeNull();
      expect(r.verification_status, r.code).toBe("unverified");
      expect(r.code, r.code).toMatch(/^kicd_(pp|pri|js|ss)_[a-z0-9_]+$/);
      // learning_areas_code_len: the school's area takes this code, and the API refuses a code over 32.
      expect(r.code.length, r.code).toBeLessThanOrEqual(32);
      expect(r.source_uri ?? "", r.code).toMatch(/^https:\/\/(kicd\.ac\.ke|nac\.knec\.ac\.ke)\//);
      expect(r.source_title.length, r.code).toBeGreaterThan(0);
      expect(r.known_limitations ?? "", r.code).toMatch(/not seeded/i);
      // A pathway only on Senior School (the learning_areas CHECK), and every Senior School pathway entry has one of the three.
      if (r.pathway !== null) {
        expect(r.education_level, r.code).toBe("senior_school");
        expect(["stem", "social_sciences", "arts_sports"], r.code).toContain(r.pathway);
      }
    }
    // The codes the level prefix promises: the prefix says the level.
    const prefixOf: Record<string, string> = { pre_primary: "kicd_pp_", primary: "kicd_pri_", junior_secondary: "kicd_js_", senior_school: "kicd_ss_" };
    for (const r of rows) expect(r.code.startsWith(prefixOf[r.education_level]!), r.code).toBe(true);
    // Nothing is claimed verified, and the list is still not an "official catalogue" through the API.
    const api = await admin("GET", `/v1/tenants/${ids.tenantA}/curriculum-reference?entryKind=learning_area&limit=200`);
    expect(api.statusCode).toBe(200);
    expect(api.json().official_catalogue).toBe(false);
  });

  it("pages through the API in full, newest rows included", async () => {
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 20; i++) {
      const res = await admin("GET", `/v1/tenants/${ids.tenantA}/curriculum-reference?entryKind=learning_area&limit=50${cursor ? `&cursor=${encodeURIComponent(cursor)}` : ""}`);
      expect(res.statusCode).toBe(200);
      const body = res.json() as { entries: Array<{ code: string; title: string }>; page: { next_cursor: string | null } };
      seen.push(...body.entries.map((e) => e.code));
      cursor = body.page.next_cursor;
      if (!cursor) break;
    }
    expect(cursor).toBeNull();
    expect(new Set(seen).size).toBe(seen.length);
    expect(seen.length).toBe((await platformAreas()).length);
    expect(seen).toContain("kicd_ss_core_math");
    expect(seen).toContain("kicd_js_pre_technical");
  });

  it("every entry can become a school's own learning area and a linked subject, as 'Add from KICD' makes them", async () => {
    const prov = await admin("POST", `/v1/tenants/${ids.tenantA}/curriculum-provenance`, {
      source_kind: "school_configured",
      source_label: "Added from the KICD reference list (Subjects page)",
    });
    expect(prov.statusCode).toBe(201);
    const provenanceId = prov.json().provenance.id as string;
    const rows = await platformAreas();
    const failures: string[] = [];
    const takenCodes = new Set<string>();
    for (const r of rows) {
      // The same body packages/shared/src/api/kicdApi.ts (makeSchoolArea) sends: years from the grade band.
      const nums = (r.grade_band.match(/\d+/g) ?? []).map(Number);
      const min = Math.min(...nums);
      const max = Math.max(...nums);
      const area = await admin("POST", `/v1/tenants/${ids.tenantA}/learning-areas`, {
        provenance_id: provenanceId, code: r.code, name: r.title, education_level: r.education_level,
        min_grade: min, max_grade: max, is_core: true,
        ...(r.pathway ? { pathway: r.pathway } : {}),
      });
      if (area.statusCode !== 201) { failures.push(`${r.code}: area ${area.statusCode} ${area.body.slice(0, 120)}`); continue; }
      // Then the subject the Subjects page makes from it (a short code from the title, made unique) and its link.
      let code = r.title.toUpperCase().replace(/[^A-Z]/g, "").slice(0, 4) || "AREA";
      for (let n = 2; takenCodes.has(code); n++) code = `${code.replace(/-\d+$/, "")}-${n}`;
      takenCodes.add(code);
      const subject = await admin("POST", `/v1/tenants/${ids.tenantA}/subjects`, {
        code, name: r.title, is_core: true, education_level: r.education_level, min_form_level: min, max_form_level: max,
      });
      if (subject.statusCode !== 201) { failures.push(`${r.code}: subject ${subject.statusCode} ${subject.body.slice(0, 120)}`); continue; }
      const link = await ctx.app.inject({
        method: "PUT",
        url: `/v1/tenants/${ids.tenantA}/subjects/${subject.json().subject.id as string}/learning-area`,
        headers: { authorization: `Bearer ${adminToken}`, "x-tenant-id": ids.tenantA, "idempotency-key": randomUUID() },
        payload: { learning_area_id: area.json().learning_area.id as string },
      });
      if (link.statusCode !== 200) failures.push(`${r.code}: link ${link.statusCode} ${link.body.slice(0, 120)}`);
    }
    expect(failures).toEqual([]);
    const made = await ctx.pool.query<{ areas: number; linked: number }>(
      `SELECT (SELECT count(*) FROM learning_areas WHERE tenant_id = $1 AND code LIKE 'kicd\\_%')::int AS areas,
              (SELECT count(*) FROM subjects WHERE tenant_id = $1 AND learning_area_id IS NOT NULL)::int AS linked`,
      [ids.tenantA],
    );
    expect(made.rows[0]).toEqual({ areas: rows.length, linked: rows.length });
  });

  it("can be run again without adding a row or changing one", async () => {
    const before = await platformAreas();
    const sql = readFileSync(new URL("../migrations/182_kicd_official_learning_areas.sql", import.meta.url), "utf8");
    await ctx.pool.query(sql);
    const after = await platformAreas();
    expect(after).toEqual(before);
  });

  it("leaves the rows migrations 079 and 084 seeded exactly as they were", async () => {
    const old = await ctx.pool.query<{ n: number; verified: number }>(
      `SELECT count(*)::int AS n, count(*) FILTER (WHERE verification_status = 'verified')::int AS verified
         FROM curriculum_reference_entries WHERE tenant_id IS NULL AND publication_or_version = 'progressive-reference-2026-11'`,
    );
    expect(old.rows[0]).toEqual({ n: 37, verified: 0 });
    const kept = await ctx.pool.query<{ title: string; grade_band: string }>(
      `SELECT title, grade_band FROM curriculum_reference_entries WHERE code IN ('kicd_pri_math', 'kicd_js_integrated_science', 'kicd_ss_csl') ORDER BY code`,
    );
    expect(kept.rows).toEqual([
      { title: "Integrated Science", grade_band: "Grade 7-9" },
      { title: "Mathematics", grade_band: "Grade 1-6" },
      { title: "Community Service Learning", grade_band: "Grade 10-12" },
    ]);
  });
});
