import type { Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Timetable: a Monday-Friday week of lessons for every class that holds learners, then one published timetable per class.
 *
 * The API only refuses two lessons of the SAME CLASS that overlap; it does not look at teachers. Daniel Kiprop teaches 15
 * class-subjects (five classes), so a small scheduler builds the grid: no class has two lessons at once, and no teacher is in
 * two classes at once (checked again, by the minute, before anything is sent). One teacher cannot give every class the
 * full core hours (Mathematics and English five times each in five classes alone is 50 lessons in a 45-lesson week), so his
 * subjects are capped (see LESSONS) and every other subject gets the usual hours. Periods a class does not use are the free,
 * games, library or club time at the end of its day.
 *
 * Re-runnable: the lessons a class already has are read first and counted, so a class that is complete gets nothing and a class
 * that is part-way is topped up around what is there. A class gets a new published timetable only when it has none, or when
 * this run added lessons to it.
 */

/** The school's nine periods (start, end): three, break, three, lunch, three. Every class uses the same period starts. */
const PERIODS: ReadonlyArray<readonly [string, string]> = [
  ["08:00", "08:40"], ["08:40", "09:20"], ["09:20", "10:00"],
  ["10:30", "11:10"], ["11:10", "11:50"], ["11:50", "12:30"],
  ["13:30", "14:10"], ["14:10", "14:50"], ["14:50", "15:30"],
];
const DAYS = [1, 2, 3, 4, 5];

const toMin = (t: string): number => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));
const hhmm = (m: number): string => `${String(Math.floor(m / 60)).padStart(2, "0")}:${String(m % 60).padStart(2, "0")}`;

/**
 * Lessons a week, by subject code. Daniel Kiprop's subjects (Mathematics, English, the sciences, Environmental Activities,
 * Language Activities) are capped so that his 15 class-subjects add up to 38 of the 45 lessons in a week; the rest are as a
 * school of this kind would run them. A subject not listed gets 3 lessons when it is a core subject, 2 otherwise.
 */
const LESSONS: Record<string, number> = {
  // PP2
  "PP-LANG": 2, "PP-MATH": 2, "PP-ENV": 1, "PP-PCA": 5, "PP-REL": 2,
  // Grade 3
  "LP-MATH": 3, "LP-ENG": 2, "LP-ENV": 1, "LP-KIS": 4, "LP-MCA": 4, "LP-REL": 2,
  // Grade 5
  "UP-MATH": 4, "UP-ENG": 3, "UP-SCT": 2, "UP-KIS": 4, "UP-SST": 3, "UP-CRE": 2, "UP-AGN": 3, "UP-CAS": 4,
  // Grade 8
  "JS-MATH": 4, "JS-ENG": 3, "JS-ISC": 2, "JS-KIS": 4, "JS-SST": 3, "JS-CRE": 2, "JS-AGN": 3, "JS-PTS": 3, "JS-BST": 3, "JS-CAS": 3,
  // Grade 10
  "SS-MATH": 4, "SS-ENG": 3, "SS-PHY": 2, "SS-KIS": 4, "SS-BIO": 4, "SS-CHE": 4, "SS-GEO": 3, "SS-HIS": 3, "SS-CRE": 2, "SS-CSC": 3, "SS-BST": 3,
};

/** Subjects that read best in the morning; arts, sport, religion and practical subjects read best after the morning break. */
const MORNING = new Set(["MATH", "ENG", "KIS", "PHY", "CHE", "BIO", "SCT", "ISC", "LANG", "ENV"]);
const AFTERNOON = new Set(["CAS", "MCA", "PCA", "REL", "CRE", "AGN", "PTS", "CSC"]);
const suffix = (code: string): string => code.split("-").slice(1).join("-");

/** Lessons per day (Monday to Friday) a class can have: its school day. Pre-primary and lower primary finish earlier. */
function gridFor(c: Row): number[] {
  switch (c.education_level) {
    case "pre_primary": return [4, 4, 4, 4, 4];
    case "primary": return (c.form_level ?? 99) <= 3 ? [5, 5, 5, 5, 4] : [7, 7, 7, 7, 5];
    case "junior_secondary": return [8, 8, 8, 8, 6];
    default: return [9, 9, 9, 9, 6];
  }
}
/** Pre-primary lessons are half an hour; every other class uses the whole period. */
const lessonLength = (c: Row): number => (c.education_level === "pre_primary" ? 30 : 40);

