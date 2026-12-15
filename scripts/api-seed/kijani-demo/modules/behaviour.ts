import type { Ctx, Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Behaviour: settings, categories, and merits / demerits / incidents spread over the term. Additive: a category is found by kind +
 * name, an entry by learner + date + kind + category; nothing existing is edited.
 *
 * NOTICES. The API writes an in-app announcement when an entry is SERIOUS (a demerit whose category is serious, or an incident
 * left at its default): to the learner's class teacher if that teacher has a login, and to the parents if they have a live account
 * and the school shows that kind of entry to families. So serious entries are made only for learners whose class teacher has no
 * login and whose guardians have no account (checked per learner), and incidents are always recorded as "major", never serious.
 * The module counts the school's announcements before and after and FAILS if the number moved.
 */

type Severity = "minor" | "major" | "serious";
interface CatDef { kind: "merit" | "demerit"; name: string; points: number; severity?: Severity }

const CATEGORIES: CatDef[] = [
  { kind: "merit", name: "Helpfulness", points: 2 },
  { kind: "merit", name: "Academic effort", points: 3 },
  { kind: "merit", name: "Leadership", points: 3 },
  { kind: "merit", name: "Sportsmanship", points: 2 },
  { kind: "demerit", name: "Lateness", points: 1, severity: "minor" },
  { kind: "demerit", name: "Homework not done", points: 1, severity: "minor" },
  { kind: "demerit", name: "Uniform", points: 1, severity: "minor" },
  { kind: "demerit", name: "Disrespect", points: 3, severity: "major" },
  { kind: "demerit", name: "Fighting", points: 5, severity: "serious" },
];

const NOTES: Record<string, string[]> = {
  Helpfulness: [
    "Helped a classmate who was struggling with the day's work",
    "Set up the classroom for the first lesson without being asked",
    "Showed the new learner around the school",
    "Stayed behind to help clean the classroom",
    "Looked after a younger child who had fallen in the playground",
  ],
  "Academic effort": [
    "Top of the class in the weekly quiz",
    "Handed in all corrections neatly and early",
    "Great improvement in reading this fortnight",
    "Asked thoughtful questions in the science lesson",
    "Submitted an excellent project",
  ],
  Leadership: [
    "Led the group presentation with confidence",
    "Led the morning prayers at assembly",
    "Organised the class reading corner",
    "Kept the class orderly while the teacher was called away",
  ],
  Sportsmanship: [
    "Congratulated the other team and helped pick up the equipment after the match",
    "Played fairly and encouraged the whole team",
    "Accepted the referee's decision with respect",
    "Helped an injured player off the field",
  ],
  Lateness: [
    "Arrived after assembly",
    "Late three mornings this week",
    "Came twenty minutes after the first lesson began",
    "Late back from the lunch break",
  ],
  "Homework not done": [
    "Mathematics homework not handed in",
    "English composition not done",
    "Science exercise left incomplete",
    "Kiswahili assignment not done",
  ],
  Uniform: [
    "Not in full school uniform",
    "Wore sandals instead of school shoes",
    "No school sweater on a cold morning",
    "Untidy uniform at inspection",
  ],
  Disrespect: [
    "Spoke rudely to the teacher on duty",
    "Answered back during the lesson",
    "Refused a reasonable instruction",
    "Kept disrupting the lesson after two warnings",
  ],
};
const FIGHT_NOTES = [
  "Fought with a classmate during break; the deputy separated them",
  "Pushing and hitting in the lunch queue; both learners were spoken to",
];
const INCIDENT_NOTES = [
  "Left the school compound without permission during break",
  "Damaged a desk while playing in class",
  "Name-calling aimed at a younger learner; reported by a teacher",
  "Found with a mobile phone at school",
];
const STAFF_NOTES = [
  "Spoke to the learner privately; to be watched over the next two weeks.",
  "Deputy to speak with the family at the next opportunity.",
  "Third time this term; to be raised at the staff meeting.",
];

interface Planned {
  key: string;
  learner: Row;
  kind: "merit" | "demerit" | "incident";
  category: string | null;
  date: string;
  note: string;
  staffNote?: string;
  severity?: Severity;
  subjectId?: string;
  voidReason?: string;
  followUp?: { action: "warning" | "detention" | "parent_called" | "parent_meeting" | "counsellor"; status: "open" | "resolved"; parentNotified: boolean };
}

type GetFn = (path: string, opts: object) => Promise<any>;

async function readAll(ctx: Ctx, template: string, params: Record<string, string>, key: string, query: Record<string, unknown> = {}): Promise<Row[]> {
  const get = ctx.client.get as unknown as GetFn;
  const out: Row[] = [];
  let cursor: string | undefined;
  do {
    const r = await get(template, { path: { tenantId: ctx.tenantId, ...params }, tenantId: ctx.tenantId, query: { ...query, limit: 200, cursor } });
    out.push(...(r[key] ?? []));
    cursor = r.page?.next_cursor ?? undefined;
  } while (cursor);
  return out;
}

/** JSON with every object's keys sorted, so two settings compare equal whatever order the API lists their keys in. */
const canon = (v: unknown): string =>
  JSON.stringify(v, (_k, x) => (x && typeof x === "object" && !Array.isArray(x) ? Object.fromEntries(Object.entries(x).sort(([a], [b]) => a.localeCompare(b))) : x));

const DEFAULT_SETTINGS = {
  points_enabled: true, mode: "both", starting_points: 100, reset: "term", max_points_per_entry: 10,
  thresholds: [{ points: -15, label: "Parent meeting" }, { points: 30, label: "Certificate" }],
  parents_see_demerits: false, parents_see_incidents: false,
};

const mod: DemoModule = {
  name: "behaviour",
  about: "behaviour: categories, merits and demerits",
  async run(ctx) {
    const get = ctx.client.get as unknown as GetFn;
    const catId = new Map<string, string>(); // "kind|name" -> id

    // ---------------------------------------------------------------- settings
    await ctx.step("settings", async () => {
      const cur = (await get("/v1/tenants/{tenantId}/behaviour/settings", ctx.t)).settings as Row;
      // reset "never": the data copy leaves an "Opening Balances" pseudo-term starting 1 December, and a per-term or per-year
      // reset would count only from there, so every learner would show 0 points (the whole term's entries are before it).
      const want = {
        points_enabled: true, mode: "both" as const, starting_points: 100, reset: "never" as const, max_points_per_entry: 10,
        thresholds: [{ points: -6, label: "Parent meeting" }, { points: 8, label: "Commendation" }, { points: 15, label: "Merit certificate" }],
        parents_see_demerits: true, parents_see_incidents: false,
      };
      const ours = [DEFAULT_SETTINGS, { ...want, reset: "term" }]; // the API's defaults, or this module's own earlier version
      if (canon(cur) === canon(want)) return "already set";
      if (!ours.some((o) => canon(cur) === canon(o))) return "the school already has its own settings: left as they are";
      await ctx.client.put("/v1/tenants/{tenantId}/behaviour/settings", { ...ctx.t, body: want });
      return "set: merits and demerits, points never reset, families see demerits (not incidents)";
    });

    // ---------------------------------------------------------------- categories
    await ctx.step("categories", async () => {
      const have = (await get("/v1/tenants/{tenantId}/behaviour/categories", { ...ctx.t, query: { include_archived: true } })).categories as Row[];
      for (const c of have) catId.set(`${c.kind}|${c.name}`, c.id as string);
      let made = 0;
      for (const c of CATEGORIES) {
        if (catId.has(`${c.kind}|${c.name}`)) continue;
        const r = await ctx.client.post("/v1/tenants/{tenantId}/behaviour/categories", {
          ...ctx.t, body: { kind: c.kind, name: c.name, points: c.points, ...(c.severity ? { severity: c.severity } : {}) },
        });
        catId.set(`${c.kind}|${c.name}`, r.category.id);
        made++;
      }
      return `${made} added, ${catId.size} in all`;
    });

    // ---------------------------------------------------------------- entries
    await ctx.step("entries", async () => {
      const days = ctx.schoolDays;
      if (days.length === 0) return "no school days yet: no entries";
      if (CATEGORIES.some((c) => !catId.has(`${c.kind}|${c.name}`))) throw new Error("a category is missing; entries not made");

      const clsOf = (l: Row) => ctx.classes.find((c) => c.id === ctx.classOf.get(l.id));
      const young = (l: Row) => clsOf(l)?.education_level === "pre_primary";
      const learners = ctx.learners.filter((l) => ctx.classOf.has(l.id)).sort((a, b) => String(a.admission_no).localeCompare(String(b.admission_no), undefined, { numeric: true }));

      // Who may get a SERIOUS entry without anybody being notified (see the header).
      const classTeacherHasLogin = (l: Row) => {
        const tid = clsOf(l)?.class_teacher_staff_id;
        return !!tid && !!ctx.staff.find((s) => s.id === tid)?.userId;
      };
      const guardianCache = new Map<string, boolean>();
      const familyMayHaveAccount = async (l: Row): Promise<boolean> => {
        const hit = guardianCache.get(l.id);
        if (hit !== undefined) return hit;
        const r = await get("/v1/tenants/{tenantId}/learners/{learnerId}/guardians", { path: { tenantId: ctx.tenantId, learnerId: l.id }, tenantId: ctx.tenantId, query: { limit: 20 } });
        const risky = (r.items ?? []).some((g: Row) => g.full_name === "Lucy Mwangi" || g.email);
        guardianCache.set(l.id, risky);
        return risky;
      };

      // ---- the plan (stable: the same learners and days on every run)
      const planned: Planned[] = [];
      const used = new Set<string>();
      const add = (p: Omit<Planned, "key">): boolean => {
        const key = `${p.learner.id}|${p.date}|${p.kind}|${p.category ?? "-"}`;
        if (used.has(key)) return false;
        used.add(key);
        planned.push({ ...p, key });
        return true;
      };
      const dayFor = (salt: string, l: Row, i: number) => days[Math.floor(ctx.rnd("beh-day", salt, l.id, i) * days.length)]!;
      const subjectFor = (l: Row, salt: string): string | undefined => {
        const subjects = ctx.assignments.filter((a) => a.class_id === ctx.classOf.get(l.id)).map((a) => a.subject_id as string);
        return subjects.length ? ctx.pick(subjects, "beh-subject", salt, l.id) : undefined;
      };
      const merit = (l: Row, k: number, salt = "m") => {
        const cats = young(l) ? ["Helpfulness", "Sportsmanship"] : ["Helpfulness", "Helpfulness", "Academic effort", "Academic effort", "Leadership", "Sportsmanship"];
        const category = ctx.pick(cats, "beh-merit-cat", salt, l.id, k);
        for (let tryN = 0; tryN < 6; tryN++) {
          const date = days[(Math.floor(ctx.rnd("beh-day", salt, l.id, k) * days.length) + tryN) % days.length]!;
          if (add({ learner: l, kind: "merit", category, date, note: ctx.pick(NOTES[category]!, "beh-note", category, l.id, k), subjectId: category === "Academic effort" ? subjectFor(l, category) : undefined })) return;
        }
      };
      const demerit = (l: Row, k: number, heavy: boolean) => {
        const cats = young(l) ? ["Lateness", "Uniform"] : heavy ? ["Lateness", "Homework not done", "Disrespect", "Disrespect", "Uniform"] : ["Lateness", "Lateness", "Homework not done", "Homework not done", "Uniform", "Disrespect"];
        const category = ctx.pick(cats, "beh-dem-cat", l.id, k);
        for (let tryN = 0; tryN < 6; tryN++) {
          const date = days[(Math.floor(ctx.rnd("beh-day", "d", l.id, k) * days.length) + tryN) % days.length]!;
          if (add({
            learner: l, kind: "demerit", category, date, note: ctx.pick(NOTES[category]!, "beh-note", category, l.id, k),
            subjectId: category === "Homework not done" ? subjectFor(l, category) : undefined,
            staffNote: heavy && ctx.rnd("beh-staffnote", l.id, k) < 0.4 ? ctx.pick(STAFF_NOTES, "beh-staffnote", l.id, k) : undefined,
          })) return;
        }
      };

      const repeat: Row[] = [], occasional: Row[] = [];
      for (const l of learners) {
        const t = young(l) ? Math.max(0.2, ctx.rnd("beh-tendency", l.id)) : ctx.rnd("beh-tendency", l.id);
        if (t < 0.05) {
          repeat.push(l);
          for (let k = 0, n = 3 + Math.floor(ctx.rnd("beh-n", l.id) * 3); k < n; k++) demerit(l, k, true);
          if (ctx.rnd("beh-m", l.id) < 0.5) merit(l, 0);
        } else if (t < 0.17) {
          occasional.push(l);
          for (let k = 0, n = 1 + Math.floor(ctx.rnd("beh-n", l.id) * 2); k < n; k++) demerit(l, k, false);
          if (ctx.rnd("beh-m", l.id) < 0.4) merit(l, 0);
        } else if (t > 0.8) {
          for (let k = 0, n = 2 + Math.floor(ctx.rnd("beh-n", l.id) * 2); k < n; k++) merit(l, k);
        } else {
          if (ctx.rnd("beh-m", l.id) < 0.3) merit(l, 0);
          if (ctx.rnd("beh-d", l.id) < 0.1) demerit(l, 0, false);
        }
      }

      // ---- two serious ones (fighting), only where nobody is notified; four "major" incidents
      const seriousFor: Row[] = [];
      for (const l of [...repeat, ...occasional, ...learners].filter((x) => !young(x))) {
        if (seriousFor.length >= 2) break;
        if (seriousFor.includes(l) || classTeacherHasLogin(l) || (await familyMayHaveAccount(l))) continue;
        seriousFor.push(l);
      }
      seriousFor.forEach((l, i) => add({
        learner: l, kind: "demerit", category: "Fighting", date: dayFor("fight", l, i), note: FIGHT_NOTES[i % FIGHT_NOTES.length]!,
        staffNote: "Both families to be seen by the deputy head.",
        followUp: i === 0 ? { action: "parent_meeting", status: "resolved", parentNotified: true } : { action: "detention", status: "open", parentNotified: true },
      }));
      const incidentLearners = [...repeat, ...occasional].filter((l) => !young(l) && !seriousFor.includes(l)).slice(0, INCIDENT_NOTES.length);
      incidentLearners.forEach((l, i) => add({
        learner: l, kind: "incident", category: null, severity: "major", date: dayFor("incident", l, i), note: INCIDENT_NOTES[i]!,
        staffNote: ctx.pick(STAFF_NOTES, "beh-incident-staff", l.id),
        followUp: { action: (["warning", "detention", "counsellor", "parent_called"] as const)[i % 4]!, status: i % 2 === 0 ? "resolved" : "open", parentNotified: i % 2 === 0 },
      }));

      // ---- two entries recorded by mistake and voided
      for (const p of planned.filter((x) => x.kind === "merit" && !x.subjectId).slice(0, 2)) p.voidReason = "Recorded against the wrong learner";

      // ---- what is already there
      const existing = await readAll(ctx, "/v1/tenants/{tenantId}/behaviour/entries", {}, "entries", { include_voided: true });
      const have = new Set(existing.map((e) => `${e.learner_id}|${e.occurred_on}|${e.kind}|${e.category_name ?? "-"}`));
      const todo = planned.filter((p) => !have.has(p.key));

      // Only the behaviour notices (one-person announcements headed "Serious incident: ..." or "About ..."): other modules may add their own announcements meanwhile.
      const countAnnouncements = async () =>
        (await readAll(ctx, "/v1/tenants/{tenantId}/communications/announcements", {}, "announcements")).filter(
          (a) => a.audience?.kind === "user" && /^(Serious incident: |About )/.test(String(a.subject)),
        ).length;
      const before = await countAnnouncements();

      let voided = 0, followed = 0;
      const made = await ctx.pool(todo, 3, async (p) => {
        const r = await ctx.client.post("/v1/tenants/{tenantId}/behaviour/entries", {
          ...ctx.t,
          body: {
            learner_ids: [p.learner.id], kind: p.kind, category_id: p.category ? catId.get(`${p.kind === "merit" ? "merit" : "demerit"}|${p.category}`)! : null,
            note: p.note, occurred_on: p.date,
            ...(p.staffNote ? { staff_note: p.staffNote } : {}),
            ...(p.subjectId ? { subject_id: p.subjectId } : {}),
            ...(p.severity ? { severity: p.severity } : {}),
          },
        });
        const entryId = r.entry_ids[0]!;
        if (p.followUp) {
          await ctx.client.put("/v1/tenants/{tenantId}/behaviour/entries/{entryId}/incident", {
            path: { tenantId: ctx.tenantId, entryId }, tenantId: ctx.tenantId,
            body: { action_taken: p.followUp.action, follow_up_status: p.followUp.status, parent_notified: p.followUp.parentNotified },
          });
          followed++;
        }
        if (p.voidReason) {
          await ctx.client.post("/v1/tenants/{tenantId}/behaviour/entries/{entryId}/void", {
            path: { tenantId: ctx.tenantId, entryId }, tenantId: ctx.tenantId, body: { reason: p.voidReason },
          });
          voided++;
        }
      });

      const after = await countAnnouncements();
      if (after !== before) throw new Error(`behaviour notices went from ${before} to ${after}: something was notified (${made} entries made)`);
      const kinds = (k: string) => planned.filter((p) => p.kind === k).length;
      return `${made} added of ${todo.length} missing (${planned.length} planned: ${kinds("merit")} merits, ${kinds("demerit")} demerits, ${kinds("incident")} incidents; ${seriousFor.length} serious); ${followed} follow-ups, ${voided} voided; behaviour notices ${before} -> ${after}`;
    });

    // ---------------------------------------------------------------- do the points and the classes read sensibly?
    await ctx.step("points check", async () => {
      const pts = await readAll(ctx, "/v1/tenants/{tenantId}/behaviour/points", {}, "learners");
      const withAny = pts.filter((p) => p.merit_points > 0 || p.demerit_points < 0);
      const byBalance = [...pts].sort((a, b) => (b.balance ?? 0) - (a.balance ?? 0));
      const top = byBalance.slice(0, 2).map((p) => `${p.full_name} ${p.balance}`).join(", ");
      const low = byBalance.slice(-2).map((p) => `${p.full_name} ${p.balance}`).join(", ");
      const classes = (await get("/v1/tenants/{tenantId}/behaviour/classes", ctx.t)).classes as Row[];
      return `${pts.length} learners listed, ${withAny.length} with points; highest ${top}; lowest ${low}; ${classes.length} classes`;
    });
  },
};
export default mod;
