import type { InstitutionType, Role } from "./types";
import { invokeEdge } from "./edge";

/**
 * Two ways in (FIG-396, replacing an earlier four-tab/SMS-OTP scheme):
 *  - org_admin/super_admin  real email + password (the only two roles ever
 *    provisioned by email -- self-service signup or a formal staff invite)
 *  - everyone else          pick their school, then a school-assigned,
 *    alphanumeric login_id (e.g. "TC-0001") + password -- no email, no SMS
 *    OTP. One prefix per role, scoped per tenant (profiles.login_id is
 *    unique(tenant_id, login_id), the same shape students.admission_no
 *    used before this) -- two schools can each assign their own "TC-0001".
 */
export const ROLE_ID_PREFIX: Partial<Record<Role, string>> = {
  school_admin: "AD",
  teacher: "TC",
  parent: "PT",
  student: "ST",
  driver: "BD",
  // "Other staff". Accounts that were guards or receptionists before
  // 20261028100001 keep the GD-/RC- IDs they were issued.
  staff: "SF",
};

/** Zero-pads to 4 digits, e.g. formatLoginId("TC", 1) -> "TC-0001". */
export function formatLoginId(prefix: string, n: number): string {
  return `${prefix}-${String(n).padStart(4, "0")}`;
}

/**
 * None of the login_id-based roles have a real email on file, so sign-in
 * derives a synthetic auth address from the assigned ID instead of
 * looking one up. Tenant-scoped for the same reason login_id itself is --
 * two schools can each have "TC-0001".
 */
export function loginIdEmail(loginId: string, tenantSlug: string): string {
  return `${loginId.toLowerCase()}@login.${tenantSlug}.figbloom.internal`;
}

/** How long the sign-in screens wait for a lookup before saying so, rather than sitting on "Searching…". */
const LOOKUP_TIMEOUT_MS = 8000;

export interface SchoolSearchResult {
  id: string;
  name: string;
  slug: string;
  county: string | null;
}

/** The unified sign-in's "type your school's name" step — calls the
 *  anonymous search-schools edge function, since RLS has no pre-auth SELECT
 *  on tenants. Shared between web and mobile, which both need it. */
export async function searchSchools(query: string): Promise<SchoolSearchResult[]> {
  const data = await invokeEdge<{ schools: SchoolSearchResult[] }>("search-schools", { query }, { timeoutMs: LOOKUP_TIMEOUT_MS });
  return data.schools;
}

export interface ResolvedLogin {
  /** Masked ("Esther H."): the lookup is public, so it never returns a full name. */
  display_name: string;
  email: string;
}

/** The unified sign-in's login_id -> account lookup, once a school is
 *  picked — calls the anonymous resolve-login-id edge function. Never
 *  handles a password; the caller still authenticates via the returned
 *  email. */
export async function resolveLoginId(tenantId: string, loginId: string): Promise<ResolvedLogin> {
  return invokeEdge<ResolvedLogin>("resolve-login-id", { tenant_id: tenantId, login_id: loginId }, { timeoutMs: LOOKUP_TIMEOUT_MS });
}

/**
 * Landing route per role. Tenant-scoped roles get the /s/<slug> prefix.
 * A higher-ed teacher (lecturer) lands on "my sections" rather than
 * Attendance — class-based screens (Attendance/Gradebook/Timetable/
 * Messages) are all keyed off teaching_assignments/class_id, which no
 * higher-ed tenant ever populates, so Attendance would just be empty.
 */
export function homeRouteFor(role: Role, slug: string | null, institutionType?: InstitutionType): string {
  switch (role) {
    case "super_admin": return "/platform/tenants";
    case "school_admin": return `/s/${slug}/admin`;
    case "teacher": return institutionType === "higher_ed" ? `/s/${slug}/teacher/sections` : `/s/${slug}/teacher/attendance`;
    case "parent": return `/s/${slug}/parent`;
    case "student": return `/s/${slug}/student`;
    case "driver": return `/s/${slug}/driver`;
    // the visitor log for those who keep it, notices for everyone else (App.tsx StaffHome)
    case "staff": return `/s/${slug}/staff`;
    // Not tenant-scoped at all — `slug` here is actually the org's own slug
    // (SignIn.tsx resolves it from organization_admins, not tenants, for
    // this role). Not /platform/*: that's staff-only and would just bounce
    // them straight back here.
    case "org_admin": return `/org/${slug}/dashboard`;
  }
}