/** The room a class sits in: "<its name> Room", and the room a subject needs when it needs a special one. */
function homeRoom(c: Row): string {
  const last = String(c.name).trim().split(/\s+/).slice(-1)[0] ?? String(c.name);
  return `${last} Room`;
}
function specialRoom(code: string, pickFn: () => string): string | null {
  switch (suffix(code)) {
    case "PHY": case "CHE": case "BIO": case "ISC": return "Science Lab";
    case "CSC": return "Computer Lab";
    case "PTS": return "Workshop";
    case "AGN": return "School Garden";
    case "CAS": case "MCA": case "PCA": return pickFn();
    default: return null;
  }
}

function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

interface Lesson { classId: string; subjectId: string; code: string; assignmentId: string; teacherId: string | null; target: number }
interface Placed { lesson: Lesson; day: number; p: number }

const cellKey = (day: number, p: number): number => day * 10 + p;

const mod: DemoModule = {
  name: "timetable",
  about: "weekly lessons per class, published",
  async run(ctx) {
    const classes = ctx.classes.filter((c) => ctx.learnersIn(c.id as string).length > 0);
    const codeOf = new Map(ctx.subjects.map((s) => [s.id as string, String(s.code)]));
    const coreOf = new Map(ctx.subjects.map((s) => [s.id as string, !!s.is_core]));
    const nameOfStaff = new Map(ctx.staff.map((s) => [s.id as string, String(s.full_name)]));
    const teacherOfAssignment = new Map(ctx.assignments.map((a) => [a.id as string, (a.staff_member_id as string | null) ?? null]));
    const addedFor = new Set<string>();

    // ------------------------------------------------------------------ lessons
    await ctx.step("timetable: weekly lessons", async () => {
      // What every active class already has (an empty class too: it may share a teacher).
      const existing = new Map<string, Row[]>();
      for (const c of ctx.classes) existing.set(c.id as string, await ctx.list("/v1/tenants/{tenantId}/timetable-slots", "slots", { classId: c.id, active: true }));

      // Cells already taken, per class and per teacher, and lessons already given per class-subject.
      const classTaken = new Map<string, Set<number>>();
      const teacherTaken = new Map<string, Set<number>>();
      const have = new Map<string, number>();
      const subjDayHave = new Map<string, number>();
      const mark = <K>(m: Map<K, Set<number>>, k: K, v: number) => { const s = m.get(k) ?? new Set<number>(); s.add(v); m.set(k, s); };
      for (const [classId, slots] of existing) {
        for (const s of slots) {
          const t = teacherOfAssignment.get(s.teaching_assignment_id as string) ?? null;
          const a = toMin(String(s.starts_at)), b = toMin(String(s.ends_at));
          PERIODS.forEach(([ps, pe], p) => {
            if (a < toMin(pe) && b > toMin(ps)) { mark(classTaken, classId, cellKey(s.day_of_week as number, p)); if (t) mark(teacherTaken, t, cellKey(s.day_of_week as number, p)); }
          });
          have.set(`${classId}|${s.subject_id}`, (have.get(`${classId}|${s.subject_id}`) ?? 0) + 1);
          subjDayHave.set(`${classId}|${s.subject_id}|${s.day_of_week}`, (subjDayHave.get(`${classId}|${s.subject_id}|${s.day_of_week}`) ?? 0) + 1);
        }
      }

      // What is still to be placed.
      const lessons: Lesson[] = [];
      for (const c of classes) {
        for (const a of ctx.assignments.filter((x) => x.class_id === c.id)) {
          const code = codeOf.get(a.subject_id as string);
          if (!code) continue;
          const target = LESSONS[code] ?? (coreOf.get(a.subject_id as string) ? 3 : 2);
          const need = target - (have.get(`${c.id}|${a.subject_id}`) ?? 0);
          for (let i = 0; i < need; i++) lessons.push({ classId: c.id as string, subjectId: a.subject_id as string, code, assignmentId: a.id as string, teacherId: (a.staff_member_id as string | null) ?? null, target });
        }
        const cells = gridFor(c).reduce((x, y) => x + y, 0);
        const total = ctx.assignments.filter((x) => x.class_id === c.id).reduce((n, a) => n + (LESSONS[codeOf.get(a.subject_id as string) ?? ""] ?? 2), 0);
        if (total > cells) throw new Error(`${c.name}: ${total} lessons do not fit its ${cells} periods`);
      }
      if (lessons.length === 0) return `0 added, ${classes.length} classes already complete`;

      const load = new Map<string, number>();
      for (const l of lessons) if (l.teacherId) load.set(l.teacherId, (load.get(l.teacherId) ?? 0) + 1);
      const grids = new Map(classes.map((c) => [c.id as string, gridFor(c)]));

      // ---------------------------------------------------------------- one attempt (greedy, seeded), then compaction
      const attempt = (seed: number): Placed[] | null => {
        const rng = mulberry32(seed);
        const cTaken = new Map<string, Set<number>>([...classTaken].map(([k, v]) => [k, new Set(v)]));
        const tTaken = new Map<string, Set<number>>([...teacherTaken].map(([k, v]) => [k, new Set(v)]));
        const sDay = new Map(subjDayHave);
        const cDayLoad = new Map<string, number>();
        const tDayLoad = new Map<string, number>();
        for (const [cid, set] of cTaken) for (const k of set) cDayLoad.set(`${cid}|${Math.floor(k / 10)}`, (cDayLoad.get(`${cid}|${Math.floor(k / 10)}`) ?? 0) + 1);
        for (const [tid, set] of tTaken) for (const k of set) tDayLoad.set(`${tid}|${Math.floor(k / 10)}`, (tDayLoad.get(`${tid}|${Math.floor(k / 10)}`) ?? 0) + 1);

        // The busiest teachers first (Daniel's lessons are the hard ones), and within a teacher the class with the shortest school
        // day first (it has the fewest periods to choose from); the rest in a random order.
        const size = (cid: string) => grids.get(cid)!.reduce((x, y) => x + y, 0);
        const order = lessons
          .map((l) => ({ l, r: rng() }))
          .sort((x, y) => ((load.get(y.l.teacherId ?? "") ?? 0) - (load.get(x.l.teacherId ?? "") ?? 0)) || (size(x.l.classId) - size(y.l.classId)) || (x.r - y.r))
          .map((x) => x.l);

        const out: Placed[] = [];
        for (const l of order) {
          const grid = grids.get(l.classId)!;
          const sfx = suffix(l.code);
          const pickBest = (): { day: number; p: number; score: number } | null => {
            for (const relax of [false, true]) {
              let cand: { day: number; p: number; score: number } | null = null;
              for (const day of DAYS) {
                for (let p = 0; p < grid[day - 1]!; p++) {
                  const k = cellKey(day, p);
                  if (cTaken.get(l.classId)?.has(k)) continue;
                  if (l.teacherId && tTaken.get(l.teacherId)?.has(k)) continue;
                  const same = sDay.get(`${l.classId}|${l.subjectId}|${day}`) ?? 0;
                  if (same >= (relax ? 2 : l.target <= 5 ? 1 : 2)) continue;
                  let score = rng() * 2 + (cDayLoad.get(`${l.classId}|${day}`) ?? 0) * 0.35 + (l.teacherId ? (tDayLoad.get(`${l.teacherId}|${day}`) ?? 0) * 0.25 : 0);
                  score += MORNING.has(sfx) ? 0.3 * p : AFTERNOON.has(sfx) ? (p < 3 ? 1.2 : 0) : 0.1 * p;
                  if (cTaken.get(l.classId)?.has(cellKey(day, p - 1)) || cTaken.get(l.classId)?.has(cellKey(day, p + 1))) {
                    const neighbour = out.some((o) => o.lesson.classId === l.classId && o.lesson.subjectId === l.subjectId && o.day === day && Math.abs(o.p - p) === 1);
                    if (neighbour) score += 1.5;
                  }
                  if (!cand || score < cand.score) cand = { day, p, score };
                }
              }
              if (cand) return cand;
            }
            return null;
          };
          const best = pickBest();
          if (!best) return null;
          const k = cellKey(best.day, best.p);
          mark(cTaken, l.classId, k);
          if (l.teacherId) mark(tTaken, l.teacherId, k);
          sDay.set(`${l.classId}|${l.subjectId}|${best.day}`, (sDay.get(`${l.classId}|${l.subjectId}|${best.day}`) ?? 0) + 1);
          cDayLoad.set(`${l.classId}|${best.day}`, (cDayLoad.get(`${l.classId}|${best.day}`) ?? 0) + 1);
          if (l.teacherId) tDayLoad.set(`${l.teacherId}|${best.day}`, (tDayLoad.get(`${l.teacherId}|${best.day}`) ?? 0) + 1);
          out.push({ lesson: l, day: best.day, p: best.p });
        }

        // Tidy up: move and swap lessons inside their class (never onto a busy teacher) to close holes in a day, even out the
        // days, keep a subject to once a day and arts/sport/religion after the morning's core subjects. Hill climbing, seeded.
        const baseCells = new Map<string, Set<number>>();
        for (const c of classes) baseCells.set(c.id as string, new Set(classTaken.get(c.id as string) ?? []));
        const cost = (): number => {
          let total = 0;
          for (const c of classes) {
            const cid = c.id as string;
            const loads: number[] = [];
            for (const day of DAYS) {
              const ps = new Set<number>();
              for (const k of baseCells.get(cid) ?? []) if (Math.floor(k / 10) === day) ps.add(k % 10);
              const mine = out.filter((o) => o.lesson.classId === cid && o.day === day);
              for (const o of mine) ps.add(o.p);
              loads.push(ps.size);
              if (ps.size) total += 2 * (Math.max(...ps) + 1 - ps.size); // holes before its last lesson
              const bySubject = new Map<string, number[]>();
              for (const o of mine) bySubject.set(o.lesson.subjectId, [...(bySubject.get(o.lesson.subjectId) ?? []), o.p]);
              for (const [, pp] of bySubject) {
                if (pp.length > 1) total += 3 * (pp.length - 1);
                pp.sort((a, b) => a - b);
                for (let i = 1; i < pp.length; i++) if (pp[i]! - pp[i - 1]! === 1 && pp[i - 1]! !== 2 && pp[i - 1]! !== 5) total += 1.5;
              }
              for (const o of mine) {
                const sfx2 = suffix(o.lesson.code);
                if (MORNING.has(sfx2) && o.p >= 6) total += 0.6;
                if (AFTERNOON.has(sfx2) && o.p < 3) total += 0.5;
              }
            }
            const mean = loads.reduce((x, y) => x + y, 0) / loads.length;
            for (const n of loads) total += 0.5 * (n - mean) ** 2;
          }
          for (const t of load.keys()) for (const day of DAYS) { const n = out.filter((o) => o.lesson.teacherId === t && o.day === day).length; total += 0.06 * n * n; }
          return total;
        };
        const lift = (o: Placed) => { cTaken.get(o.lesson.classId)?.delete(cellKey(o.day, o.p)); if (o.lesson.teacherId) tTaken.get(o.lesson.teacherId)?.delete(cellKey(o.day, o.p)); };
        const put = (o: Placed) => { mark(cTaken, o.lesson.classId, cellKey(o.day, o.p)); if (o.lesson.teacherId) mark(tTaken, o.lesson.teacherId, cellKey(o.day, o.p)); };
        let cur = cost();
        for (let it = 0; it < 60000; it++) {
          const a = out[Math.floor(rng() * out.length)]!;
          const cid = a.lesson.classId;
          const grid = grids.get(cid)!;
          const day = 1 + Math.floor(rng() * 5);
          const p = Math.floor(rng() * grid[day - 1]!);
          if (day === a.day && p === a.p) continue;
          const occupant = out.find((o) => o !== a && o.lesson.classId === cid && o.day === day && o.p === p);
          if (!occupant && cTaken.get(cid)?.has(cellKey(day, p))) continue; // a lesson that was already there
          const oldA = { day: a.day, p: a.p };
          lift(a); if (occupant) lift(occupant);
          const freeFor = (o: Placed, d: number, pp: number) => !(o.lesson.teacherId && tTaken.get(o.lesson.teacherId)?.has(cellKey(d, pp)));
          if (freeFor(a, day, p) && (!occupant || freeFor(occupant, oldA.day, oldA.p))) {
            a.day = day; a.p = p;
            if (occupant) { occupant.day = oldA.day; occupant.p = oldA.p; }
            put(a); if (occupant) put(occupant);
            const next = cost();
            if (next <= cur) { cur = next; continue; }
            lift(a); if (occupant) lift(occupant);
          }
          a.day = oldA.day; a.p = oldA.p;
          if (occupant) { occupant.day = day; occupant.p = p; }
          put(a); if (occupant) put(occupant);
        }
        return out;
      };

      let plan: Placed[] | null = null;
      let tries = 0;
      for (; tries < 600 && !plan; tries++) plan = attempt(tries + 1);
      if (!plan) throw new Error(`no timetable without a clash found in ${tries} tries (${lessons.length} lessons to place)`);

      // ---------------------------------------------------------------- rooms (a special room only when it is free at that time)
      const roomBusy = new Set<string>();
      const rooms = new Map<Placed, string>();
      for (const o of [...plan].sort((a, b) => a.day - b.day || a.p - b.p)) {
        const cls = classes.find((c) => c.id === o.lesson.classId)!;
        const sp = specialRoom(o.lesson.code, () => ctx.pick(["Hall", "Playing Field"], "tt-room", o.lesson.classId, o.lesson.subjectId));
        let room = homeRoom(cls);
        if (sp && !roomBusy.has(`${sp}|${o.day}|${o.p}`)) { room = sp; roomBusy.add(`${sp}|${o.day}|${o.p}`); }
        rooms.set(o, room);
      }

      // ---------------------------------------------------------------- belt and braces: no class and no teacher twice at one time
      const seenC = new Set<string>(), seenT = new Set<string>();
      for (const o of plan) {
        const kc = `${o.lesson.classId}|${o.day}|${o.p}`;
        const kt = o.lesson.teacherId ? `${o.lesson.teacherId}|${o.day}|${o.p}` : null;
        if (seenC.has(kc)) throw new Error(`clash: class ${o.lesson.classId} twice on day ${o.day} period ${o.p + 1}`);
        if (kt && (seenT.has(kt) || teacherTaken.get(o.lesson.teacherId!)?.has(cellKey(o.day, o.p)))) throw new Error(`clash: ${nameOfStaff.get(o.lesson.teacherId!)} twice on day ${o.day} period ${o.p + 1}`);
        seenC.add(kc); if (kt) seenT.add(kt);
      }

      const made = await ctx.pool(plan, 4, async (o) => {
        const len = lessonLength(classes.find((c) => c.id === o.lesson.classId)!);
        const start = toMin(PERIODS[o.p]![0]);
        await ctx.client.post("/v1/tenants/{tenantId}/timetable-slots", {
          ...ctx.t,
          body: {
            class_id: o.lesson.classId,
            subject_id: o.lesson.subjectId,
            teaching_assignment_id: o.lesson.assignmentId,
            day_of_week: o.day,
            starts_at: hhmm(start),
            ends_at: hhmm(start + len),
            room: rooms.get(o)!,
          },
        });
        addedFor.add(o.lesson.classId);
      });

      // Weekly load of the busiest teacher (existing lessons + new).
      const perTeacher = new Map<string, number>();
      for (const slots of existing.values()) for (const s of slots) { const t = teacherOfAssignment.get(s.teaching_assignment_id as string); if (t) perTeacher.set(t, (perTeacher.get(t) ?? 0) + 1); }
      for (const o of plan) if (o.lesson.teacherId) perTeacher.set(o.lesson.teacherId, (perTeacher.get(o.lesson.teacherId) ?? 0) + 1);
      const busiest = [...perTeacher].sort((a, b) => b[1] - a[1])[0];
      const perClass = classes.map((c) => `${c.name} ${plan!.filter((o) => o.lesson.classId === c.id).length}`).join(", ");
      return `${made} lessons added of ${plan.length} (${perClass}); ${busiest ? `${nameOfStaff.get(busiest[0])} has the most, ${busiest[1]} a week of 45 periods` : ""}; found a clash-free grid in ${tries} ${tries === 1 ? "try" : "tries"}`;
    });

    // ------------------------------------------------------------------ publish
    await ctx.step("timetable: publish", async () => {
      const pubs = await ctx.list("/v1/tenants/{tenantId}/timetable-publications", "publications");
      let published = 0, skipped = 0;
      for (const c of classes) {
        const slots = await ctx.list("/v1/tenants/{tenantId}/timetable-slots", "slots", { classId: c.id, active: true });
        if (slots.length === 0) continue;
        const mine = pubs.filter((p) => p.class_id === c.id);
        const draft = mine.filter((p) => p.status === "draft").sort((a, b) => Number(b.version) - Number(a.version))[0];
        const hasPublished = mine.some((p) => p.status === "published");
        if (hasPublished && !draft && !addedFor.has(c.id as string)) { skipped++; continue; }
        let id = draft?.id as string | undefined;
        if (!id || addedFor.has(c.id as string)) {
          const r = await ctx.client.post("/v1/tenants/{tenantId}/timetable-publications", { ...ctx.t, body: { class_id: c.id as string, term_id: ctx.term.id as string } });
          id = (r.publication as Row).id as string;
        }
        await ctx.client.post("/v1/tenants/{tenantId}/timetable-publications/{publicationId}/publish", { path: { tenantId: ctx.tenantId, publicationId: id }, tenantId: ctx.tenantId });
        published++;
      }
      return `${published} published, ${skipped} classes already had a published timetable`;
    });
  },
};
export default mod;
