import type { ActivityInput, ActivityRow, LearnerActivities, LearnerOption, MemberRow } from "../activities";
import { diffIds } from "../activities";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { classNameByLearner, fetchLearnersById, tolerantRead } from "./learnerNamesApi";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import { activeTenantId, listLearners, listStaffMembers } from "./peopleApi";
import { settlePool } from "./pool";
import type { components } from "./schema";
import { assertMayRead } from "./sessionApi";

/**
 * Sports and co-curricular activities on apps/api: the API side of activities.ts.
 *
 * Differences from Supabase, handled here rather than in the screens:
 *  - `GET /activities` lists every activity that has not been archived (open and closed) and carries no patrons. Patrons come
 *    from `GET /activities/{id}/patrons`, one read per activity (four at a time), each patron by sign-in (user id) and name.
 *    `POST /activities/{id}/patrons` takes the sign-in of an active teacher or school administrator, so the picker lists the
 *    staff records that have a sign-in; `DELETE .../patrons/{teacherUserId}` takes one away (W1.4).
 *  - `PATCH /activities/{id}` changes the details and closes or reopens an activity (`active`). `DELETE /activities/{id}` does
 *    NOT delete: it archives (owner decision N10). The activity leaves the lists and the family read, nothing is removed, and
 *    there is no way back. A closed activity can still be changed and reopened, but a member or patron can only be ADDED to an
 *    open one (the API answers 404 "Activity not found").
 *  - `PATCH .../members/{learnerId}` changes a role (null clears it); `DELETE .../members/{learnerId}` removes the member for
 *    good (the link row is deleted, which the owner approved). Both need an unarchived activity.
 *  - There are no event endpoints (`events: false`, slice W2.22), so the fixtures, results and "tell families" parts are hidden
 *    and the shared functions behind them throw `NotOnApiError`.
 *  - `GET /activities/{id}/members` gives `learner_id`, `role` and `joined_on` with no name. Names come from the learner list
 *    (and a read each for archived ones), classes from the class memberships. Both need the People and Academics areas; for
 *    someone without them the member shows as "Learner (name not shown)".
 *  - An activity can be billed (apps/api migration 185, slice 3 of docs/handoffs/FEE-STRUCTURE-DESIGN.md): `fee_id` (an activity fee) and
 *    `price_minor` (its own price) come back on every read as `feeId` and `priceMinor`, and go out on create and update. Setting or changing
 *    either needs the Fees write permission as well (403 without it). A learner is in ONE activity per fee: adding one who is already in
 *    another activity of the same fee is refused (409), which is thrown here as an ActivityFeeConflictError naming where they are, and
 *    `replace: true` moves them instead.
 *  - Everything here is for school administrators and holders of the Activities area (`resource.activity.read` and `.write`).
 *    A plain teacher cannot read or change activities at all (403). The API gives a patron no more right than any other holder
 *    of the area, so "the activities I am patron of" is worked out here from the patron lists, and what a patron may change
 *    (the description, the meeting times and the members) is the screen's rule, not the API's.
 */

type ApiActivity = components["schemas"]["Activity"];
type ApiActivityMember = components["schemas"]["ActivityMember"];
type ApiActivityPatron = components["schemas"]["ActivityPatron"];

export const ACTIVITY_WRITE_CONCURRENCY = 4;
/** Limit the number of separate member lists the People card searches for one learner. */
export const LEARNER_CARD_ACTIVITY_LIMIT = 50;
const ACTIVITY_READ_CONCURRENCY = 4;

/** What a member is called when the person may not read learners. */
export const HIDDEN_MEMBER_NAME = "Learner (name not shown)";

export function activityFromApi(a: ApiActivity, patrons: ApiActivityPatron[] = []): ActivityRow {
  return {
    id: a.id,
    tenantId: a.tenant_id,
    name: a.name,
    // Keep every API category: its schema includes arts as well as sport, club and other.
    category: a.category,
    description: a.description,
    meetingSchedule: a.meeting_schedule,
    active: a.active,
    patrons: patrons.map((p) => ({ id: p.teacher_user_id, name: p.full_name })),
    // The fee and price are always sent by the API since migration 185; a server (or fixture) without them leaves them out, not null.
    ...(a.fee_id === undefined ? {} : { feeId: a.fee_id, priceMinor: a.price_minor ?? null }),
  };
}

