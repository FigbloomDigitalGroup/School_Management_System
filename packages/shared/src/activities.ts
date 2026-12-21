import { apiLoadLearnerActivities } from "./api/parentApi";
import { apiListActivityEvents } from "./api/modulesApi";
import { settlePool } from "./api/pool";
import { NotOnApiError } from "./capabilities";
import * as activitiesApi from "./api/activitiesApi";
import type { AdminAccess } from "./adminAreas";

/**
 * Sports and co-curricular activities (supabase/migrations/20261027070000_activities.sql).
 *
 * The office runs the list of clubs, teams and societies and names their
 * patrons; a patron keeps the members and the events (fixtures,
 * competitions, trips, performances) and records the results. Families see
 * their own child's clubs, what's coming up and what they've won.
 */

export type ActivityCategory = "sport" | "club" | "arts" | "other";
export type EventKind = "fixture" | "competition" | "trip" | "performance" | "other";
export type EventLevel = "school" | "inter_house" | "zonal" | "sub_county" | "county" | "regional" | "national" | "international";
export type EventStatus = "scheduled" | "completed" | "cancelled";
export type EventOutcome = "won" | "drew" | "lost";
export type Award = "gold" | "silver" | "bronze" | "trophy" | "certificate" | "other";

export const ACTIVITY_CATEGORY_LABEL: Record<ActivityCategory, string> = {
  sport: "Sport",
  club: "Club or society",
  arts: "Music, drama or arts",
  other: "Other",
};

export const EVENT_KIND_LABEL: Record<EventKind, string> = {
  fixture: "Match or fixture",
  competition: "Competition",
  trip: "Trip",
  performance: "Performance or festival",
  other: "Other",
};

/** The Kenya school games / music and drama festival ladder, bottom to top. */
export const EVENT_LEVEL_LABEL: Record<EventLevel, string> = {
  school: "Within the school",
  inter_house: "Inter-house",
  zonal: "Zonal",
  sub_county: "Sub-county",
  county: "County",
  regional: "Regional",
  national: "National",
  international: "International",
};

export const EVENT_STATUS_LABEL: Record<EventStatus, string> = {
  scheduled: "Coming up",
  completed: "Done",
  cancelled: "Cancelled",
};

export const OUTCOME_LABEL: Record<EventOutcome, string> = { won: "Won", drew: "Drew", lost: "Lost" };

export const AWARD_LABEL: Record<Award, string> = {
  gold: "Gold",
  silver: "Silver",
  bronze: "Bronze",
  trophy: "Trophy",
  certificate: "Certificate",
  other: "Award",
};

export interface ActivityRow {
  id: string;
  tenantId: string;
  name: string;
  category: ActivityCategory;
  description: string;
  meetingSchedule: string;
  active: boolean;
  patrons: { id: string; name: string }[];
  /** The activity fee (a fee whose source is activity) this activity is billed under; null = not billed. Present when the API sent it (apps/api migration 185). */
  feeId?: string | null;
  /** The activity's own price in cents (whole shillings), replacing the fee item's amount for its members; null = the fee item's amount. Present with `feeId`. */
  priceMinor?: number | null;
}

export interface ActivityEventRow {
  id: string;
  activityId: string;
  title: string;
  kind: EventKind;
  level: EventLevel | null;
  startsAt: string;
  endsAt: string | null;
  venue: string;
  opponent: string;
  status: EventStatus;
  score: string;
  outcome: EventOutcome | null;
  position: number | null;
  notes: string;
  notifiedAt: string | null;
}

export interface MemberRow {
  studentId: string;
  name: string;
  className: string;
  role: string | null;
  joinedOn: string;
  /** True when the person may not read learners, so `name` is a stand-in and the row cannot be told apart from the others. */
  nameHidden?: boolean;
}

export interface ParticipantRow {
  studentId: string;
  name: string;
  className: string;
  award: Award | null;
  position: number | null;
  achievement: string | null;
}

type Checked<T> = { ok: true; value: T } | { ok: false; message: string };

// ---------------------------------------------------------------- pure

export interface ActivityInput {
  name: string;
  category: ActivityCategory;
  description: string;
  meetingSchedule: string;
  /** API only. The activity fee to bill the members under; `null` takes the fee away (and the price with it). Left out = unchanged. Needs the Fees write permission. */
  feeId?: string | null;
  /** API only. The activity's own price in cents (whole shillings, more than 0); `null` = the fee item's amount. Needs a fee. */
  priceMinor?: number | null;
}

