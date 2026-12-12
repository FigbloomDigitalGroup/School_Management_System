import { phoneConsolesFor, type AdminArea } from "./adminAreas";
import type { Role } from "./types";

/**
 * The consoles a person can open on the phone (FIG-1904, M2). One app, one person, every console they hold:
 *
 *  - `own`: a teacher's own console (classes, registers, marks).
 *  - `staff`: other staff's own console (notices, chats, leave, their items).
 *  - `admin`: the school's admin console: a school admin has all of it, a teacher or other staff member the screens their areas open.
 *  - `org`: an organization administrator's console (their schools and administrators).
 *  - `platform`: Figbloom's own console, for platform administrators.
 *
 * `own` is the teacher's, which is why it is not called `teacher`: it is the console a person's role gives them by itself.
 */
export type ConsoleId = "own" | "staff" | "admin" | "org" | "platform";

/** What a console is called where a person picks one, and the words that take them back to it. */
export const CONSOLE_INFO: Record<ConsoleId, { label: string; blurb: string; backLabel: string }> = {
  own: { label: "Teacher", blurb: "Your classes, registers and marks.", backLabel: "Back to teacher screens" },
  staff: { label: "Staff", blurb: "Notices, chats, leave and your own items.", backLabel: "Back to staff screens" },
  admin: { label: "School admin", blurb: "The school's people, fees and records.", backLabel: "Back to admin screens" },
  org: { label: "Organization", blurb: "Your organization's schools and administrators.", backLabel: "Back to organization screens" },
  platform: { label: "Platform", blurb: "Figbloom's customers, billing and operations.", backLabel: "Back to platform screens" },
};

/** What the phone knows about a person when it decides their consoles: the role on their profile and the admin areas they hold. */
export interface ConsoleHolder {
  role: Role;
  /** A teacher's or other staff member's admin areas. Ignored for every other role. */
  adminAreas?: readonly AdminArea[];
}

/**
 * The consoles this person holds, in the order they are offered. The first is where the phone opens: a teacher opens on their
 * own console, and a teacher with admin areas can switch to the admin one; other staff with areas open on the admin console
 * (as they always have) and can switch to their own staff console. A person who holds none gets an empty list: a parent, a
 * learner and a driver have their own screens, not consoles, and an account with no school or no organization has nothing to open.
 *
 * The admin rules are phoneConsolesFor's (adminAreas.ts): a school admin has the admin console; a teacher gains it when they hold
 * areas; other staff open it for any area they hold except the visitor log alone, which the phone has no screen for.
 * Every member of staff holds the staff console, so they are no longer turned away for lack of an area. An org admin holds the
 * organization console and a platform administrator the platform console. Acting inside a school as an org admin is a later part
 * (it needs the API: POST /v1/auth/select-tenant).
 */
export function consolesFor(me: ConsoleHolder): ConsoleId[] {
  const admin = phoneConsolesFor(me.role, me.adminAreas ?? []).admin !== null;
  switch (me.role) {
    case "school_admin": return ["admin"];
    case "teacher": return admin ? ["own", "admin"] : ["own"];
    case "staff": return admin ? ["admin", "staff"] : ["staff"];
    case "org_admin": return ["org"];
    case "super_admin": return ["platform"];
    default: return [];
  }
}
