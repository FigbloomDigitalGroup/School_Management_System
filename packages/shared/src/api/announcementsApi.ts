import { yearGroupsOf, yearSortKey } from "../levels";
import type { AnnouncementDraft, AnnouncementsData, ChannelFlags, Reach, RecentAnnouncement, SmsReach } from "../adminAnnouncements";
import { STAFF_ROLES } from "../audience";
import type { YearGroup } from "../levels";
import type { ClassGroup } from "../types";
import { apiClient } from "./client";
import { isApiError } from "./errors";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";
import { classGroupFromApi, currentAcademicYear } from "./setupApi";

/**
 * Announcements on apps/api (FIG-1891): the API side of adminAnnouncements.ts.
 *
 * How the API behaves, handled here rather than in the screens:
 *  - Creating an announcement always makes a draft; sending now creates it and then calls POST .../publish.
 *  - Publishing enqueues push notifications on the server when "push" is among the channels, so sendAnnouncementPush is a no-op.
 *  - The API requires "in_app" among channels. SMS is texted by the worker (apps/api/docs/SMS.md); the composer offers it only when
 *    `apiSmsStatus` says SMS is set up. E-mail is deferred on the server (skipped_no_provider) and hidden by capabilities.
 *  - The `sms` part of the reach read counts the distinct guardian phones a text to each audience reaches (`AnnouncementsData.sms`).
 *  - Reach counts (W2.18) come from `GET .../announcements/reach`: the number of ACCOUNTS that would see an announcement to each
 *    audience, by the server's own rule. A guardian or learner with no login is not in them, and the server does not read the
 *    "parents / learners / both" choice, so for a class or year group the number is parents + learners + staff
 *    (announcementsCapabilities().recipientsChoice is off). If the read fails the composer shows no number (`reachKnown: false`).
 *  - A teacher holding only the communication area may not read academic years or classes (403); the composer degrades cleanly to an
 *    empty class list so school-wide and role announcements still work.
 */

type ApiAnnouncement = components["schemas"]["CommunicationsAnnouncement"];
type ApiReach = components["schemas"]["AnnouncementReach"];
type ApiChannel = "in_app" | "push" | "sms" | "email";

const byYear = (a: Pick<ClassGroup, "level" | "form_level" | "name">, b: Pick<ClassGroup, "level" | "form_level" | "name">) =>
  yearSortKey(a.level, a.form_level) - yearSortKey(b.level, b.form_level) || a.name.localeCompare(b.name);

export function recentAnnouncementFromApi(a: Pick<ApiAnnouncement, "id" | "subject" | "published_at">): RecentAnnouncement {
  return { id: a.id, subject: a.subject, published_at: a.published_at };
}

/** The channels to send to the API: always includes `in_app` (required by the server). */
export function activeApiChannels(flags: ChannelFlags): ApiChannel[] {
  const out: ApiChannel[] = ["in_app"];
  if (flags.push) out.push("push");
  if (flags.sms) out.push("sms");
  if (flags.email) out.push("email");
  return out;
}

async function listClassesForComposer(tenantId: string): Promise<Pick<ClassGroup, "id" | "name" | "level" | "form_level">[]> {
  try {
    const year = await currentAcademicYear(tenantId);
    const rows = await listAllPages(async (cursor) => {
      const r = await apiClient().get("/v1/tenants/{tenantId}/classes", {
        path: { tenantId },
        query: { academicYearId: year?.id, active: true, limit: API_PAGE_LIMIT, cursor },
        tenantId,
      });
      return { items: r.classes, page: r.page };
    });
    return rows
      .map((c) => {
        const g = classGroupFromApi(c, tenantId);
        return { id: g.id, name: g.name, level: g.level, form_level: g.form_level };
      })
      .sort(byYear);
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [];
    throw err;
  }
}

/**
 * The composer's headcounts from the API's reach read. "Staff" is every role the composer's "All staff" sends to (teachers included);
 * a class or year group counts parents + learners + staff, because that is who the server shows it to.
 */
