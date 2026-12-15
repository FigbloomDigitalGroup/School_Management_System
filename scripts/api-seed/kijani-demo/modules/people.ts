import { demoPhone, type Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * People: the teaching staff and subjects a real K-12 school has beyond the three subjects per class the first copy brought
 * (all taught by one teacher), and a parent or guardian for every learner. Additive: existing staff, subjects, assignments
 * and guardians are never touched.
 */

/** Subjects a band of the school teaches besides the ones already there (CBE learning areas). education_level + form range pick the classes. */
type Band = "pre_primary" | "primary_lower" | "primary_upper" | "junior_secondary" | "senior_school";
const BAND: Record<Band, { education_level: "pre_primary" | "primary" | "junior_secondary" | "senior_school"; min: number; max: number }> = {
  pre_primary: { education_level: "pre_primary", min: 1, max: 2 },
  primary_lower: { education_level: "primary", min: 1, max: 3 },
  primary_upper: { education_level: "primary", min: 4, max: 6 },
  junior_secondary: { education_level: "junior_secondary", min: 7, max: 9 },
  senior_school: { education_level: "senior_school", min: 10, max: 12 },
};

/** [code, name, band, teacher]. `teacher` is a key of TEACHERS. */
const NEW_SUBJECTS: Array<[string, string, Band, string]> = [
  ["PP-REL", "Religious Education Activities", "pre_primary", "religion"],
  ["PP-PCA", "Psychomotor and Creative Activities", "pre_primary", "arts"],
  ["LP-KIS", "Kiswahili Language Activities", "primary_lower", "kiswahili"],
  ["LP-REL", "Religious Education Activities", "primary_lower", "religion"],
  ["LP-MCA", "Movement and Creative Activities", "primary_lower", "arts"],
  ["UP-KIS", "Kiswahili", "primary_upper", "kiswahili"],
  ["UP-SST", "Social Studies", "primary_upper", "humanities"],
  ["UP-CRE", "Christian Religious Education", "primary_upper", "religion"],
  ["UP-AGN", "Agriculture and Nutrition", "primary_upper", "science"],
  ["UP-CAS", "Creative Arts and Sports", "primary_upper", "arts"],
  ["JS-KIS", "Kiswahili", "junior_secondary", "kiswahili"],
  ["JS-SST", "Social Studies", "junior_secondary", "humanities"],
  ["JS-CRE", "Christian Religious Education", "junior_secondary", "religion"],
  ["JS-PTS", "Pre-Technical Studies", "junior_secondary", "technology"],
  ["JS-AGN", "Agriculture and Nutrition", "junior_secondary", "science"],
  ["JS-CAS", "Creative Arts and Sports", "junior_secondary", "arts"],
  ["JS-BST", "Business Studies", "junior_secondary", "technology"],
  ["SS-KIS", "Kiswahili", "senior_school", "kiswahili"],
  ["SS-CHE", "Chemistry", "senior_school", "science"],
  ["SS-BIO", "Biology", "senior_school", "science"],
  ["SS-GEO", "Geography", "senior_school", "humanities"],
  ["SS-HIS", "History and Citizenship", "senior_school", "humanities"],
  ["SS-CRE", "Christian Religious Education", "senior_school", "religion"],
  ["SS-CSC", "Computer Science", "senior_school", "technology"],
  ["SS-BST", "Business Studies", "senior_school", "technology"],
];

/** New teachers. Names are invented; no e-mail (they cannot be invited), a phone that cannot reach a person. */
const TEACHERS: Record<string, { name: string; title: string }> = {
  kiswahili: { name: "Wanjiku Maina", title: "Kiswahili teacher" },
  humanities: { name: "Brian Otieno", title: "Social Studies, History and Geography teacher" },
  religion: { name: "Ann Mutheu", title: "Religious Education teacher" },
  science: { name: "Kevin Cheruiyot", title: "Sciences and Agriculture teacher" },
  arts: { name: "Njeri Kamau", title: "PE and Creative Arts teacher" },
  technology: { name: "Mohamed Hassan", title: "ICT, Business and Technology teacher" },
};

/** Guardian first names, by relationship. Surnames come from the learner (a few mothers keep another surname). */
const MOTHERS = ["Grace", "Mary", "Esther", "Lucy", "Jane", "Ruth", "Faith", "Alice", "Beatrice", "Caroline", "Dorcas", "Eunice", "Florence", "Gladys", "Hannah", "Irene", "Joyce", "Lydia", "Margaret", "Naomi", "Priscilla", "Rose", "Sarah", "Susan", "Winnie", "Agnes", "Damaris", "Judith"];
const FATHERS = ["John", "Peter", "James", "Samuel", "David", "Joseph", "Paul", "Daniel", "George", "Francis", "Stephen", "Patrick", "Moses", "Isaac", "Charles", "Simon", "Michael", "Philip", "Robert", "Anthony", "Benson", "Collins", "Dennis", "Eliud", "Felix", "Geoffrey", "Hezekiah", "Kennedy"];
const OTHER_SURNAMES = ["Wanjiru", "Akinyi", "Chebet", "Njeri", "Atieno", "Wairimu", "Mwende", "Naliaka", "Jepkorir", "Nyokabi", "Wambui", "Adhiambo"];

const surnameOf = (fullName: string): string => String(fullName).trim().split(/\s+/).slice(-1)[0] ?? "";

function bandOfClass(c: Row): Band | null {
  const lvl = c.form_level as number | null;
  switch (c.education_level) {
    case "pre_primary": return "pre_primary";
    case "primary": return lvl !== null && lvl <= 3 ? "primary_lower" : "primary_upper";
    case "junior_secondary": return "junior_secondary";
    case "senior_school": return "senior_school";
    default: return null;
  }
}

const mod: DemoModule = {
  name: "people",
  about: "more subjects and teachers with their teaching assignments; a parent or guardian for every learner",
  async run(ctx) {
    // ---------------------------------------------------------------- subjects
    await ctx.step("subjects", async () => {
      const have = new Set(ctx.subjects.map((s) => s.code as string));
      let made = 0;
      for (const [code, name, band] of NEW_SUBJECTS) {
        if (have.has(code)) continue;
        const b = BAND[band];
        await ctx.client.post("/v1/tenants/{tenantId}/subjects", { ...ctx.t, body: { code, name, education_level: b.education_level, min_form_level: b.min, max_form_level: b.max, is_core: false } });
        made++;
      }
      await ctx.refresh();
      return `${made} added, ${ctx.subjects.length} in all`;
    });

    // ---------------------------------------------------------------- teachers
    const teacherId = new Map<string, string>();
    await ctx.step("teachers", async () => {
      const byName = new Map(ctx.staff.map((s) => [String(s.full_name), s.id as string]));
      let made = 0;
      for (const [key, tch] of Object.entries(TEACHERS)) {
        let id = byName.get(tch.name);
        if (!id) {
          const r = await ctx.client.post("/v1/tenants/{tenantId}/staff", { ...ctx.t, body: { full_name: tch.name, staff_title: tch.title, classification: "teacher", phone: demoPhone("staff", tch.name), email: null } });
          id = r.staff.id;
          made++;
        }
        teacherId.set(key, id!);
      }
      await ctx.refresh();
      return `${made} added, ${ctx.staff.length} staff in all`;
    });

    // ---------------------------------------------------------------- teaching assignments for the new subjects
    await ctx.step("teaching assignments", async () => {
      const subjectByCode = new Map(ctx.subjects.map((s) => [s.code as string, s]));
      const taken = new Set(ctx.assignments.map((a) => `${a.class_id}|${a.subject_id}`));
      const todo: Array<{ classId: string; subjectId: string; staffId: string }> = [];
      for (const cls of ctx.classes) {
        if (ctx.learnersIn(cls.id).length === 0) continue; // an empty class gets no lessons
        const band = bandOfClass(cls);
        if (!band) continue;
        for (const [code, , b, who] of NEW_SUBJECTS) {
          if (b !== band) continue;
          const subj = subjectByCode.get(code);
          const staffId = teacherId.get(who);
          if (!subj || !staffId || taken.has(`${cls.id}|${subj.id}`)) continue;
          todo.push({ classId: cls.id, subjectId: subj.id, staffId });
        }
      }
      const made = await ctx.pool(todo, 4, async (x) => {
        await ctx.client.post("/v1/tenants/{tenantId}/teaching-assignments", { ...ctx.t, body: { staff_member_id: x.staffId, class_id: x.classId, subject_id: x.subjectId } });
      });
      await ctx.refresh();
      return `${made} added of ${todo.length} missing, ${ctx.assignments.length} in all`;
    });

    // ---------------------------------------------------------------- guardians
    await ctx.step("guardians", async () => {
      // Who already has a guardian (the first copy brought one parent with two children).
      const hasGuardian = new Set<string>();
      await ctx.pool(ctx.learners, 4, async (l) => {
        const r = await (ctx.client.get as unknown as (p: string, o: object) => Promise<any>)("/v1/tenants/{tenantId}/learners/{learnerId}/guardians", { path: { tenantId: ctx.tenantId, learnerId: l.id }, tenantId: ctx.tenantId, query: { limit: 5 } });
        if ((r.items ?? []).length > 0) hasGuardian.add(l.id);
      });
      const todo = ctx.learners.filter((l) => !hasGuardian.has(l.id)).sort((a, b) => String(a.admission_no).localeCompare(String(b.admission_no), undefined, { numeric: true }));

      // Brothers and sisters: learners with the same surname share a parent (most of the time, up to three to a parent).
      const bySurname = new Map<string, Row[]>();
      for (const l of todo) { const k = surnameOf(l.full_name).toLowerCase(); bySurname.set(k, [...(bySurname.get(k) ?? []), l]); }
      const families: Row[][] = [];
      for (const group of bySurname.values()) {
        let cur: Row[] = [];
        for (const l of group) {
          const sibling = group.length > 1 && ctx.rnd("sibling", l.id) < 0.75;
          if (sibling && cur.length < 3) cur.push(l);
          else { if (cur.length) families.push(cur); cur = [l]; }
        }
        if (cur.length) families.push(cur);
      }

      let made = 0, links = 0;
      const made1 = await ctx.pool(families, 4, async (kids) => {
        const first = kids[0]!;
        const key = String(first.id);
        const isMother = ctx.rnd("mother", key) < 0.62;
        const rel: "mother" | "father" = isMother ? "mother" : "father";
        const surname = isMother && ctx.rnd("maiden", key) < 0.18 ? ctx.pick(OTHER_SURNAMES, "maiden-name", key) : surnameOf(first.full_name);
        const name = `${ctx.pick(isMother ? MOTHERS : FATHERS, "first", key)} ${surname}`;
        await ctx.client.post("/v1/tenants/{tenantId}/guardians", {
          ...ctx.t,
          body: {
            full_name: name,
            phone: demoPhone("guardian", key),
            alt_phone: ctx.rnd("alt", key) < 0.3 ? demoPhone("guardian-alt", key) : null,
            email: null,
            learners: kids.map((k) => ({ learner_id: k.id, relationship: rel, is_primary_payer: true })),
          },
        });
        made++; links += kids.length;
        // About a third of the families also have the other parent on file (not the payer).
        if (ctx.rnd("second", key) < 0.33) {
          const rel2: "mother" | "father" = isMother ? "father" : "mother";
          const name2 = `${ctx.pick(isMother ? FATHERS : MOTHERS, "first2", key)} ${surnameOf(first.full_name)}`;
          await ctx.client.post("/v1/tenants/{tenantId}/guardians", {
            ...ctx.t,
            body: { full_name: name2, phone: demoPhone("guardian2", key), alt_phone: null, email: null, learners: kids.map((k) => ({ learner_id: k.id, relationship: rel2, is_primary_payer: false })) },
          });
          made++; links += kids.length;
        }
      });
      return `${made} guardian records for ${made1} of ${families.length} families (${links} links); ${hasGuardian.size} learners already had one`;
    });
  },
};
export default mod;
