import { apiClient } from "./api/client";
import { audienceIncludes, STAFF_ROLES, type AudienceViewer } from "./audience";
import type { Audience, ClassGroup, ClassLevel, Role } from "./types";

/**
 * Everyone in a school a composer can address, each with the AudienceViewer
 * the inboxes would build for them -- so "Reaches N people" is counted with
 * the exact rule that decides who actually sees the message, not a separate
 * estimate that could drift from it. Shared by admin's Announcements and the
 * teacher Messages composers (web and the phone app).
 */

export interface RosterPerson {
  profileId: string;
  name: string;
  role: Role;
  /** One line under the name: a student's class, a parent's children, a staff title. */
  detail: string;
  viewer: AudienceViewer;
}

export interface MessageRoster {
  people: RosterPerson[];
  classes: Pick<ClassGroup, "id" | "name" | "level" | "form_level">[];
}

const ROLE_WORD: Partial<Record<Role, string>> = {
  school_admin: "Admin",
  teacher: "Teacher",
  driver: "Driver",
  staff: "Staff",
  parent: "Parent",
  student: "Student",
};

export async function fetchMessageRoster(tenantId: string): Promise<MessageRoster> {
  const [staffRes, classesRes] = await Promise.all([
    apiClient().get("/v1/tenants/{tenantId}/staff", { path: { tenantId }, query: { active: true, limit: 200 }, tenantId }).catch(() => ({ staff: [] })),
    apiClient().get("/v1/tenants/{tenantId}/classes", { path: { tenantId }, query: { limit: 200 }, tenantId }).catch(() => ({ classes: [] })),
  ]);
  const classes: MessageRoster["classes"] = (classesRes.classes ?? []).map((c) => ({
    id: c.id,
    name: c.name,
    level: ((c.education_level as ClassLevel | null | undefined) ?? "secondary"),
    form_level: c.form_level ?? 1,
  }));
  const people: RosterPerson[] = (staffRes.staff ?? [])
    .filter((s) => !!s.userId)
    .map((s) => {
      const role = ((s.classification as Role | null | undefined) ?? "staff");
      return {
        profileId: s.userId!,
        name: s.full_name,
        role,
        detail: s.staff_title || ROLE_WORD[role] || role,
        viewer: { profileId: s.userId!, role, classIds: [], years: [] },
      };
    });
  return { people, classes };




}

/** How many of these people an audience reaches -- the same rule their inboxes use. */
export function reachOf(audience: Audience, people: readonly RosterPerson[]): number {
  let n = 0;
  for (const p of people) if (audienceIncludes(audience, p.viewer)) n++;
  return n;
}

/** Who a teacher may pick by name: parents and students of their own
 *  classes, and fellow staff. Never themselves. */
export function teacherPickablePeople(people: readonly RosterPerson[], teacherId: string, classIds: readonly string[]): RosterPerson[] {
  const mine = new Set(classIds);
  return people.filter((p) => p.profileId !== teacherId && (
    STAFF_ROLES.includes(p.role) || p.viewer.classIds.some((id) => mine.has(id))
  ));
}

/** Name/role/class search for the "Specific people" picker. Every word
 *  must match somewhere in the name or detail line. */
export function searchRoster(people: readonly RosterPerson[], query: string, limit = 8): RosterPerson[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  if (!words.length) return [];
  const out: RosterPerson[] = [];
  for (const p of people) {
    const hay = `${p.name} ${p.detail} ${ROLE_WORD[p.role] ?? ""}`.toLowerCase();
    if (words.every((w) => hay.includes(w))) out.push(p);
    if (out.length >= limit) break;
  }
  return out;
}
