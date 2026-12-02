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
}

export async function getAnnouncementReach(tx: Tx): Promise<AnnouncementReach> {
  const res = await tx.query<{ reach: AnnouncementReach }>(`SELECT public.communications_announcement_reach() AS reach`);
  return res.rows[0]!.reach;
}
