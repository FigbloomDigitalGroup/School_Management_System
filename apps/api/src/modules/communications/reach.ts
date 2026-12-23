import type { Tx } from "../../db/sql.js";

/**
 * How many accounts an announcement reaches, for the composer (docs/ANNOUNCEMENT-REACH.md, migration 140). It is
 * `communications_audience_reaches` (the rule that decides what one person sees) counted for the whole school by one definer
 * function, so the number shown before sending is the number of accounts that would see it. Counts and class ids only.
 */
export interface AnnouncementReach {
  /** Accounts with a live membership at the school, of any role. */
  everyone: number;
  /** The same, by role (only roles that have at least one account). */
  roles: { role: string; accounts: number }[];
  /** Every active class: the parent, learner and staff accounts a `class` audience reaches. */
  classes: { class_id: string; parents: number; students: number; staff: number }[];
  /** Every form level that has an active class: the accounts a `form_level` audience reaches (current academic year for parents and learners). */
  form_levels: { form_level: number; parents: number; students: number; staff: number }[];
  /**
   * Text messages (docs/SMS.md, migration 200): the DISTINCT guardian phone numbers a text to each audience reaches (one text per phone, however
   * many children), counting only numbers that can be texted. `form_levels` is the year number only, in the current academic year.
   */
  sms: {
    whole_school: number;
    classes: { class_id: string; phones: number }[];
    form_levels: { form_level: number; phones: number }[];
  };
}

export async function getAnnouncementReach(tx: Tx): Promise<AnnouncementReach> {
  const res = await tx.query<{ reach: Omit<AnnouncementReach, "sms">; sms: AnnouncementReach["sms"] }>(
    `SELECT public.communications_announcement_reach() AS reach, public.communications_announcement_sms_reach() AS sms`,
  );
  return { ...res.rows[0]!.reach, sms: res.rows[0]!.sms };
}
