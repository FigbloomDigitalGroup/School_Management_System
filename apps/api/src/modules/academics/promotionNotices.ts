import type { Tx } from "../../db/sql.js";

/**
 * Telling the family when a class is promoted (docs/CLASS-PROMOTION.md, "Family notices", migration 149). The Supabase twin is
 * `notifyGuardians` / `messageFor` in `apps/web/src/screens/admin/PromoteClass.tsx`: one in-app announcement per recipient, the audience
 * that one person, channel in_app only, published now, written by the person who applied. Recipients per learner are every guardian
 * account of the learner and the learner's own login, as `fetchGuardianProfileIds` plus the learner's profile did there.
 *
 * Written by the same transaction as the promotion (`promoteClass` calls this after its writes), so either the promotion and all its
 * notices are saved or none is. The recipients come from the narrow definer function `class_promotion_notice_users`, which answers only
 * for learners this very transaction promoted out of the class (see the migration); the notice rows are ordinary
 * `communications_announcements` rows, as the behaviour notices (`sendSeriousNotices`) are. No push: Supabase sent none, and the
 * behaviour notices send none.
 */

/** What happened to a learner, which picks the words. */
export type PromotionNoticeKind = "promoted" | "repeat" | "graduated" | "left";

/** A class as far as the notice needs it. */
export interface NoticeClass {
  name: string;
  form_level: number | null;
  education_level: string | null;
}

/**
 * Whether a MOVE is a repeat of the year group. On Supabase a repeater stayed in the class (target = source). On the API a class belongs to
 * one academic year, so repeating is a move into next year's class of the SAME year group. The call has no field for it: it is read from
 * the two classes, so a client cannot say one thing to the family and do another. Same form level (both set, and the same education level when both say it) is a repeat; where either
 * class has no form level, the same education level and the same name (case and spacing ignored) is.
 */
export function isRepeatMove(source: NoticeClass, target: NoticeClass): boolean {
  if (source.form_level !== null && target.form_level !== null) {
    // Form levels repeat across levels (PP1 and Grade 1 are both 1), so when both classes say their level it must match too.
    const sameLevel = source.education_level === null || target.education_level === null || source.education_level === target.education_level;
    return source.form_level === target.form_level && sameLevel;
  }
  const norm = (s: string): string => s.trim().replace(/\s+/g, " ").toLowerCase();
  return source.education_level === target.education_level && norm(source.name) === norm(target.name);
}

/** The four notices, in the words Supabase uses. `name` is the learner's full name, `from` the class promoted, `to` the class moved into. */
export function promotionNoticeText(kind: PromotionNoticeKind, name: string, from: string, to: string): { subject: string; body: string } {
  switch (kind) {
    case "repeat":
      return {
        subject: `${name} will repeat ${from}`,
        body: `${name} will repeat ${from} next term rather than moving up. Reach out to the school office if you'd like to talk it through.`,
      };
    case "left":
      return {
        subject: `${name} has left ${from}`,
        body: `${name} is no longer enrolled at the school as of this term's promotion round.`,
      };
    case "graduated":
      return {
        subject: `Congratulations, ${name}!`,
        body: `${name} has completed ${from} and graduated. Congratulations on this milestone!`,
      };
    case "promoted":
      return {
        subject: `Congratulations, ${name}!`,
        body: `${name} has been promoted from ${from} to ${to}. Well done this year!`,
      };
  }
}

export interface PromotionNoticeCounts {
  /** Notices written (one per recipient account per learner). */
  sent: number;
  /** Notices written, by what happened to the learner. */
  by_kind: Record<PromotionNoticeKind, number>;
}

/**
 * Write the notices of a promotion that THIS transaction has just written. `kinds` says what happened to each learner named (the words),
 * `source` and `targets` give the class names. Two statements however many people are told: one read of the recipients (the definer function,
 * with the learners' names), one set-based insert. Nobody reachable means nothing is written and `sent` is 0. Never returns or logs a person.
 */
export async function sendPromotionNotices(
  tx: Tx,
  input: {
    tenantId: string;
    classId: string;
    actorUserId: string;
    source: NoticeClass;
    /** Target class by id (lower case). */
    targets: Map<string, NoticeClass>;
    moves: Array<{ to_class_id: string; learner_ids: string[] }>;
    leavers: string[];
    graduates: string[];
  },
): Promise<PromotionNoticeCounts> {
  const what = new Map<string, { kind: PromotionNoticeKind; to: string }>();
  for (const m of input.moves) {
    const target = input.targets.get(m.to_class_id);
    if (!target) continue; // promoteClass has already refused an unknown target: not reached
    const kind: PromotionNoticeKind = isRepeatMove(input.source, target) ? "repeat" : "promoted";
    for (const l of m.learner_ids) what.set(l, { kind, to: target.name });
  }
  for (const l of input.leavers) what.set(l, { kind: "left", to: "" });
  for (const l of input.graduates) what.set(l, { kind: "graduated", to: "" });

  const counts: PromotionNoticeCounts = { sent: 0, by_kind: { promoted: 0, repeat: 0, graduated: 0, left: 0 } };
  if (what.size === 0) return counts;

  const recipients = await tx.query<{ learner_id: string; user_id: string; full_name: string }>(
    `SELECT n.learner_id, n.user_id, l.full_name
       FROM public.class_promotion_notice_users($1::uuid, $2::uuid[]) AS n
       JOIN learners l ON l.tenant_id = $3 AND l.id = n.learner_id
      ORDER BY n.learner_id, n.user_id`,
    [input.classId, [...what.keys()], input.tenantId],
  );
  if (recipients.rows.length === 0) return counts;

  const userIds: string[] = [];
  const subjects: string[] = [];
  const bodies: string[] = [];
  for (const r of recipients.rows) {
    const w = what.get(r.learner_id);
    if (!w) continue; // the function only answers for learners it was asked about: not reached
    const text = promotionNoticeText(w.kind, r.full_name, input.source.name, w.to);
    userIds.push(r.user_id);
    subjects.push(text.subject);
    bodies.push(text.body);
    counts.by_kind[w.kind] += 1;
  }
  if (userIds.length === 0) return counts;

  // One announcement per person, the audience that one person (what `sendSeriousNotices` writes), published now, by the person who applied.
  await tx.query(
    `INSERT INTO communications_announcements (tenant_id, author_id, subject, body, audience, channels, published_at)
     SELECT $1, $2, u.subject, u.body, jsonb_build_object('kind', 'user', 'user_id', u.user_id), ARRAY['in_app']::text[], now()
       FROM unnest($3::uuid[], $4::text[], $5::text[]) WITH ORDINALITY AS u (user_id, subject, body, ord)
      ORDER BY u.ord`,
    [input.tenantId, input.actorUserId, userIds, subjects, bodies],
  );
  counts.sent = userIds.length;
  return counts;
}