export function validateActivity(input: ActivityInput): Checked<ActivityInput> {
  const name = input.name.trim();
  if (!name) return { ok: false, message: "Give the activity a name." };
  if (name.length > 120) return { ok: false, message: "Keep the name under 120 characters." };
  if (!(input.category in ACTIVITY_CATEGORY_LABEL)) return { ok: false, message: "Choose what kind of activity it is." };
  const description = input.description.trim();
  if (description.length > 2000) return { ok: false, message: "Keep the description under 2,000 characters." };
  const meetingSchedule = input.meetingSchedule.trim();
  if (meetingSchedule.length > 300) return { ok: false, message: "Keep the meeting times under 300 characters." };
  if (input.priceMinor !== undefined && input.priceMinor !== null) {
    if (!Number.isSafeInteger(input.priceMinor) || input.priceMinor <= 0 || input.priceMinor % 100 !== 0) return { ok: false, message: "Give the price in whole shillings, more than 0." };
    if (!input.feeId) return { ok: false, message: "Choose the fee before giving the activity its own price." };
  }
  return {
    ok: true,
    value: {
      name, category: input.category, description, meetingSchedule,
      ...(input.feeId === undefined ? {} : { feeId: input.feeId }),
      ...(input.priceMinor === undefined ? {} : { priceMinor: input.priceMinor }),
    },
  };
}

/** What the event form collects: a local date and times, as the inputs give them. */
export interface EventForm {
  activityId: string;
  title: string;
  kind: EventKind;
  level: EventLevel | "";
  /** YYYY-MM-DD */
  date: string;
  /** HH:MM */
  startTime: string;
  /** HH:MM, or "" for no set end */
  endTime: string;
  venue: string;
  opponent: string;
  status: EventStatus;
  score: string;
  outcome: EventOutcome | "";
  position: string;
  notes: string;
}

export interface EventInput {
  activityId: string;
  title: string;
  kind: EventKind;
  level: EventLevel | null;
  startsAt: string;
  endsAt: string | null;
  venue: string;
  opponent: string;
  status: EventStatus;
  score: string;
  outcome: EventOutcome | null;
  position: number | null;
  notes: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Turns the form into a row, with the times read in the device's own time zone (the school's). */
export function validateEvent(f: EventForm): Checked<EventInput> {
  if (!f.activityId) return { ok: false, message: "Choose the activity." };
  const title = f.title.trim();
  if (!title) return { ok: false, message: "Give the event a title, e.g. \"Football vs Kakamega School\"." };
  if (title.length > 160) return { ok: false, message: "Keep the title under 160 characters." };
  if (!DATE_RE.test(f.date)) return { ok: false, message: "Choose the date." };
  if (!TIME_RE.test(f.startTime)) return { ok: false, message: "Give the start time." };
  if (f.endTime && !TIME_RE.test(f.endTime)) return { ok: false, message: "That end time isn't a time of day." };
  if (f.endTime && f.endTime < f.startTime) return { ok: false, message: "The event can't end before it starts." };
  if (f.venue.trim().length > 200 || f.opponent.trim().length > 200) return { ok: false, message: "Keep the venue and opponent under 200 characters." };
  if (f.score.trim().length > 120) return { ok: false, message: "Keep the score under 120 characters." };
  if (f.notes.trim().length > 4000) return { ok: false, message: "Keep the notes under 4,000 characters." };
  let position: number | null = null;
  if (f.position.trim()) {
    position = Number(f.position.trim());
    if (!Number.isInteger(position) || position < 1 || position > 1000) return { ok: false, message: "Position is a place like 1, 2 or 3." };
  }
  const result = f.status === "completed";
  return {
    ok: true,
    value: {
      activityId: f.activityId,
      title,
      kind: f.kind,
      level: f.level || null,
      startsAt: new Date(`${f.date}T${f.startTime}`).toISOString(),
      endsAt: f.endTime ? new Date(`${f.date}T${f.endTime}`).toISOString() : null,
      venue: f.venue.trim(),
      opponent: f.opponent.trim(),
      status: f.status,
      // a result only means something once it's been played
      score: result ? f.score.trim() : "",
      outcome: result ? f.outcome || null : null,
      position: result ? position : null,
      notes: f.notes.trim(),
    },
  };
}

