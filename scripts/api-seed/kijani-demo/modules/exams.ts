import type { Row } from "../lib";
import { addDays, dow, errText } from "../lib";
import type { DemoModule } from "./types";

/**
 * Exams: a CBE performance-level grading scheme, three papers (CAT 1, Mid-term, End-term; each out of 100) for every class-subject
 * that has a teaching assignment, a mark for every learner of the class (a few absent or excused), the papers published, then a
 * term report card per class with a class-teacher and a principal comment for every learner.
 *
 * Additive and re-runnable (nothing is edited or removed):
 *   - the scheme is found by name; an assessment by (class, subject, term, title);
 *   - marks are entered only while an assessment is a draft (the API locks them once published) and only for learners with no entry
 *     yet; an assessment is published only when every learner of the class has an entry (a score or an absence);
 *   - a comment is written only where the learner has none yet;
 *   - a report card is published only when no published card of the class and term already covers every published assessment.
 *
 * Learner strength is stable: a learner is strong / average / weak in every subject (their admission number decides), with a smaller
 * subject aptitude, a drift up or down over the three papers, and a little noise per paper. Every random choice is keyed on names and
 * codes (admission number, class name, subject code), not on ids, so the rehearsal and the real run make the same marks.
 *
 * What the API cannot do (so is not done): an assessment has no sitting date (marks are stamped when they are entered), and nothing is
 * closed because the report card only counts PUBLISHED assessments. Nothing here sends anything to anyone: publishing a card makes it
 * readable in the family app and writes an audit event; /report-cards/{id}/send is never called.
 */

const SCHEME_NAME = "CBE performance levels (8-point)";
/** KNEC's 8-point CBE levels, the band edges at the half point so a whole-percent average rounds the way the table reads
 *  (EE1 90-100, EE2 75-89, ME1 58-74, ME2 41-57, AE1 31-40, AE2 21-30, BE1 11-20, BE2 1-10). The API wants bands that meet exactly. */
const BANDS: Array<{ min: number; max: number; grade: string }> = [
  { min: 0, max: 10.5, grade: "BE2" },
  { min: 10.5, max: 20.5, grade: "BE1" },
  { min: 20.5, max: 30.5, grade: "AE2" },
  { min: 30.5, max: 40.5, grade: "AE1" },
  { min: 40.5, max: 57.5, grade: "ME2" },
  { min: 57.5, max: 74.5, grade: "ME1" },
  { min: 74.5, max: 89.5, grade: "EE2" },
  { min: 89.5, max: 100, grade: "EE1" },
];
const gradeFor = (score: number): string => (BANDS.find((b) => score >= b.min && score <= b.max) ?? BANDS[0]!).grade;

const MAX_SCORE = 100;
/** The three papers, in the order of the term. `offset` is how much easier (+) or harder (-) the paper runs than average. */
const PAPERS = [
  { key: "cat", title: "CAT 1", offset: 3 },
  { key: "mid", title: "Mid-term Exam", offset: 0 },
  { key: "end", title: "End-term Exam", offset: -2 },
] as const;

type Rnd = (...p: (string | number)[]) => number;

/** Roughly normal (mean 0, sd 1) from a few stable uniforms. */
function normal(rnd: Rnd, n: number, ...parts: (string | number)[]): number {
  let s = 0;
  for (let i = 0; i < n; i++) s += rnd(...parts, i);
  return (s - n / 2) / Math.sqrt(n / 12);
}

/** Subjects differ in how hard a class finds them (Maths and sciences lower, arts and religious studies higher). */
function subjectOffset(rnd: Rnd, s: Row): number {
  const name = String(s.name).toLowerCase();
  let off = (rnd("subject-difficulty", String(s.code)) - 0.5) * 6;
  if (/mathemat/.test(name)) off -= 5;
  else if (/physics|chemistry|biology|science|computer|business|technical/.test(name)) off -= 2;
  else if (/creative|movement|psychomotor|sports|religious/.test(name)) off += 6;
  else if (/environmental|agricult|social|geography|history/.test(name)) off += 1;
  return off;
}

const firstName = (l: Row): string => String(l.full_name).trim().split(/\s+/)[0] ?? "";

