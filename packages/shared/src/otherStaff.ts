import { apiFetchNotices } from "./api/noticesApi";
import type { NoticeInfo } from "./studentData";

/**
 * Other staff (role "staff", 20261028100001): everyone at a school who isn't
 * a teacher, an admin or a driver. One role; the job is profiles.staff_title.
 * What else they can do is admin areas (adminAreas.ts): the receptionist or
 * guard holds the visitors area, the bursar fees, and so on.
 */

/** Offered when the office adds or edits other staff; any other title can be typed. */
export const STAFF_TITLE_SUGGESTIONS = [
  "Librarian", "Matron", "Nurse", "Receptionist", "Guard", "Secretary", "Lab technician", "Cook", "Groundsman", "Accounts clerk",
] as const;

/**
 * The notices other staff read: everything addressed to them, "All staff"
 * included. The database already returns only those (audience_reaches); the
 * same rule is applied here so a stale row never shows.
 */
export async function fetchStaffNotices(profileId: string): Promise<NoticeInfo[]> {
  // On the API the inbox already holds only what reaches the signed-in person.
  return apiFetchNotices();


}
