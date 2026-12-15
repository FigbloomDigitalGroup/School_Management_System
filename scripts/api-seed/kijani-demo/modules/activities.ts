import type { Ctx, Row } from "../lib";
import type { DemoModule } from "./types";

/**
 * Activities: clubs and sports with their patrons, members and a few events inside the term. Additive: an activity is found by
 * name, a member by learner, an event by title + date; nothing existing is edited.
 *
 * Patrons: the API only takes a patron who has a LOGIN (a teacher or school-admin membership). Of the staff only Daniel Kiprop
 * (the demo teacher) has one, and logins can only be made by invitations, which the seeder never sends. So Daniel is the patron of
 * the two clubs below; for every other activity the patron is named in the description (the real patron cannot be linked).
 * A member's "joined on" date is stamped by the API as the day the row is made (it cannot be set).
 */

type Category = "sport" | "club" | "arts" | "other";
type EventKind = "fixture" | "competition" | "trip" | "performance" | "award" | "other";

interface EventDef {
  title: string;
  kind: EventKind;
  /** Where in the term (0 = first school day, 1 = last school day so far). */
  at: number;
  location: string;
  description: string;
  results?: string;
}

interface ActivityDef {
  name: string;
  category: Category;
  description: string;
  meeting_schedule: string;
  /** Learner levels that may join: 0 = PP1/PP2, then the Grade number. */
  minLevel: number;
  maxLevel: number;
  /** Who is more likely to join. */
  lean?: "male" | "female";
  size: number;
  /** Roles for the first members, best-ranked first; the rest have none. */
  roles: string[];
  /** Daniel Kiprop is the only staff member with a login, so only his clubs can have a patron row. */
  patronDaniel?: boolean;
  events: EventDef[];
}