async function listApiActivities(tenantId: string): Promise<ApiActivity[]> {
  // A plain teacher holds no Activities area, so the API would answer 403 (and audit it): the page shows "not open to teachers" instead.
  await assertMayRead(tenantId, "resource.activity.read", "Activities need the Activities area.");
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/activities", {
      path: { tenantId },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.activities, page: r.page };
  });
}

function listApiActivityMembers(tenantId: string, activityId: string): Promise<ApiActivityMember[]> {
  return listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/tenants/{tenantId}/activities/{activityId}/members", {
      path: { tenantId, activityId },
      query: { limit: API_PAGE_LIMIT, cursor },
      tenantId,
    });
    return { items: r.members, page: r.page };
  });
}

/** An activity's patrons by sign-in and name. There is no page: the API gives them all, by name. */
async function listApiActivityPatrons(tenantId: string, activityId: string): Promise<ApiActivityPatron[]> {
  const r = await apiClient().get("/v1/tenants/{tenantId}/activities/{activityId}/patrons", { path: { tenantId, activityId }, tenantId });
  return r.patrons;
}

const sameTurn = new Map<string, Promise<unknown>>();

/**
 * Calls made in the same turn share one read (the teacher page asks for the activities and for "mine" together, and both
 * need every patron list). A call made later, after a save, reads again, so it always sees the save.
 */
function readOnce<T>(key: string, read: () => Promise<T>): Promise<T> {
  const known = sameTurn.get(key);
  if (known) return known as Promise<T>;
  const p = read();
  sameTurn.set(key, p);
  void Promise.resolve().then(() => sameTurn.delete(key));
  return p;
}

const byName = (a: ActivityRow, b: ActivityRow) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id);

/** Every unarchived activity with its patrons. One that is archived between the list and its patron read is left out. */
async function readActivitiesWithPatrons(tenantId: string): Promise<ActivityRow[]> {
  const activities = await listApiActivities(tenantId);
  const settled = await settlePool(activities, ACTIVITY_READ_CONCURRENCY, async (a) => ({ a, patrons: await listApiActivityPatrons(tenantId, a.id) }));
  const rows: ActivityRow[] = [];
  for (const s of settled) {
    if (!s.ok) {
      if (isApiError(s.error) && s.error.code === "not_found") continue;
      throw s.error;
    }
    rows.push(activityFromApi(s.value.a, s.value.patrons));
  }
  return rows.sort(byName);
}

/** What a few writes say when some of them failed: how many went through, and the first reason. */
function partialFailure(results: { ok: boolean; error?: unknown }[], what: string, fallback: string, verb = "Added"): Error | null {
  const failed = results.filter((r) => !r.ok);
  if (failed.length === 0) return null;
  const done = results.length - failed.length;
  const first = failed[0]!.error;
  const why = first instanceof Error && first.message ? first.message : fallback;
  return new Error(done > 0 ? `${verb} ${done} of ${results.length} ${what} before one failed: ${why}` : why);
}

/** The school's activities, closed ones included and archived ones not. Patrons cost a read each; `patrons: false` skips them. */
export async function apiFetchActivities(tenantId: string, opts: { patrons?: boolean } = {}): Promise<ActivityRow[]> {
  if (opts.patrons === false) return (await listApiActivities(tenantId)).map((a) => activityFromApi(a)).sort(byName);
  return readOnce(`activities:${tenantId}`, () => readActivitiesWithPatrons(tenantId));
}

/** The activities this teacher is patron of, from the patron lists: the API has no "mine" read, and gives a patron no extra right. */
export async function apiFetchMyPatronActivityIds(teacherUserId: string): Promise<Set<string>> {
  const tenantId = activeTenantId();
  const rows = await readOnce(`activities:${tenantId}`, () => readActivitiesWithPatrons(tenantId));
  return new Set(rows.filter((a) => a.patrons.some((p) => p.id === teacherUserId)).map((a) => a.id));
}