const pad = (n: number) => String(n).padStart(2, "0");

/** An event back into the form's local date and times. */
export function eventToForm(e: ActivityEventRow): EventForm {
  const start = new Date(e.startsAt);
  const end = e.endsAt ? new Date(e.endsAt) : null;
  return {
    activityId: e.activityId,
    title: e.title,
    kind: e.kind,
    level: e.level ?? "",
    date: `${start.getFullYear()}-${pad(start.getMonth() + 1)}-${pad(start.getDate())}`,
    startTime: `${pad(start.getHours())}:${pad(start.getMinutes())}`,
    endTime: end ? `${pad(end.getHours())}:${pad(end.getMinutes())}` : "",
    venue: e.venue,
    opponent: e.opponent,
    status: e.status,
    score: e.score,
    outcome: e.outcome ?? "",
    position: e.position ? String(e.position) : "",
    notes: e.notes,
  };
}

/** 1st, 2nd, 3rd, 4th, 11th, 12th, 13th, 21st ... */
export function ordinal(n: number): string {
  const tens = n % 100;
  if (tens >= 11 && tens <= 13) return `${n}th`;
  return `${n}${({ 1: "st", 2: "nd", 3: "rd" } as Record<number, string>)[n % 10] ?? "th"}`;
}

/** "Won 2-1", "3rd place", "Won 2-1 · 1st", or "" before there's a result. */
export function eventResultLabel(e: Pick<ActivityEventRow, "status" | "score" | "outcome" | "position">): string {
  if (e.status !== "completed") return "";
  const parts: string[] = [];
  const head = [e.outcome ? OUTCOME_LABEL[e.outcome] : "", e.score].filter(Boolean).join(" ");
  if (head) parts.push(head);
  if (e.position) parts.push(e.outcome || e.score ? ordinal(e.position) : `${ordinal(e.position)} place`);
  return parts.join(" · ");
}

/**
 * Coming up (soonest first) and already happened (newest first). An event
 * stays "coming up" until it has ended -- or, with no end time, until the
 * end of its day -- unless it was cancelled or its result is in.
 */
export function splitEvents<T extends Pick<ActivityEventRow, "startsAt" | "endsAt" | "status">>(events: T[], now: Date = new Date()): { upcoming: T[]; past: T[] } {
  const upcoming: T[] = [];
  const past: T[] = [];
  for (const e of events) {
    const start = new Date(e.startsAt);
    const over = e.endsAt ? new Date(e.endsAt) : new Date(start.getFullYear(), start.getMonth(), start.getDate() + 1);
    if (e.status === "scheduled" && over > now) upcoming.push(e);
    else past.push(e);
  }
  upcoming.sort((a, b) => a.startsAt.localeCompare(b.startsAt));
  past.sort((a, b) => b.startsAt.localeCompare(a.startsAt));
  return { upcoming, past };
}

/** Whether a participant row is something to show off: a medal, a place or a named achievement. */
export function isAchievement(p: Pick<ParticipantRow, "award" | "position" | "achievement">): boolean {
  return !!(p.award || p.position || p.achievement);
}

/** "Gold · 400 m" / "2nd place" / "Best actor". */
export function achievementLabel(p: Pick<ParticipantRow, "award" | "position" | "achievement">): string {
  const parts: string[] = [];
  if (p.award) parts.push(AWARD_LABEL[p.award]);
  if (p.position && !(p.award && ["gold", "silver", "bronze"].includes(p.award))) parts.push(`${ordinal(p.position)} place`);
  if (p.achievement) parts.push(p.achievement);
  return parts.join(" · ");
}

/** "Sat 2 Nov, 2:00 pm" (to 4:30 pm). */
export function formatEventWhen(e: Pick<ActivityEventRow, "startsAt" | "endsAt">): string {
  const start = new Date(e.startsAt);
  const day = start.toLocaleDateString("en-GB", { weekday: "short", day: "numeric", month: "short" });
  const time = (d: Date) => d.toLocaleTimeString("en-GB", { hour: "numeric", minute: "2-digit", hour12: true });
  return e.endsAt ? `${day}, ${time(start)} to ${time(new Date(e.endsAt))}` : `${day}, ${time(start)}`;
}