const ACTIVITIES: ActivityDef[] = [
  {
    name: "Football",
    category: "sport",
    description: "School football team and practice squad, boys and girls from Grade 5. Patron: Joel Kibet (games and clubs patron).",
    meeting_schedule: "Tuesdays and Thursdays, 4:00 pm to 5:15 pm, school field",
    minLevel: 5, maxLevel: 12, lean: "male", size: 22,
    roles: ["Captain", "Vice captain", "Goalkeeper"],
    events: [
      { title: "Friendly match against Mwangaza Academy", kind: "fixture", at: 0.14, location: "School field", description: "Home friendly to pick the team for the league.", results: "Won 3-1." },
      { title: "Sub-county schools league: round 2", kind: "competition", at: 0.42, location: "Ndarugu Grounds", description: "Away round 2 of the sub-county league.", results: "Drew 1-1 and went through on goal difference." },
      { title: "Grade 8 v Grade 10 house match", kind: "fixture", at: 0.64, location: "School field", description: "Friendly between the two senior classes during games time.", results: "Grade 10 won 2-0." },
      { title: "End of term football awards", kind: "award", at: 0.95, location: "Assembly hall", description: "Most improved player and best defender, announced at assembly.", results: "Awards given for most improved player and best defender." },
    ],
  },
  {
    name: "Netball",
    category: "sport",
    description: "Netball squad for girls from Grade 5, with a mixed practice group. Patron: Joel Kibet (games and clubs patron).",
    meeting_schedule: "Wednesdays and Fridays, 4:00 pm to 5:00 pm, netball court",
    minLevel: 5, maxLevel: 12, lean: "female", size: 18,
    roles: ["Captain", "Vice captain"],
    events: [
      { title: "Netball trials", kind: "other", at: 0.08, location: "Netball court", description: "Open trials for the term's squad." },
      { title: "Friendly against Ridgeview Primary", kind: "fixture", at: 0.33, location: "Ridgeview Primary", description: "Away friendly.", results: "Lost 14-17." },
      { title: "Sub-county netball tournament", kind: "competition", at: 0.58, location: "Ndarugu Grounds", description: "One-day sub-county tournament.", results: "Reached the semi-final; placed 3rd." },
    ],
  },
  {
    name: "Drama and Music",
    category: "arts",
    description: "Choir, traditional dance and the term's play. Patron: Njeri Kamau (PE and creative arts teacher).",
    meeting_schedule: "Mondays, 4:00 pm to 5:00 pm, assembly hall",
    minLevel: 3, maxLevel: 12, size: 20,
    roles: ["Choir leader", "Narrator", "Stage manager"],
    events: [
      { title: "Class talent show", kind: "performance", at: 0.28, location: "Assembly hall", description: "Songs, poems and short skits from all classes." },
      { title: "Sub-county music festival: folk song and choral verse", kind: "competition", at: 0.55, location: "Ridgeview Primary", description: "Junior folk song and choral verse entries.", results: "Choral verse placed 2nd; folk song went through to the county round." },
      { title: "Term play: The Hare and the Hyena", kind: "performance", at: 0.86, location: "Assembly hall", description: "Play shown to parents and the school on closing week." },
    ],
  },
  {
    name: "Debating",
    category: "club",
    description: "Public speaking and debate for the upper classes. Patron: Daniel Kiprop.",
    meeting_schedule: "Thursdays, 1:30 pm to 2:15 pm, Grade 8 classroom",
    minLevel: 7, maxLevel: 12, size: 12, patronDaniel: true,
    roles: ["Chairperson", "Secretary", "Speaker"],
    events: [
      { title: "Practice debate: should phones be allowed in school?", kind: "other", at: 0.2, location: "Grade 8 classroom", description: "In-house debate to choose the team." },
      { title: "Inter-school debate: school lunches and learning", kind: "competition", at: 0.46, location: "Ridgeview Primary", description: "Inter-school debate against two other schools.", results: "Opposition won on points, 5 to 3; our team's best speaker was commended." },
      { title: "Public speaking workshop", kind: "other", at: 0.72, location: "Library", description: "Workshop on speaking confidently and structuring a speech." },
    ],
  },
  {
    name: "Science and Robotics Club",
    category: "club",
    description: "Hands-on experiments, simple robotics and the school science fair. Patron: Daniel Kiprop.",
    meeting_schedule: "Fridays, 1:30 pm to 2:30 pm, science room",
    minLevel: 5, maxLevel: 12, size: 15, patronDaniel: true,
    roles: ["Chairperson", "Project lead"],
    events: [
      { title: "Line-following robot workshop", kind: "other", at: 0.24, location: "Science room", description: "Building and testing a simple line-following robot." },
      { title: "School science fair", kind: "competition", at: 0.52, location: "Assembly hall", description: "Projects displayed and judged.", results: "Two projects shortlisted for the county science fair." },
      { title: "Trip to the county water works", kind: "trip", at: 0.74, location: "County water treatment works", description: "Learners see how water is treated and tested." },
    ],
  },
  {
    name: "Environment Club",
    category: "club",
    description: "Tree nursery, recycling and clean-ups. Patron: Kevin Cheruiyot (sciences and agriculture teacher).",
    meeting_schedule: "Wednesdays, 1:30 pm to 2:15 pm, school garden",
    minLevel: 3, maxLevel: 12, size: 20,
    roles: ["Chairperson", "Treasurer", "Nursery monitor"],
    events: [
      { title: "Tree planting day", kind: "other", at: 0.3, location: "School compound, east boundary", description: "Seedlings from the club's nursery planted along the fence.", results: "120 seedlings planted." },
      { title: "Shopping centre clean-up", kind: "trip", at: 0.5, location: "Ridge shopping centre", description: "Clean-up walk with gloves and sacks, supervised by teachers.", results: "Forty sacks of litter collected." },
      { title: "Environment day awards", kind: "award", at: 0.9, location: "Assembly hall", description: "Class awards for the cleanest compound and best recycling.", results: "Grade 5 Baobab won the cleanest class award." },
    ],
  },
  {
    name: "Scouts and Girl Guides",
    category: "other",
    description: "Scouts and Girl Guides troops meeting together, with community service and camping skills. Patrons: Ann Mutheu and Joel Kibet.",
    meeting_schedule: "Fridays, 3:15 pm to 4:15 pm, school field",
    minLevel: 4, maxLevel: 9, size: 16,
    roles: ["Troop leader", "Patrol leader"],
    events: [
      { title: "Investiture and promise ceremony", kind: "other", at: 0.1, location: "School field", description: "New members make their promise." },
      { title: "District scouts rally", kind: "competition", at: 0.6, location: "District headquarters", description: "Rally with marching, first aid and knots competitions.", results: "Placed 4th out of 9 schools." },
      { title: "Community service day at the children's home", kind: "trip", at: 0.8, location: "Hope Children's Home", description: "Painting, gardening and a donation of books." },
    ],
  },
];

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