/** Compose the office card from the school activity list and each activity's membership list. */
export async function apiLoadLearnerActivitiesForOffice(tenantId: string, learnerId: string): Promise<LearnerActivities> {
  const activities = await apiFetchActivities(tenantId, { patrons: false });
  const searchedActivities = activities.slice(0, LEARNER_CARD_ACTIVITY_LIMIT);
  const results = await settlePool(searchedActivities, ACTIVITY_READ_CONCURRENCY, async (activity) => ({
    activity,
    members: await listApiActivityMembers(tenantId, activity.id),
  }));
  const clubs: LearnerActivities["clubs"] = [];
  for (const result of results) {
    if (!result.ok) throw result.error;
    const member = result.value.members.find((item) => item.learner_id === learnerId);
    if (member) clubs.push({ activity: result.value.activity, role: member.role, joinedOn: member.joined_on });
  }
  return {
    clubs,
    upcoming: [],
    achievements: [],
    ...(activities.length > searchedActivities.length ? { partial: { searched: searchedActivities.length, total: activities.length } } : {}),
  };
}

/** One count for each activity: there is no count endpoint, so each activity's members are read (four at a time). */
export async function apiFetchMemberCounts(tenantId: string): Promise<Map<string, number>> {
  const activities = await listApiActivities(tenantId);
  const out = new Map<string, number>();
  const results = await settlePool(activities, ACTIVITY_WRITE_CONCURRENCY, async (a) => ({
    id: a.id,
    count: (await listApiActivityMembers(tenantId, a.id)).length,
  }));
  for (const r of results) {
    if (!r.ok) throw r.error;
    out.set(r.value.id, r.value.count);
  }
  return out;
}