/** The announcement the participants' families get about an upcoming event. */
export function eventNotice(e: Pick<ActivityEventRow, "title" | "startsAt" | "endsAt" | "venue" | "opponent" | "level" | "notes">, activityName: string): { subject: string; body: string } {
  const lines = [
    `Coming up for ${activityName}: ${e.title}.`,
    `When: ${formatEventWhen(e)}`,
    e.venue ? `Where: ${e.venue}` : "",
    e.opponent ? `Against / hosted by: ${e.opponent}` : "",
    e.level ? `Level: ${EVENT_LEVEL_LABEL[e.level]}` : "",
    e.notes ? `\n${e.notes}` : "",
  ].filter(Boolean);
  return { subject: `${activityName}: ${e.title}`, body: lines.join("\n") };
}

/** Which ids to add and remove to turn `current` into `wanted`. */
export function diffIds(current: Iterable<string>, wanted: Iterable<string>): { add: string[]; remove: string[] } {
  const have = new Set(current);
  const want = new Set(wanted);
  return { add: [...want].filter((id) => !have.has(id)), remove: [...have].filter((id) => !want.has(id)) };
}

/** Every activity in the school with its patrons, by name. */
export async function fetchActivities(tenantId: string): Promise<ActivityRow[]> {
  return activitiesApi.apiFetchActivities(tenantId);
}

/** The activities this teacher is a patron of. On the API this is worked out from the patron lists (it has no "mine" read). */
export async function fetchMyPatronActivityIds(teacherId: string): Promise<Set<string>> {
  return activitiesApi.apiFetchMyPatronActivityIds(teacherId);
}

/** How many learners are in each activity (staff only: families can't count other people's children). */
export async function fetchMemberCounts(tenantId: string): Promise<Map<string, number>> {
  return activitiesApi.apiFetchMemberCounts(tenantId);
}

type ApiEventRow = {
  id: string;
  activity_id: string;
  title: string;
  kind?: string;
  event_date: string;
  location?: string | null;
  description?: string | null;
  results_summary?: string | null;
};

function activityEventFromApi(e: ApiEventRow): ActivityEventRow {
  const kind = e.kind && e.kind in EVENT_KIND_LABEL ? (e.kind as EventKind) : "other";
  const startsAt = e.event_date.includes("T") ? e.event_date : `${e.event_date}T09:00:00Z`;
  return {
    id: e.id,
    activityId: e.activity_id,
    title: e.title,
    kind,
    level: null,
    startsAt,
    endsAt: null,
    venue: e.location ?? "",
    opponent: "",
    status: e.results_summary ? "completed" : "scheduled",
    score: e.results_summary ?? "",
    outcome: null,
    position: null,
    notes: e.description ?? "",
    notifiedAt: null,
  };
}

/** Events in the school, optionally for one activity. */
export async function fetchActivityEvents(tenantId: string, activityId?: string): Promise<ActivityEventRow[]> {
  if (activityId) {
    const { events } = await apiListActivityEvents(activityId, tenantId);
    return (events as ApiEventRow[])
      .map(activityEventFromApi)
      .sort((a, b) => b.startsAt.localeCompare(a.startsAt));
  }
  const activities = await activitiesApi.apiFetchActivities(tenantId, { patrons: false });
  if (!activities.length) return [];
  const settled = await settlePool(activities, activitiesApi.ACTIVITY_WRITE_CONCURRENCY, (a) =>
    apiListActivityEvents(a.id, tenantId),
  );
  const all: ActivityEventRow[] = [];
  for (const s of settled) {
    if (s.ok) {
      for (const ev of s.value.events as ApiEventRow[]) all.push(activityEventFromApi(ev));
    } else {
      throw s.error;
    }
  }
  return all.sort((a, b) => b.startsAt.localeCompare(a.startsAt));
}

export async function fetchActivityMembers(activityId: string): Promise<MemberRow[]> {
  return activitiesApi.apiFetchActivityMembers(activityId);
}

export async function fetchEventParticipants(eventId: string): Promise<ParticipantRow[]> {
  throw new NotOnApiError("Event participants");
}

export interface LearnerOption { id: string; name: string; className: string; admissionNo: string }

