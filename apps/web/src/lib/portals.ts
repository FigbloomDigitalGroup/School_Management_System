import type { Role } from "@figbloom/shared";
import type { Scene } from "../components/AuthLayout";

/**
 * The sign-in portals, shared by both builds' sign-in screens (screens/SignIn.tsx on Supabase, api/ApiSignIn.tsx on the API):
 * one list, so a portal added or renamed here shows up on both.
 */

export type Portal = "admin" | "teacher" | "student" | "parent" | "driver" | "staff";

/** The illustrated side before a portal is picked. */
export const WELCOME: Scene = {
  art: "/portals/welcome.webp", tint: "#E3F0E8", accent: "#17402A", accentDeep: "#123420",
  headline: "One school, everyone in it.",
  tagline: "Admins, teachers, learners, parents, drivers and every other member of staff each have their own way in.",
};

export interface PortalInfo extends Scene {
  id: Portal;
  label: string;
  blurb: string;
  /** Placeholder for the school login ID field, in this portal's own prefix. */
  idHint: string;
  /** The roles that belong here. A portal is a front door, not a permission: this is checked against the account's real role after sign-in. */
  roles: Role[];
}

export const PORTALS: PortalInfo[] = [
  {
    id: "admin", label: "Admin", blurb: "School and organization administrators", idHint: "e.g. AD-0001",
    roles: ["school_admin", "org_admin", "super_admin"],
    art: "/portals/admin.webp", tint: "#E6E8F6", accent: "#4453A6", accentDeep: "#36438A",
    headline: "Run the whole school from one desk.", tagline: "Students and staff, classes, fees and reports.",
  },
  {
    id: "teacher", label: "Teacher", blurb: "Classes, attendance and gradebook", idHint: "e.g. TC-0001", roles: ["teacher"],
    art: "/portals/teacher.webp", tint: "#EAE6F8", accent: "#6443B5", accentDeep: "#523596",
    headline: "Teach more, file less.", tagline: "Attendance, the gradebook, CBE assessments and your timetable.",
  },
  {
    id: "student", label: "Student", blurb: "Timetable, work and results", idHint: "e.g. ST-0001", roles: ["student"],
    art: "/portals/student.webp", tint: "#E2EDFA", accent: "#2563AE", accentDeep: "#1D4F8C",
    headline: "Everything for your school day.", tagline: "Your timetable, homework, results and notices.",
  },
  {
    id: "parent", label: "Parent", blurb: "Fees, results and the school bus", idHint: "e.g. PT-0001", roles: ["parent"],
    art: "/portals/parent.webp", tint: "#FCEADF", accent: "#BC4A26", accentDeep: "#9C3B1C",
    headline: "Stay close to your child's school life.", tagline: "Fees, results, announcements and the school bus.",
  },
  {
    id: "driver", label: "Driver", blurb: "Start and end bus trips", idHint: "e.g. BD-0001", roles: ["driver"],
    art: "/portals/driver.webp", tint: "#FFF0D4", accent: "#9A5A08", accentDeep: "#7D4806",
    headline: "Safe trips, on time.", tagline: "Start and end trips so parents can follow the bus live.",
  },
  {
    // the gate and reception sign in here too, with the GD-/RC- IDs they were first given
    id: "staff", label: "Other staff", blurb: "Notices, issued items and the visitor log", idHint: "e.g. SF-0001", roles: ["staff"],
    // no illustration of its own yet: the admin portal's, in the gate's own colours
    art: "/portals/admin.webp", tint: "#E4EEF0", accent: "#2F6B73", accentDeep: "#24545B",
    headline: "Everyone who keeps the school running.", tagline: "Notices from the office, what you've been issued, and the visitor log if you keep it.",
  },
];

export const portalById = (id: Portal | null): PortalInfo | null => PORTALS.find((p) => p.id === id) ?? null;

export const portalOfRole = (role: Role): PortalInfo | undefined => PORTALS.find((p) => p.roles.includes(role));

/**
 * What to tell someone who signed in through a portal their account does not belong to, or null when it does. They are signed
 * straight out (the caller does that), and pointed to the portal that is theirs.
 */
export function wrongPortalMessage(chosen: PortalInfo, role: Role): string | null {
  if (chosen.roles.includes(role)) return null;
  const right = portalOfRole(role);
  const what = chosen.label.toLowerCase();
  return `That's not ${/^[aeiou]/.test(what) ? "an" : "a"} ${what} account.${right ? ` Use the ${right.label} portal instead.` : ""}`;
}
