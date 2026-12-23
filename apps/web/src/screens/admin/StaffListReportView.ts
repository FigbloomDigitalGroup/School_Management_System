import type { ReportColumn, ReportGroup, ReportSpec } from "../../lib/reportOutput";

/**
 * Staff list: the school's current staff by role, each with their title, the subjects a teacher is qualified for, their email and phone. These are
 * the columns the Staff tab of the People screen already shows an administrator (it also shows a login, which is left off a printed sheet). It lists
 * who is on the staff now: archived staff are not in it. Pure: see StaffListReportView.test.ts.
 */

export interface StaffListMember {
  id: string;
  full_name: string;
  /** school_admin, teacher, driver or staff (what the API calls a classification). */
  role: string;
  staff_title: string | null;
  email: string | null;
  phone: string | null;
}

export interface StaffListInput {
  staff: readonly StaffListMember[];
  subjects: readonly { id: string; name: string }[];
  /** Teacher id -> the ids of the subjects they are qualified for. */
  subjectIdsByTeacher: ReadonlyMap<string, readonly string[]>;
  /** What the school calls a teacher ("Teacher", or "Lecturer" for a higher-education school). */
  teacherLabel: string;
}

export interface StaffListRow {
  name: string;
  title: string;
  /** Teachers only; "—" for anyone else, "None set" for a teacher with none. */
  subjects: string;
  email: string;
  phone: string;
}

const DASH = "—";

/** Roles in the order they are listed, with the heading of each group. Another role (none today) is listed after them under its own name. */
const ROLE_ORDER = ["school_admin", "teacher", "driver", "staff"] as const;

export function roleHeading(role: string, teacherLabel: string): string {
  switch (role) {
    case "school_admin": return "Admins";
    case "teacher": return `${teacherLabel}s`;
    case "driver": return "Drivers";
    case "staff": return "Other staff";
    default: return role.replace(/_/g, " ").replace(/^./, (c) => c.toUpperCase());
  }
}

const byName = (a: Pick<StaffListMember, "full_name" | "id">, b: Pick<StaffListMember, "full_name" | "id">) =>
  a.full_name.trim().toLowerCase().localeCompare(b.full_name.trim().toLowerCase()) || a.id.localeCompare(b.id);

export function staffListRow(m: StaffListMember, subjectsById: ReadonlyMap<string, string>, subjectIdsByTeacher: ReadonlyMap<string, readonly string[]>): StaffListRow {
  let subjects = DASH;
  if (m.role === "teacher") {
    const names = (subjectIdsByTeacher.get(m.id) ?? []).map((id) => subjectsById.get(id)).filter((s): s is string => Boolean(s));
    subjects = names.length > 0 ? [...new Set(names)].sort((a, b) => a.localeCompare(b)).join(", ") : "None set";
  }
  return {
    name: m.full_name.trim(),
    title: m.staff_title?.trim() || DASH,
    subjects,
    email: m.email?.trim() || DASH,
    phone: m.phone?.trim() || DASH,
  };
}

const COLUMNS: ReportColumn<StaffListRow>[] = [
  { key: "name", header: "Name", text: (r) => r.name },
  { key: "title", header: "Title", text: (r) => r.title },
  { key: "subjects", header: "Subjects", text: (r) => r.subjects },
  { key: "email", header: "Email", text: (r) => r.email },
  { key: "phone", header: "Phone", text: (r) => r.phone },
];

export const staffCountText = (n: number) => `${n.toLocaleString("en-US")} ${n === 1 ? "member of staff" : "staff"}`;

/** The report's spec: a group per role that has someone in it, each by name. Empty (no groups) when the school has no staff yet. */
export function staffListSpec({ staff, subjects, subjectIdsByTeacher, teacherLabel }: StaffListInput): ReportSpec<StaffListRow> {
  const subjectsById = new Map(subjects.map((s) => [s.id, s.name]));
  const roles = [...ROLE_ORDER, ...[...new Set(staff.map((m) => m.role))].filter((r) => !(ROLE_ORDER as readonly string[]).includes(r)).sort()];
  const groups: ReportGroup<StaffListRow>[] = roles
    .map((role) => {
      const members = staff.filter((m) => m.role === role).sort(byName);
      return {
        heading: roleHeading(role, teacherLabel),
        rows: members.map((m) => staffListRow(m, subjectsById, subjectIdsByTeacher)),
        totals: members.length === 0 ? undefined : [staffCountText(members.length), "", "", "", ""],
      };
    })
    .filter((g) => g.rows.length > 0);
  return {
    title: "Staff list",
    rowNoun: ["person", "people"],
    subtitle: groups.length === 0 ? undefined : staffCountText(staff.length),
    columns: COLUMNS,
    groups,
    note: "Current staff only: archived staff are not listed. Subjects are the ones a teacher is qualified to teach.",
  };
}