/** Every active learner, for the member and participant pickers. */
export async function fetchActiveLearners(tenantId: string): Promise<LearnerOption[]> {
  return activitiesApi.apiFetchActiveLearners(tenantId);
}

/** The school's teachers, for the patron picker. */
export async function fetchTeachers(tenantId: string): Promise<{ id: string; name: string }[]> {
  return activitiesApi.apiFetchTeachers(tenantId);
}

// ---------------------------------------------------------------- one learner

export interface LearnerAchievement extends Pick<ParticipantRow, "award" | "position" | "achievement"> {
  event: ActivityEventRow;
  activityName: string;
}

export interface LearnerActivities {
  clubs: { activity: ActivityRow; role: string | null; joinedOn: string }[];
  /** Events of their clubs, and any other event they're down for, still to come. */
  upcoming: (ActivityEventRow & { activityName: string; takingPart: boolean })[];
  achievements: LearnerAchievement[];
  /** The API office view searches a bounded number of activities; present when some memberships could not be checked. */
  partial?: { searched: number; total: number };
}

/** The API only offers the office view to full administrators and Activities area holders. Supabase keeps its existing card. */
export function mayReadLearnerActivities(access: AdminAccess): boolean {
  return access === "all" || access.includes("activities");
}

/** A learner's clubs, what's coming up for them, and what they've won. Works for staff and for the learner's own family. */
export async function loadLearnerActivities(tenantId: string, studentId: string, now: Date = new Date()): Promise<LearnerActivities> {
  // On the API this is the family read (clubs and teams only); the office reads a learner's activities another way (the Activities page).
  return apiLoadLearnerActivities(studentId);


  // Their clubs' events, plus any event they're down for in a club they're not in.


}

/** Office-side learner card. The API has no staff-to-learner activities endpoint, so it composes clubs and members. */
export async function loadLearnerActivitiesForOffice(tenantId: string, studentId: string, now: Date = new Date()): Promise<LearnerActivities> {
  return activitiesApi.apiLoadLearnerActivitiesForOffice(tenantId, studentId);
}

// ---------------------------------------------------------------- one term, for report cards

/** A learner's clubs and what they won in one term: the report card's activities section. */
export interface TermActivities {
  /** Clubs, teams and societies they were in by the end of the term, by name, with their role. */
  clubs: { name: string; role: string | null }[];
  /** Medals, places and awards at events held in the term, oldest first. */
  achievements: { date: string; activity: string; event: string; level: EventLevel | null; result: string }[];
}

export interface TermActivityRows {
  memberships: { studentId: string; activityName: string; activityActive: boolean; role: string | null; joinedOn: string }[];
  events: (Pick<ActivityEventRow, "id" | "title" | "level" | "startsAt" | "status" | "score" | "outcome" | "position"> & { activityName: string })[];
  participants: { studentId: string; eventId: string; award: Award | null; position: number | null; achievement: string | null }[];
}

/** The day an event falls on where the office is, as YYYY-MM-DD (term dates are local days). */
const localDay = (iso: string) => {
  const d = new Date(iso);
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
};

/**
 * Each learner's term on the report card, keyed by learner. A learner with
 * no club and nothing won has no entry at all, so their card has no section.
 *
 * A club counts if it is still running and they had joined by the term's
 * last day. An achievement is their own medal, place or award at an event
 * dated in the term (what their profile shows), or, when they took part
 * without one, their team's win or podium place. Losses and cancelled events
 * are left off: this is a record of what they achieved.
 */
export function termActivities(rows: TermActivityRows, term: { startsOn: string; endsOn: string }): Map<string, TermActivities> {
  const out = new Map<string, TermActivities>();
  const entry = (id: string) => {
    let e = out.get(id);
    if (!e) { e = { clubs: [], achievements: [] }; out.set(id, e); }
    return e;
  };

  for (const m of rows.memberships) {
    if (m.activityActive && m.joinedOn <= term.endsOn) entry(m.studentId).clubs.push({ name: m.activityName, role: m.role?.trim() || null });
  }

  const events = new Map(rows.events
    .filter((e) => e.status !== "cancelled")
    .map((e) => [e.id, { ...e, day: localDay(e.startsAt) }] as const)
    .filter(([, e]) => e.day >= term.startsOn && e.day <= term.endsOn));
  for (const p of rows.participants) {
    const e = events.get(p.eventId);
    if (!e) continue;
    const teamPlaced = e.status === "completed" && (e.outcome === "won" || (e.position !== null && e.position <= 3));
    const result = isAchievement(p) ? achievementLabel(p) : teamPlaced ? eventResultLabel(e) : "";
    if (result) entry(p.studentId).achievements.push({ date: e.day, activity: e.activityName, event: e.title, level: e.level, result });
  }

  for (const e of out.values()) {
    e.clubs.sort((a, b) => a.name.localeCompare(b.name));
    e.achievements.sort((a, b) => a.date.localeCompare(b.date) || a.event.localeCompare(b.event));
  }
  return out;
}