export async function apiFetchActivityMembers(activityId: string): Promise<MemberRow[]> {
  const tenantId = activeTenantId();
  const [members, learners, classes] = await Promise.all([
    listApiActivityMembers(tenantId, activityId),
    tolerantRead(() => listLearners(tenantId, true), null),
    tolerantRead(() => classNameByLearner(tenantId), new Map<string, string>()),
  ]);
  const names = new Map<string, string>((learners ?? []).map((l) => [l.id, l.full_name]));
  if (learners) {
    // A member who has since been archived is not in the active list: read them one by one.
    const missing = members.map((m) => m.learner_id).filter((id) => !names.has(id));
    for (const [id, l] of await fetchLearnersById(tenantId, missing)) names.set(id, l.full_name);
  }
  return members
    .map((m) => ({
      studentId: m.learner_id,
      name: names.get(m.learner_id) ?? HIDDEN_MEMBER_NAME,
      className: classes.get(m.learner_id) ?? "",
      role: m.role ?? null,
      joinedOn: m.joined_on,
      ...(names.has(m.learner_id) ? {} : { nameHidden: true }),
    }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.studentId.localeCompare(b.studentId));
}

export async function apiFetchActiveLearners(tenantId: string): Promise<LearnerOption[]> {
  const [learners, classes] = await Promise.all([
    listLearners(tenantId, true),
    tolerantRead(() => classNameByLearner(tenantId), new Map<string, string>()),
  ]);
  return learners
    .map((l) => ({ id: l.id, name: l.full_name, className: classes.get(l.id) ?? "", admissionNo: l.admission_no }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Teachers for the patron picker: staff records that have a sign-in, by that sign-in's id (what the API wants). */
export async function apiFetchTeachers(tenantId: string): Promise<{ id: string; name: string }[]> {
  const staff = await tolerantRead(() => listStaffMembers(tenantId, true), []);
  return staff
    .filter((s): s is typeof s & { userId: string } => Boolean(s.userId) && s.classification === "teacher")
    .map((s) => ({ id: s.userId, name: s.full_name }))
    .sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

const NAME_TAKEN = "There's already an activity with that name.";

/** The fee and price of an input, as the API names them (only what the caller named: `null` is a value, "left out" is not). */
const feeBody = (input: { feeId?: string | null; priceMinor?: number | null }) => ({
  ...(input.feeId === undefined ? {} : { fee_id: input.feeId }),
  ...(input.priceMinor === undefined ? {} : { price_minor: input.priceMinor }),
});

/** A 409 on create or update is a taken name, or (migration 185) a fee that cannot be linked: the name gets the plain sentence, the other says what the API said. */
function conflictError(err: { message: string }): Error {
  return new Error(/name already exists/i.test(err.message) ? NAME_TAKEN : err.message);
}

export async function apiCreateActivity(tenantId: string, input: ActivityInput): Promise<string> {
  try {
    const res = await apiClient().post("/v1/tenants/{tenantId}/activities", {
      path: { tenantId },
      body: {
        name: input.name,
        category: input.category,
        description: input.description,
        meeting_schedule: input.meetingSchedule,
        ...feeBody(input),
      },
      tenantId,
    });
    return res.activity.id;
  } catch (err) {
    if (isApiError(err) && err.code === "conflict") throw conflictError(err);
    throw err;
  }
}

/** Changes what is sent (a patron sends only the description and the meeting times) and closes or reopens through `active`. */
export async function apiUpdateActivity(activityId: string, patch: Partial<ActivityInput> & { active?: boolean }): Promise<void> {
  const body = {
    ...(patch.name !== undefined ? { name: patch.name } : {}),
    ...(patch.category !== undefined ? { category: patch.category } : {}),
    ...(patch.description !== undefined ? { description: patch.description } : {}),
    ...(patch.meetingSchedule !== undefined ? { meeting_schedule: patch.meetingSchedule } : {}),
    ...(patch.active !== undefined ? { active: patch.active } : {}),
    ...feeBody(patch),
  };
  // The API refuses an empty change (400), and there is nothing to say about one.
  if (Object.keys(body).length === 0) return;
  const tenantId = activeTenantId();
  try {
    await apiClient().patch("/v1/tenants/{tenantId}/activities/{activityId}", { path: { tenantId, activityId }, body, tenantId });
  } catch (err) {
    if (isApiError(err) && err.code === "conflict") throw conflictError(err);
    throw err;
  }
}

/** "Delete" on the API is archive (owner decision N10): the activity and its history stay stored, it leaves the lists, and there is no way back. */
export async function apiArchiveActivity(activityId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().delete("/v1/tenants/{tenantId}/activities/{activityId}", { path: { tenantId, activityId }, tenantId });
}

/**
 * Adds and takes away patrons, each with a call of its own (four at a time). If some calls fail the person is told how many went
 * through, and the screen reads the activity again so that what it shows is what the school has.
 */
export async function apiSetActivityPatrons(tenantId: string, activityId: string, current: string[], wanted: string[]): Promise<void> {
  const { add, remove } = diffIds(current, wanted);
  const changes = [...add.map((id) => ({ id, add: true })), ...remove.map((id) => ({ id, add: false }))];
  if (changes.length === 0) return;
  const results = await settlePool(changes, ACTIVITY_WRITE_CONCURRENCY, async (change) => {
    if (change.add) {
      await apiClient().post("/v1/tenants/{tenantId}/activities/{activityId}/patrons", {
        path: { tenantId, activityId },
        body: { teacher_user_id: change.id },
        tenantId,
      });
    } else {
      try {
        await apiClient().delete("/v1/tenants/{tenantId}/activities/{activityId}/patrons/{teacherUserId}", {
          path: { tenantId, activityId, teacherUserId: change.id },
          tenantId,
        });
      } catch (err) {
        // Gone already (a save that went part of the way, another tab)? Then this one is done, so a second try can finish the rest.
        // If the activity itself is gone, this read says so.
        if (isApiError(err) && err.code === "not_found") {
          const left = await listApiActivityPatrons(tenantId, activityId);
          if (!left.some((p) => p.teacher_user_id === change.id)) return;
        }
        throw err;
      }
    }
  });
  const verb = remove.length === 0 ? "Added" : add.length === 0 ? "Removed" : "Changed";
  const failure = partialFailure(results, "patrons", "Could not change every patron.", verb);
  if (failure) throw failure;
}

/**
 * A learner cannot be in two activities charged the same fee (apps/api migration 185). The API answers 409 "This learner is already in
 * Ballet, which is charged the same fee. Move them instead (replace: true)."; this carries it in a form the screen can act on: ask
 * "move them to <this activity>?" and add again with `{ replace: true }`.
 */
export class ActivityFeeConflictError extends Error {
  readonly code = "activity_fee_conflict" as const;
  constructor(
    message: string,
    /** Who could not be added, and where they already are as the API named it ("Ballet", or "Ballet and Karate"; null when it did not say). */
    readonly conflicts: ReadonlyArray<{ learnerId: string; inActivities: string | null }>,
    /** How many of the others were added before this one was reported. */
    readonly added: number,
  ) {
    super(message);
    this.name = "ActivityFeeConflictError";
  }
}

export function isActivityFeeConflict(err: unknown): err is ActivityFeeConflictError {
  return err instanceof ActivityFeeConflictError;
}

/** Reads the API's 409 for a learner who is already in another activity of the fee: the activities it names (null when it names none), or undefined when it is some other conflict. */
export function parseAlreadyInActivityOfFee(message: string): { inActivities: string | null } | undefined {
  const named = /^This learner is already in (.+), which is charged the same fee\./.exec(message);
  if (named) return { inActivities: named[1]! };
  if (/^This learner is already in another activity of this fee\./.test(message)) return { inActivities: null };
  return undefined;
}

/**
 * Adds learners to an activity, each with a call of its own (four at a time). `opts.replace` takes a learner out of their other activity
 * of the same fee in the same call. Without it, a learner who is already in such an activity is not added and the call throws an
 * ActivityFeeConflictError (the others are still added: `added` says how many).
 */
export async function apiAddActivityMembers(tenantId: string, activityId: string, studentIds: string[], opts: { replace?: boolean } = {}): Promise<void> {
  if (studentIds.length === 0) return;
  const results = await settlePool(studentIds, ACTIVITY_WRITE_CONCURRENCY, async (learnerId) => {
    await apiClient().post("/v1/tenants/{tenantId}/activities/{activityId}/members", {
      path: { tenantId, activityId },
      body: { learner_id: learnerId, ...(opts.replace ? { replace: true } : {}) },
      tenantId,
    });
  });
  const conflicts: Array<{ learnerId: string; inActivities: string | null }> = [];
  let otherFailures = 0;
  results.forEach((r, i) => {
    if (r.ok) return;
    const parsed = isApiError(r.error) && r.error.code === "conflict" ? parseAlreadyInActivityOfFee(r.error.message) : undefined;
    if (parsed) conflicts.push({ learnerId: studentIds[i]!, inActivities: parsed.inActivities });
    else otherFailures++;
  });
  if (conflicts.length > 0 && otherFailures === 0) {
    const added = results.length - conflicts.length;
    const first = conflicts[0]!;
    const where = first.inActivities ? `already in ${first.inActivities}, which is charged the same fee` : "already in another activity charged the same fee";
    const message =
      conflicts.length === 1
        ? `This learner is ${where}. Move them instead.`
        : `${conflicts.length} of these learners are already in another activity charged the same fee. Move them instead.`;
    throw new ActivityFeeConflictError(added > 0 ? `Added ${added} of ${results.length} members. ${message}` : message, conflicts, added);
  }
  const failure = partialFailure(results, "members", "Could not add every member.");
  if (failure) throw failure;
}

const ROLE_MAX = 60;

/** A member's role; blank clears it. */
export async function apiSetMemberRole(activityId: string, learnerId: string, role: string): Promise<void> {
  const clean = role.trim();
  if (clean.length > ROLE_MAX) throw new Error(`Keep the role under ${ROLE_MAX} characters.`);
  const tenantId = activeTenantId();
  await apiClient().patch("/v1/tenants/{tenantId}/activities/{activityId}/members/{learnerId}", {
    path: { tenantId, activityId, learnerId },
    body: { role: clean || null },
    tenantId,
  });
}

/** Takes a learner out of an activity. The membership row is deleted for good: its join date and role are not kept. */
export async function apiRemoveActivityMember(activityId: string, learnerId: string): Promise<void> {
  const tenantId = activeTenantId();
  await apiClient().delete("/v1/tenants/{tenantId}/activities/{activityId}/members/{learnerId}", {
    path: { tenantId, activityId, learnerId },
    tenantId,
  });
}