/**
 * One sidebar entry. `group` is the heading it sits under: the console shows
 * every entry, all the time, under its heading (nothing folds away), so people
 * find a page by the kind of work it is instead of reading a list of twenty
 * names. Entries of one group are kept together, and an entry with no group
 * stands above the first heading (groupNav, navGroups.test.ts).
 */
export interface NavItem {
  to: string;
  label: string;
  icon: string;
  group?: string;
}

export const NAV: Record<Role, NavItem[]> = {
  super_admin: [
    { to: "/platform/tenants", label: "Tenants", icon: "table", group: "Customers" },
    { to: "/platform/organizations", label: "Organizations", icon: "people", group: "Customers" },
    { to: "/platform/curriculum", label: "Curriculum", icon: "grid", group: "Content" },
    { to: "/platform/health", label: "System health", icon: "pulse", group: "Operations" },
    { to: "/platform/usage", label: "Usage & capacity", icon: "gauge", group: "Operations" },
    { to: "/platform/incidents", label: "Incidents", icon: "flag", group: "Operations" },
    { to: "/platform/subscriptions", label: "Subscriptions", icon: "cycle", group: "Billing" },
    { to: "/platform/invoices", label: "Invoices", icon: "receipt", group: "Billing" },
    { to: "/platform/sms", label: "SMS", icon: "messages", group: "Billing" },
    { to: "/platform/impersonation", label: "Impersonation log", icon: "mask", group: "Security" },
    { to: "/platform/audit", label: "Audit trail", icon: "clock", group: "Security" },
  ],
  school_admin: [
    { to: "admin", label: "Dashboard", icon: "home" },
    { to: "admin/assistant", label: "School assistant", icon: "help" },
    { to: "admin/people", label: "Students & staff", icon: "people", group: "People" },
    { to: "admin/leave", label: "Leave requests", icon: "flag", group: "People" },
    { to: "admin/leave-to-approve", label: "Leave to approve", icon: "approve", group: "People" },
    { to: "admin/behaviour", label: "Behaviour", icon: "behaviour", group: "People" },
    { to: "admin/classes", label: "Classes", icon: "grid", group: "Teaching & learning" },
    { to: "admin/subjects", label: "Subjects", icon: "subjects", group: "Teaching & learning" },
    { to: "admin/courses", label: "Courses", icon: "courses", group: "Teaching & learning" },
    // "Term exams" sets a term's exams up and publishes their marks; "Exam papers" is the papers and tests posted for learners (the
    // teacher's and the learner's own page of those is "Exams & tests"). Two names that read alike sat side by side as "Exams" and "Exams & tests".
    { to: "admin/exams", label: "Term exams", icon: "table", group: "Teaching & learning" },
    { to: "admin/papers", label: "Exam papers", icon: "papers", group: "Teaching & learning" },
    { to: "admin/materials", label: "Learning materials", icon: "book", group: "Teaching & learning" },
    { to: "admin/report-cards", label: "Report cards", icon: "reportcard", group: "Teaching & learning" },
    { to: "admin/performance", label: "Performance", icon: "chart", group: "Teaching & learning" },
    // The study helper is billed to families, and its page is the fees area's (ADMIN_PAGE_AREA): a bursar's pages stay together here.
    { to: "admin/fees", label: "Fees", icon: "receipt", group: "Finance" },
    // What the school pays out, and money it receives that is not a fee. Its page is the fees area's too.
    { to: "admin/expenses", label: "Expenses", icon: "expenses", group: "Finance" },
    { to: "admin/study-helper", label: "Bloom study helper", icon: "bloom", group: "Finance" },
    { to: "admin/announcements", label: "Announcements", icon: "megaphone", group: "Communication" },
    // The school's texts to parents: how many it has used and left this month, and the log. Full administrators only (ADMIN_PAGE_AREA).
    { to: "admin/sms", label: "Text messages", icon: "messages", group: "Communication" },
    { to: "admin/chats", label: "Chats", icon: "chat", group: "Communication" },
    { to: "admin/visitors", label: "Visitors", icon: "visitors", group: "Campus" },
    { to: "admin/medical", label: "Sick bay", icon: "medical", group: "Campus" },
    { to: "admin/activities", label: "Sports & activities", icon: "trophy", group: "Campus" },
    { to: "admin/inventory", label: "Inventory", icon: "box", group: "Campus" },
    { to: "admin/fleet", label: "Fleet", icon: "bus", group: "Campus" },
    // "School reports" (the school-wide attendance and fee-collection overview), not to be mistaken for "Report cards" above.
    { to: "admin/reports", label: "School reports", icon: "reports", group: "School" },
    { to: "admin/settings", label: "School settings", icon: "gear", group: "School" },
    { to: "admin/access", label: "Access & roles", icon: "access", group: "School" },
    // Who may sign in goes with who may do what: both are for full administrators only.
    { to: "admin/sign-in-invitations", label: "Sign-in invitations", icon: "invite", group: "School" },
    { to: "admin/my-hr", label: "My HR", icon: "hr", group: "Me" },
    { to: "admin/account", label: "My account", icon: "account", group: "Me" },
  ],
  teacher: [
    { to: "teacher/attendance", label: "Attendance", icon: "check", group: "Teaching" },
    { to: "teacher/gradebook", label: "Gradebook", icon: "table", group: "Teaching" },
    { to: "teacher/homework", label: "Homework", icon: "pencil", group: "Teaching" },
    { to: "teacher/materials", label: "Learning materials", icon: "book", group: "Teaching" },
    { to: "teacher/exams", label: "Exams & tests", icon: "papers", group: "Teaching" },
    { to: "teacher/report-cards", label: "Report cards", icon: "reportcard", group: "Teaching" },
    { to: "teacher/performance", label: "Performance", icon: "chart", group: "Teaching" },
    { to: "teacher/timetable", label: "Timetable", icon: "clock", group: "Timetable & classes" },
    { to: "teacher/classes", label: "My classes", icon: "people", group: "Timetable & classes" },
    { to: "teacher/behaviour", label: "Behaviour", icon: "behaviour", group: "Timetable & classes" },
    { to: "teacher/sections", label: "My sections", icon: "courses", group: "Timetable & classes" },
    { to: "teacher/messages", label: "Messages", icon: "messages", group: "Communication" },
    { to: "teacher/chats", label: "Chats", icon: "chat", group: "Communication" },
    { to: "teacher/notices", label: "Notices", icon: "bell", group: "Communication" },
    { to: "teacher/activities", label: "Sports & activities", icon: "trophy", group: "School life" },
    { to: "teacher/buses", label: "Buses", icon: "bus", group: "School life" },
    { to: "teacher/visitors", label: "Visitors", icon: "visitors", group: "School life" },
    { to: "teacher/leave", label: "Leave", icon: "flag", group: "Me" },
    { to: "teacher/loans", label: "Loans", icon: "receipt", group: "Me" },
    { to: "teacher/my-hr", label: "My HR", icon: "hr", group: "Me" },
    { to: "teacher/items", label: "My items", icon: "box", group: "Me" },
    { to: "teacher/account", label: "Account", icon: "account", group: "Me" },
  ],
  parent: [
    { to: "parent", label: "Home", icon: "home" },
    { to: "parent/fees", label: "Fees", icon: "receipt", group: "Finance" },
    { to: "parent/timetable", label: "Timetable", icon: "clock", group: "Learning" },
    { to: "parent/results", label: "Results", icon: "chart", group: "Learning" },
    { to: "parent/homework", label: "Homework", icon: "pencil", group: "Learning" },
    { to: "parent/materials", label: "Learning materials", icon: "book", group: "Learning" },
    { to: "parent/study-helper", label: "Bloom study helper", icon: "bloom", group: "Learning" },
    { to: "parent/bus", label: "Bus", icon: "bus", group: "My child" },
    { to: "parent/health", label: "Health", icon: "medical", group: "My child" },
    { to: "parent/items", label: "Issued items", icon: "box", group: "My child" },
    { to: "parent/behaviour", label: "Behaviour", icon: "behaviour", group: "My child" },
    // The child's clubs and teams, beside their bus and behaviour (a learner's own menu keeps it under "School life").
    { to: "parent/activities", label: "Sports & activities", icon: "trophy", group: "My child" },
    // What the school's system tells a parent (a child marked absent, a bus update, an invoice): the notification engine's in-app list.
    { to: "parent/alerts", label: "Alerts", icon: "bell", group: "Communication" },
    { to: "parent/inbox", label: "Inbox", icon: "messages", group: "Communication" },
    { to: "parent/chats", label: "Chats", icon: "chat", group: "Communication" },
    { to: "parent/settings", label: "Account", icon: "account", group: "Me" },
  ],
  student: [
    { to: "student", label: "Today", icon: "home" },
    { to: "student/timetable", label: "Timetable", icon: "clock", group: "Learning" },
    { to: "student/work", label: "Work", icon: "pencil", group: "Learning" },
    { to: "student/materials", label: "Learning materials", icon: "book", group: "Learning" },
    { to: "student/exams", label: "Exams & tests", icon: "papers", group: "Learning" },
    { to: "student/results", label: "Results", icon: "chart", group: "Learning" },
    { to: "student/study-helper", label: "Ask Bloom", icon: "bloom", group: "Learning" },
    { to: "student/activities", label: "Sports & activities", icon: "trophy", group: "School life" },
    { to: "student/notices", label: "Notices", icon: "bell", group: "School life" },
    { to: "student/chats", label: "Chats", icon: "chat", group: "School life" },
    { to: "student/items", label: "My items", icon: "box", group: "School life" },
    { to: "student/behaviour", label: "Behaviour", icon: "behaviour", group: "School life" },
    { to: "student/fees", label: "Fees", icon: "receipt", group: "Finance" },
  ],
  // A driver's screen is a single full-screen page (start/end trip), not a
  // console — this exists only so Record<Role, ...> stays exhaustive.
  driver: [
    { to: "driver", label: "Trip", icon: "bus" },
  ],
  // Other staff. Visitors only for those holding the visitors admin area
  // (adminAreas.ts); StaffShell hides it from the rest. Eight short entries:
  // no headings needed.
  staff: [
    { to: "staff/visitors", label: "Visitors", icon: "visitors" },
    { to: "staff/notices", label: "Notices", icon: "bell" },
    { to: "staff/chats", label: "Chats", icon: "chat" },
    { to: "staff/leave", label: "Leave", icon: "flag" },
    { to: "staff/loans", label: "Loans", icon: "receipt" },
    { to: "staff/my-hr", label: "My HR", icon: "hr" },
    { to: "staff/items", label: "My items", icon: "box" },
    { to: "staff/account", label: "Account", icon: "account" },
  ],
  // Relative, same as every tenant-scoped role's items — NavLink resolves
  // them against the current /org/<slug>/ location, so no manual slug
  // substitution is needed (mirrors how "admin", "teacher/attendance" etc.
  // resolve under /s/<slug>/ for the tenant-scoped roles above). Four entries:
  // no headings needed.
  org_admin: [
    { to: "dashboard", label: "Dashboard", icon: "home" },
    { to: "schools", label: "Schools", icon: "table" },
    { to: "admins", label: "Admins", icon: "people" },
    { to: "audit", label: "Audit log", icon: "clock" },
  ],
};