type Level = "EE" | "ME" | "AE" | "BE";
const levelOf = (mean: number): Level => (mean >= 75 ? "EE" : mean >= 57.5 ? "ME" : mean >= 40.5 ? "AE" : "BE");

/** {n} is the learner's first name. */
const TEACHER_LEAD: Record<Level, string[]> = {
  EE: [
    "{n} has had an excellent term and is working well above the expected level in most learning areas.",
    "An outstanding term from {n}: consistently accurate work and a real eagerness to take on harder tasks.",
    "{n} has exceeded expectations across the term and is a role model for the rest of the class.",
    "Excellent results from {n}. The work is neat, well reasoned and handed in on time.",
  ],
  ME: [
    "{n} has had a good term and is meeting the expected level in most learning areas.",
    "A steady, dependable term from {n}, with clear progress since the opening test.",
    "{n} works hard and meets expectations in most areas. A little more practice would lift the weaker papers.",
    "Good work from {n} this term. The effort is clear and the results are following.",
  ],
  AE: [
    "{n} is approaching the expected level and has shown improvement as the term went on.",
    "{n} has worked honestly this term, but some basic skills need more practice before the next level.",
    "A fair term from {n}. Regular reading and short daily practice at home will make a real difference.",
    "{n} understands the work when it is explained but needs more confidence in tests.",
  ],
  BE: [
    "{n} has found this term difficult and needs extra support to reach the expected level.",
    "{n} is below the expected level in several learning areas. We shall plan short catch-up sessions together with home.",
    "This was a hard term for {n}. With regular attendance and daily practice the results can improve quickly.",
    "{n} needs close support with reading and number work. We ask that homework is checked each evening.",
  ],
};
/** A closing remark that agrees with the lead sentence (no "excellent term" followed by "late homework"). */
const TEACHER_TAIL: Record<Level, string[]> = {
  EE: [
    "A polite and cheerful member of the class.",
    "Takes part well in class discussions.",
    "Shows good leadership in games and clubs.",
    "A responsible learner who respects school rules.",
    "Keep up the reading habit during the holiday.",
  ],
  ME: [
    "A polite and cheerful member of the class.",
    "Takes part well in class discussions.",
    "Works well with others in group tasks.",
    "Should be encouraged to ask questions when unsure.",
    "Keep up the reading habit during the holiday.",
  ],
  AE: [
    "Could pay more attention to completing homework on time.",
    "Should be encouraged to ask questions when unsure.",
    "Works well with others in group tasks.",
    "A polite learner who respects school rules.",
  ],
  BE: [
    "Attendance and punctuality need attention.",
    "Should be encouraged to ask questions when unsure.",
    "A polite learner who responds well to encouragement.",
    "Reading aloud for ten minutes each day will help.",
  ],
};
const PRINCIPAL: Record<Level, string[]> = {
  EE: ["Excellent performance. Keep aiming high.", "Well done. A pleasure to have in the school.", "Outstanding work. Keep it up."],
  ME: ["Good progress. Keep working hard.", "A good term. Aim higher next term.", "Well done. Maintain the effort."],
  AE: ["Steady improvement is needed. Work harder next term.", "Fair effort. More revision will help.", "You can do better. Keep trying."],
  BE: ["More effort is needed. Parents are asked to support at home.", "Please work closely with your teachers next term.", "Improvement is expected. We are here to help."],
};

/** The Monday the next term opens: the first Monday on or after 4 January for Term 3, otherwise five weeks after this term ends. */
function nextTermBegins(term: Row): string {
  let d = Number(term.index) === 3 ? `${Number(String(term.ends_on).slice(0, 4)) + 1}-01-04` : addDays(String(term.ends_on), 35);
  while (dow(d) !== 1) d = addDays(d, 1);
  return d;
}