/** "Football (Captain), Drama club": a card's clubs on one line. */
export function clubsLine(clubs: TermActivities["clubs"]): string {
  return clubs.map((c) => (c.role ? `${c.name} (${c.role})` : c.name)).join(", ");
}

/** Every learner's clubs and achievements for one term, for a class's report cards. Staff only (the rows are per learner). */
export async function loadTermActivities(
  tenantId: string, studentIds: string[], term: { startsOn: string; endsOn: string },
): Promise<Map<string, TermActivities>> {
  throw new NotOnApiError("Term activities");
  // A day either side, since starts_at is a moment and the term's days are local; termActivities() trims to the days.
  type PartDb = { student_id: string; event_id: string; award: Award | null; position: number | null; achievement: string | null };

}

// ---------------------------------------------------------------- writing

export async function createActivity(tenantId: string, input: ActivityInput): Promise<string> {
  return activitiesApi.apiCreateActivity(tenantId, input);
}

/** A patron may only send description and meetingSchedule; the database refuses the rest. */
export async function updateActivity(id: string, patch: Partial<ActivityInput> & { active?: boolean }): Promise<void> {
  return activitiesApi.apiUpdateActivity(id, patch);
}

/** On the API this ARCHIVES the activity (owner decision N10): it leaves the lists and the family read, and is kept. */
export async function deleteActivity(id: string): Promise<void> {
  return activitiesApi.apiArchiveActivity(id);
}

export async function setActivityPatrons(tenantId: string, activityId: string, current: string[], wanted: string[]): Promise<void> {
  return activitiesApi.apiSetActivityPatrons(tenantId, activityId, current, wanted);
}

/**
 * `opts.replace` (API only): a learner already in another activity charged the same fee is taken out of it and put in this one. Without it
 * the API refuses (409) and this throws an ActivityFeeConflictError (api/activitiesApi) saying where they are.
 */
export async function addActivityMembers(tenantId: string, activityId: string, studentIds: string[], opts: { replace?: boolean } = {}): Promise<void> {
  return activitiesApi.apiAddActivityMembers(tenantId, activityId, studentIds, opts);
}

export async function removeActivityMember(activityId: string, studentId: string): Promise<void> {
  return activitiesApi.apiRemoveActivityMember(activityId, studentId);
}

export async function setMemberRole(activityId: string, studentId: string, role: string): Promise<void> {
  return activitiesApi.apiSetMemberRole(activityId, studentId, role);
}

/** Saves a new event (no id) or changes one; returns its id. tenant_id is filled in by the database from the activity. */
export async function saveActivityEvent(tenantId: string, input: EventInput, id?: string): Promise<string> {
  throw new NotOnApiError("Activity events");
}

export async function deleteActivityEvent(id: string): Promise<void> {
  throw new NotOnApiError("Deleting an activity event");
}

export async function setEventParticipants(tenantId: string, eventId: string, current: string[], wanted: string[]): Promise<void> {
  throw new NotOnApiError("Event participants");
}

export async function saveParticipantResult(eventId: string, studentId: string, r: { award: Award | null; position: number | null; achievement: string }): Promise<void> {
  throw new NotOnApiError("Event participant results");
}

/**
 * Tells the participants' families (and the participants who have a login)
 * about an event: an in-app announcement to exactly those people, then a
 * push. The announcement is the part that matters; a push failure comes
 * back for the caller to show, it doesn't undo anything.
 */
export async function notifyEventFamilies(input: {
  tenantId: string; authorId: string; event: ActivityEventRow; activityName: string;
}): Promise<{ reached: number; pushError: string | null }> {
  throw new NotOnApiError("Event family notifications");


}