export function reachFromApi(r: ApiReach, years: YearGroup[]): Pick<AnnouncementsData, "byRole" | "reachByClass" | "reachByYear" | "sms"> {
  const roleCount = (role: string) => r.roles.find((x) => x.role === role)?.accounts ?? 0;
  const staffRoles: string[] = STAFF_ROLES;
  const reachOf = (x: { parents: number; students: number; staff: number }): Reach => ({ guardians: x.parents, students: x.students, both: x.parents + x.students + x.staff });
  const byYear: [string, Reach][] = [];
  for (const y of years) {
    const f = r.form_levels.find((l) => l.form_level === y.year);
    if (f) byYear.push([y.key, reachOf(f)]);
  }
  return {
    byRole: {
      everyone: r.everyone,
      parents: roleCount("parent"),
      students: roleCount("student"),
      teachers: roleCount("teacher"),
      staff: r.roles.filter((x) => staffRoles.includes(x.role)).reduce((n, x) => n + x.accounts, 0),
    },
    reachByClass: new Map(r.classes.map((c) => [c.class_id, reachOf(c)])),
    reachByYear: new Map(byYear),
    sms: smsReachFromApi(r.sms as ApiReach["sms"] | undefined, years),
  };
}

/** The phones a text reaches. Null when the server sent no `sms` part (an older server): the composer then shows no phone count. */
export function smsReachFromApi(s: ApiReach["sms"] | undefined, years: YearGroup[]): SmsReach | null {
  if (!s) return null;
  const byYear = new Map<string, number>();
  for (const y of years) {
    const f = s.form_levels.find((l) => l.form_level === y.year);
    if (f) byYear.set(y.key, f.phones);
  }
  return { wholeSchool: s.whole_school, byClass: new Map(s.classes.map((c) => [c.class_id, c.phones])), byYear };
}

/** The reach read, or null when the server refuses or fails it: a count is a help for the sender, never a reason not to send. */
async function readReach(tenantId: string): Promise<ApiReach | null> {
  try {
    return (await apiClient().get("/v1/tenants/{tenantId}/communications/announcements/reach", { path: { tenantId }, tenantId })).reach;
  } catch (err) {
    if (isApiError(err)) return null;
    throw err;
  }
}

export async function apiFetchAnnouncementsData(tenantId: string): Promise<AnnouncementsData> {
  const [classes, recentRes, reach] = await Promise.all([
    listClassesForComposer(tenantId),
    apiClient().get("/v1/tenants/{tenantId}/communications/announcements", {
      path: { tenantId },
      // "Recently sent" is the school's own announcements: personal notices to one person (leave approvals, behaviour entries,
      // class promotion: one row per recipient) are left out by the server, or they would fill the five slots.
      query: { published: "true", exclude_personal: "true", limit: 5 },
      tenantId,
    }),
    readReach(tenantId),
  ]);

  const recent = recentRes.announcements
    .map(recentAnnouncementFromApi)
    .sort((a, b) => (b.published_at ?? "").localeCompare(a.published_at ?? ""))
    .slice(0, 5);

  const years = yearGroupsOf(classes);
  const counts = reach
    ? reachFromApi(reach, years)
    : { byRole: { everyone: 0, parents: 0, students: 0, teachers: 0, staff: 0 }, reachByYear: new Map<string, Reach>(), reachByClass: new Map<string, Reach>(), sms: null };
  return { classes, ...counts, years, recent, reachKnown: reach !== null };
}

export async function apiInsertAnnouncement(tenantId: string, draft: AnnouncementDraft, publishNow: boolean): Promise<string> {
  const created = await apiClient().post("/v1/tenants/{tenantId}/communications/announcements", {
    path: { tenantId },
    body: {
      subject: draft.subject.trim(),
      body: draft.body.trim(),
      audience: draft.audience as Record<string, unknown>,
      channels: activeApiChannels(draft.channels),
    },
    tenantId,
  });
  const id = created.announcement.id;
  if (publishNow) await apiPublishAnnouncement(tenantId, id);
  return id;
}

export async function apiPublishAnnouncement(tenantId: string, announcementId: string): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/communications/announcements/{announcementId}/publish", {
    path: { tenantId, announcementId },
    tenantId,
  });
}