const mod: DemoModule = {
  name: "exams",
  about: "grading scheme, CAT / mid-term / end-term papers with marks for every learner, and a term report card with comments per class",
  async run(ctx) {
    const termId = ctx.term.id as string;
    const get = ctx.client.get as unknown as (p: string, o: object) => Promise<any>;
    const at = (assessmentId: string) => ({ path: { tenantId: ctx.tenantId, assessmentId }, tenantId: ctx.tenantId });
    const classWithLearners = ctx.classes.filter((c) => ctx.learnersIn(c.id).length > 0);
    const classById = new Map(ctx.classes.map((c) => [c.id as string, c]));
    const subjectById = new Map(ctx.subjects.map((s) => [s.id as string, s]));
    const label = (p: { classId: string; subjectId: string }) => `${classById.get(p.classId)?.name}|${subjectById.get(p.subjectId)?.name}`;
    const pairs = [...new Map(
      ctx.assignments
        .filter((a) => classWithLearners.some((c) => c.id === a.class_id) && subjectById.has(a.subject_id))
        .map((a) => [`${a.class_id}|${a.subject_id}`, { classId: a.class_id as string, subjectId: a.subject_id as string }]),
    ).values()].sort((a, b) => label(a).localeCompare(label(b)));

    // ---------------------------------------------------------------- grading scheme
    let schemeId: string | null = null;
    await ctx.step("grading scheme", async () => {
      const have = (await ctx.list("/v1/tenants/{tenantId}/grading-schemes", "schemes")).find((s) => s.name === SCHEME_NAME);
      if (have) { schemeId = have.id as string; return "0 added: already there"; }
      const r = await ctx.client.post("/v1/tenants/{tenantId}/grading-schemes", { ...ctx.t, body: { name: SCHEME_NAME, version: 1, rules: { bands: BANDS } } });
      schemeId = r.scheme.id;
      return `1 added: ${SCHEME_NAME}`;
    });

    // ---------------------------------------------------------------- assessments
    const assessments = new Map<string, Row>(); // `${classId}|${subjectId}|${title}` -> assessment
    const keyOf = (classId: string, subjectId: string, title: string) => `${classId}|${subjectId}|${title}`;
    await ctx.step("assessments", async () => {
      for (const a of await ctx.list("/v1/tenants/{tenantId}/assessments", "assessments", { termId })) {
        if (!a.archived_at) assessments.set(keyOf(a.class_id, a.subject_id, a.title), a);
      }
      const todo = pairs.flatMap((p) => PAPERS.map((paper) => ({ ...p, title: paper.title }))).filter((x) => !assessments.has(keyOf(x.classId, x.subjectId, x.title)));
      const made = await ctx.pool(todo, 4, async (x) => {
        const r = await ctx.client.post("/v1/tenants/{tenantId}/assessments", {
          ...ctx.t,
          body: { class_id: x.classId, subject_id: x.subjectId, term_id: termId, title: x.title, kind: "exam", max_score: MAX_SCORE },
        });
        assessments.set(keyOf(x.classId, x.subjectId, x.title), r.assessment);
      });
      return `${made} added of ${todo.length} missing; ${pairs.length} class-subjects x ${PAPERS.length} papers wanted`;
    });
    type Paper = { p: (typeof pairs)[number]; paper: (typeof PAPERS)[number]; a: Row };
    const ours: Paper[] = pairs.flatMap((p) => PAPERS.map((paper) => ({ p, paper, a: assessments.get(keyOf(p.classId, p.subjectId, paper.title)) }))).filter((x): x is Paper => !!x.a);

    // ---------------------------------------------------------------- marks, then publish
    const marksOf = async (assessmentId: string): Promise<Row[]> => {
      const out: Row[] = [];
      let cursor: string | undefined;
      do {
        const r = await get("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", { ...at(assessmentId), query: { limit: 200, cursor } });
        out.push(...(r.marks ?? []));
        cursor = r.page?.next_cursor ?? undefined;
      } while (cursor);
      return out;
    };
    await ctx.step("marks and publishing", async () => {
      let entered = 0, absent = 0, published = 0, left = 0;
      const drafts = ours.filter((x) => x.a.status === "draft");
      const already = ours.length - drafts.length;
      await ctx.pool(drafts, 4, async ({ p, paper, a }) => {
        const cls = classById.get(p.classId)!;
        const subj = subjectById.get(p.subjectId)!;
        const roster = ctx.learnersIn(p.classId);
        const have = new Set((await marksOf(a.id)).map((m) => m.learner_id as string));
        const classOff = (ctx.rnd("class-level", String(cls.name)) - 0.5) * 8;
        const subjOff = subjectOffset(ctx.rnd, subj);
        const paperIdx = PAPERS.findIndex((x) => x.key === paper.key);
        for (const l of roster) {
          if (have.has(l.id as string)) continue;
          const adm = String(l.admission_no);
          const ability = normal(ctx.rnd, 4, "ability", adm);
          const aptitude = normal(ctx.rnd, 3, "aptitude", adm, String(subj.code));
          const noise = normal(ctx.rnd, 3, "noise", adm, String(cls.name), String(subj.code), paper.key);
          const drift = (ctx.rnd("drift", adm) - 0.5) * 7 * paperIdx; // some learners improve over the term, some slip
          const absentee = ctx.rnd("absentee", adm) < 0.1; // a few learners miss more than their share
          const missed = ctx.rnd("absent", adm, String(cls.name), String(subj.code), paper.key) < (absentee ? 0.12 : 0.02);
          if (missed) {
            const kind = ctx.rnd("absence-kind", adm, String(subj.code), paper.key) < 0.6 ? "excused" : "missed";
            await ctx.client.post("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", { ...at(a.id), body: { learner_id: l.id as string, absence: kind } });
            absent++;
          } else {
            const raw = 60 + classOff + subjOff + paper.offset + drift + 15 * (0.82 * ability + 0.45 * aptitude + 0.33 * noise);
            const score = Math.round(Math.max(9, Math.min(98, raw)));
            await ctx.client.post("/v1/tenants/{tenantId}/assessments/{assessmentId}/marks", { ...at(a.id), body: { learner_id: l.id as string, score, grade: gradeFor(score) } });
          }
          entered++;
        }
        // Publish only a paper every learner has an entry on (a score or an absence): never half a class.
        if ((await marksOf(a.id)).length >= roster.length) {
          await ctx.client.post("/v1/tenants/{tenantId}/assessments/{assessmentId}/publish", at(a.id));
          a.status = "published";
          published++;
        } else left++;
      });
      return `${entered} marks entered (${absent} absent or excused), ${published} papers published, ${already} already published, ${left} left as drafts`;
    });

    // ---------------------------------------------------------------- read the marks back (comments and the figures use them)
    const marks = new Map<string, Row[]>();
    await ctx.pool(ours, 6, async ({ a }) => { marks.set(a.id as string, await marksOf(a.id as string)); });
    const meanOf = new Map<string, number>(); // learner id -> mean percent over the term's papers
    {
      const sums = new Map<string, { s: number; n: number }>();
      for (const { a } of ours) {
        for (const m of marks.get(a.id) ?? []) {
          if (m.score === null || m.score === undefined) continue;
          const e = sums.get(m.learner_id) ?? { s: 0, n: 0 };
          e.s += (Number(m.score) / MAX_SCORE) * 100; e.n++;
          sums.set(m.learner_id, e);
        }
      }
      for (const [id, e] of sums) meanOf.set(id, e.s / e.n);
    }

    // ---------------------------------------------------------------- comments (before the cards: a card copies them at publish time)
    await ctx.step("report card comments", async () => {
      let written = 0, had = 0, classes = 0;
      for (const cls of classWithLearners) {
        const roster = ctx.learnersIn(cls.id);
        const existing = new Map((await ctx.list("/v1/tenants/{tenantId}/report-card-comments", "items", { classId: cls.id, termId })).map((c) => [c.learner_id as string, c]));
        const comments: Array<{ learner_id: string; teacher_comment?: string; principal_comment?: string }> = [];
        for (const l of roster) {
          const mean = meanOf.get(l.id as string);
          if (mean === undefined) continue;
          const lvl = levelOf(mean);
          const adm = String(l.admission_no);
          const e = existing.get(l.id as string);
          const entry: { learner_id: string; teacher_comment?: string; principal_comment?: string } = { learner_id: l.id as string };
          if (!e?.teacher_comment) {
            entry.teacher_comment = `${ctx.pick(TEACHER_LEAD[lvl], "teacher-lead", adm).replaceAll("{n}", firstName(l))} ${ctx.pick(TEACHER_TAIL[lvl], "teacher-tail", adm)}`;
          }
          if (!e?.principal_comment) entry.principal_comment = ctx.pick(PRINCIPAL[lvl], "principal", adm);
          if (entry.teacher_comment || entry.principal_comment) comments.push(entry); else had++;
        }
        if (comments.length === 0) continue;
        await ctx.client.put("/v1/tenants/{tenantId}/report-card-comments", { ...ctx.t, body: { class_id: cls.id as string, term_id: termId, comments } });
        written += comments.length; classes++;
      }
      return `${written} learners' comments written in ${classes} classes, ${had} already had both`;
    });

    // ---------------------------------------------------------------- report cards
    await ctx.step("report cards", async () => {
      const cards = await ctx.list("/v1/tenants/{tenantId}/report-cards", "report_cards", { termId });
      const next = nextTermBegins(ctx.term);
      let made = 0, already = 0, noAttendance = 0;
      for (const cls of classWithLearners) {
        const ids = (await ctx.list("/v1/tenants/{tenantId}/assessments", "assessments", { classId: cls.id, termId })).filter((a) => a.status === "published" && !a.archived_at).map((a) => a.id as string);
        if (ids.length === 0) continue;
        const covered = cards.some((c) => c.class_id === cls.id && c.status !== "draft" && ids.every((id) => (c.figures?.assessment_ids ?? []).includes(id)));
        if (covered) { already++; continue; }
        const body = { term_id: termId, class_id: cls.id as string, grading_scheme_id: schemeId, draft: false };
        try {
          await ctx.client.post("/v1/tenants/{tenantId}/report-cards", { ...ctx.t, body: { ...body, options: { show_position: true, show_attendance: true, next_term_begins: next } } });
        } catch (e) {
          // The attendance section reads the registers; if that read is not available, issue the card without it rather than without a card.
          ctx.log(`   (${cls.name}: card with attendance failed: ${errText(e)}; retrying without it)`);
          await ctx.client.post("/v1/tenants/{tenantId}/report-cards", { ...ctx.t, body: { ...body, options: { show_position: true, next_term_begins: next } } });
          noAttendance++;
        }
        made++;
      }
      return `${made} cards published, ${already} classes already have one${noAttendance ? `, ${noAttendance} without attendance` : ""}; next term begins ${next}`;
    });

    // ---------------------------------------------------------------- check the figures
    await ctx.step("exam figures", async () => {
      const all: number[] = [];
      let absent = 0, entries = 0;
      const perPaper: Record<string, number[]> = {};
      for (const { paper, a } of ours) {
        for (const m of marks.get(a.id) ?? []) {
          entries++;
          if (m.score === null || m.score === undefined) { absent++; continue; }
          const v = Number(m.score);
          all.push(v);
          (perPaper[paper.title] ??= []).push(v);
        }
      }
      const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0);
      const sd = (xs: number[]) => { const m = mean(xs); return Math.sqrt(mean(xs.map((x) => (x - m) ** 2))); };
      const papers = Object.entries(perPaper).map(([t, xs]) => `${t} mean ${mean(xs).toFixed(1)}`).join(", ");
      const levels: Record<Level, number> = { EE: 0, ME: 0, AE: 0, BE: 0 };
      for (const m of meanOf.values()) levels[levelOf(m)]++;
      const rcs = await ctx.list("/v1/tenants/{tenantId}/report-cards", "report_cards", { termId });
      const st: Record<string, number> = {};
      for (const a of await ctx.list("/v1/tenants/{tenantId}/assessments", "assessments", { termId })) st[a.status] = (st[a.status] ?? 0) + 1;
      return `assessments ${Object.entries(st).map(([k, n]) => `${k} ${n}`).join(", ")}; ${entries} mark entries (${absent} absent/excused); scores mean ${mean(all).toFixed(1)} sd ${sd(all).toFixed(1)} min ${Math.min(...all)} max ${Math.max(...all)}; ${papers}; learners by overall level EE ${levels.EE} ME ${levels.ME} AE ${levels.AE} BE ${levels.BE}; ${rcs.length} report cards`;
    });
  },
};
export default mod;