const mod: DemoModule = {
  name: "activities",
  about: "clubs and sports, patrons, members, events",
  async run(ctx) {
    const get = ctx.client.get as unknown as GetFn;
    const idByName = new Map<string, string>();

    // ---------------------------------------------------------------- activities
    await ctx.step("activities", async () => {
      const have = await ctx.list("/v1/tenants/{tenantId}/activities", "activities");
      for (const a of have) idByName.set(String(a.name), a.id as string);
      let made = 0;
      for (const def of ACTIVITIES) {
        if (idByName.has(def.name)) continue;
        const r = await ctx.client.post("/v1/tenants/{tenantId}/activities", {
          ...ctx.t,
          body: { name: def.name, category: def.category, description: def.description, meeting_schedule: def.meeting_schedule },
        });
        idByName.set(def.name, r.activity.id);
        made++;
      }
      return `${made} added, ${idByName.size} in all`;
    });

    // ---------------------------------------------------------------- patrons
    await ctx.step("patrons", async () => {
      const daniel = ctx.staff.find((s) => s.full_name === "Daniel Kiprop" && s.userId);
      if (!daniel) return "Daniel Kiprop has no login here: no patron rows";
      let made = 0;
      for (const def of ACTIVITIES) {
        const activityId = idByName.get(def.name);
        if (!def.patronDaniel || !activityId) continue;
        const r = await get("/v1/tenants/{tenantId}/activities/{activityId}/patrons", { path: { tenantId: ctx.tenantId, activityId }, tenantId: ctx.tenantId });
        if ((r.patrons ?? []).some((p: Row) => p.teacher_user_id === daniel.userId)) continue;
        await ctx.client.post("/v1/tenants/{tenantId}/activities/{activityId}/patrons", {
          path: { tenantId: ctx.tenantId, activityId }, tenantId: ctx.tenantId, body: { teacher_user_id: daniel.userId },
        });
        made++;
      }
      return `${made} added (only Daniel Kiprop has a login; the other patrons are named in the descriptions)`;
    });

    // ---------------------------------------------------------------- members
    await ctx.step("members", async () => {
      const levelOf = new Map<string, number>();
      for (const l of ctx.learners) {
        const cls = ctx.classes.find((c) => c.id === ctx.classOf.get(l.id));
        if (!cls) continue;
        levelOf.set(l.id, cls.education_level === "pre_primary" ? 0 : Number(cls.form_level ?? 0));
      }
      let made = 0, total = 0;
      for (const def of ACTIVITIES) {
        const activityId = idByName.get(def.name);
        if (!activityId) continue;
        const existing = new Set((await readAll(ctx, "/v1/tenants/{tenantId}/activities/{activityId}/members", { activityId }, "members")).map((m) => m.learner_id as string));
        const eligible = ctx.learners.filter((l) => {
          const lv = levelOf.get(l.id);
          return lv !== undefined && lv >= def.minLevel && lv <= def.maxLevel;
        });
        // A stable ranking: the same learners rank first on every run. A lean pushes the other gender down, never out.
        const ranked = eligible
          .map((l) => ({ l, score: ctx.rnd("activity-member", def.name, l.id) + (def.lean && l.gender && l.gender !== def.lean ? 0.55 : 0) }))
          .sort((a, b) => a.score - b.score)
          .slice(0, def.size);
        const todo = ranked.map((x, i) => ({ learnerId: x.l.id as string, role: def.roles[i] ?? null })).filter((x) => !existing.has(x.learnerId));
        total += ranked.length;
        made += await ctx.pool(todo, 4, async (x) => {
          await ctx.client.post("/v1/tenants/{tenantId}/activities/{activityId}/members", {
            path: { tenantId: ctx.tenantId, activityId }, tenantId: ctx.tenantId, body: { learner_id: x.learnerId, role: x.role },
          });
        });
      }
      return `${made} added (${total} members across ${ACTIVITIES.length} activities)`;
    });

    // ---------------------------------------------------------------- events
    await ctx.step("events", async () => {
      if (ctx.schoolDays.length === 0) return "no school days yet: no events";
      const dayAt = (f: number) => ctx.schoolDays[Math.min(ctx.schoolDays.length - 1, Math.floor(f * (ctx.schoolDays.length - 1)))]!;
      let made = 0;
      for (const def of ACTIVITIES) {
        const activityId = idByName.get(def.name);
        if (!activityId) continue;
        const r = await get("/v1/tenants/{tenantId}/activities/{activityId}/events", { path: { tenantId: ctx.tenantId, activityId }, tenantId: ctx.tenantId });
        const have = new Set((r.events ?? []).map((e: Row) => `${e.title}|${e.event_date}`));
        for (const ev of def.events) {
          const date = dayAt(ev.at);
          if (have.has(`${ev.title}|${date}`)) continue;
          await ctx.client.post("/v1/tenants/{tenantId}/activities/{activityId}/events", {
            path: { tenantId: ctx.tenantId, activityId }, tenantId: ctx.tenantId,
            body: { title: ev.title, kind: ev.kind, event_date: date, location: ev.location, description: ev.description, results_summary: ev.results ?? null },
          });
          made++;
        }
      }
      return `${made} added`;
    });
  },
};
export default mod;
