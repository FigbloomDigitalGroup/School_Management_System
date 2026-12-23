import type { Tx } from "../../db/sql.js";
import { getTermById } from "../academics/structure.js";
import { lineNotTakenOffSql } from "./feeRemovals.js";
import { toMinor } from "./money.js";

/**
 * The activities report (docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 3): per activity, who is in it, what it costs, what the term BILLED
 * for it and who is a member but was NOT billed. Everything about money is read from the term's live (not voided) invoices; a line taken off its
 * invoice (migration 205) is not billed.
 *
 * Tying an invoice line to its activity. A line stores no activity id (the line is a snapshot: name and amount), but the planner
 * (activityFees.ts) names it `<fee item name>, <activity name>` and only ever for a fee with `source = 'activity'`. So a line belongs to
 * the activity of the SAME fee whose name completes that line name:
 *   1. exactly `<the fee item's name>, <activity name>`; else
 *   2. when the fee item was renamed after billing, the line name ends with `, <activity name>` (the longest such activity name wins);
 * and a line that fits no activity of its fee (the activity was renamed after billing, or moved to another fee) is counted in
 * `unattributed`, never guessed. Activity names are unique per school, so the match is never ambiguous.
 * A learner has at most one line per fee item and one live invoice per term, so a learner is billed under at most one activity per fee.
 *
 * "Billed" is what the lines say, NOT who is a member now: a learner who was billed Karate and then moved to Ballet stays billed under
 * Karate, and shows under Ballet as a member who was not billed. Payments settle an invoice, not a line, so the status counts below are
 * the WHOLE invoice's status (paid / part paid / unpaid / overdue) for the learners billed under the activity, never a per-line figure.
 *
 * The roster. `participants` names EVERY member of the activity who is an active learner (the cut-off list above is only the members who were
 * not billed), with the learner's class for the term's academic year, the role they hold in the activity, and what the term billed them under
 * it: the amount of their line(s) and the whole invoice's status. It is the answer to "who is in each activity?", for any activity, billed or
 * not, and it is never cut: `participants.length` is `members`.
 */

/** The longest list of unbilled members returned per activity; the full number is `members_not_billed_count`. */
export const NOT_BILLED_LIST_LIMIT = 50;

export type NotBilledReason =
  /** The learner has no live invoice for the term (not billed at all). */
  | "no_invoice"
  /** The learner has the term's invoice, which was written before they joined the activity: a late joiner, not billed automatically (add a charge by hand). */
  | "joined_after_billing"
  /** The learner has the term's invoice and was already a member when it was written, but it has no line for this activity (the fee's audience or rules left them out, or the activity was linked to the fee after billing). */
  | "not_on_invoice";

export interface ActivityReportMember {
  learner_id: string;
  admission_no: string;
  full_name: string;
  /** The day (school local date) they joined the activity. */
  joined_on: string;
  reason: NotBilledReason;
}

/** One member of an activity, as the roster lists them. */
export interface ActivityReportParticipant {
  learner_id: string;
  admission_no: string;
  full_name: string;
  /** The learner's class in the term's academic year; null when they have none that year. */
  class_name: string | null;
  /** The role they hold in the activity (e.g. Captain); null when none. */
  role: string | null;
  /** The day (school local date) they joined the activity. */
  joined_on: string;
  /** True when the term has a live invoice line of this activity for them. */
  billed: boolean;
  /** The sum of their live line(s) of this activity this term, in minor units; null when they were not billed under it. */
  amount_minor: number | null;
  /** The WHOLE invoice's status when they were billed under the activity; null otherwise. */
  invoice_status: keyof ActivityReportInvoiceStatus | null;
  /** Why they were not billed; set only for a member of a billable activity who was not billed, null otherwise (same words as `members_not_billed`). */
  not_billed_reason: NotBilledReason | null;
}

export interface ActivityReportInvoiceStatus {
  paid: number;
  part_paid: number;
  unpaid: number;
  overdue: number;
}

export interface ActivityReportActivity {
  activity_id: string;
  name: string;
  category: string;
  active: boolean;
  archived: boolean;
  fee_id: string | null;
  fee_name: string | null;
  /** True when the activity has a fee and is active and not archived: only then is a member expected on an invoice. */
  billable: boolean;
  patrons: Array<{ teacher_user_id: string; full_name: string }>;
  /** Members who are active learners. */
  members: number;
  /** The price a member pays this term: the activity's own price, else the fee item's amount for the term; null when neither exists. */
  price_minor: number | null;
  price_source: "activity" | "fee" | null;
  /** Learners with a live invoice line tied to this activity this term. */
  learners_billed: number;
  /** Sum of those lines. */
  billed_minor: number;
  /** Whole-invoice status of the learners billed under this activity. */
  invoice_status: ActivityReportInvoiceStatus;
  members_not_billed_count: number;
  /** The first NOT_BILLED_LIST_LIMIT of them by name. */
  members_not_billed: ActivityReportMember[];
  /** Every member who is an active learner, by name: the roster (see the note at the top of the file). */
  participants: ActivityReportParticipant[];
}

export interface ActivityReport {
  term_id: string;
  academic_year_id: string;
  not_billed_list_limit: number;
  activities: ActivityReportActivity[];
  /** Activity-fee lines of the term that fit no activity (see the note above). */
  unattributed: { lines: number; learners: number; billed_minor: number };
}

type ActivityRow = {
  id: string;
  name: string;
  category: string;
  active: boolean;
  archived_at: string | null;
  fee_id: string | null;
  price_minor: string | null;
  fee_name: string | null;
};
type LineRow = {
  fee_id: string;
  item_name: string;
  line_name: string;
  amount_minor: string;
  learner_id: string;
  status: keyof ActivityReportInvoiceStatus;
};

/** The activity a line of an activity fee belongs to (see the note at the top of the file), or null. */
export function activityOfLine(line: { item_name: string; line_name: string }, candidates: Array<{ id: string; name: string }>): string | null {
  const exact = candidates.find((a) => line.line_name === `${line.item_name}, ${a.name}`);
  if (exact) return exact.id;
  let best: { id: string; name: string } | null = null;
  for (const a of candidates) {
    if (line.line_name.endsWith(`, ${a.name}`) && (!best || a.name.length > best.name.length)) best = a;
  }
  return best ? best.id : null;
}

export async function activityReport(tx: Tx, input: { tenantId: string; termId: string }): Promise<ActivityReport> {
  const term = await getTermById(tx, { tenantId: input.tenantId, termId: input.termId });
  const t = input.tenantId;

  const acts = await tx.query<ActivityRow>(
    `SELECT a.id, a.name, a.category, a.active, a.archived_at, a.fee_id, a.price_minor, f.name AS fee_name
       FROM activities a LEFT JOIN finance_fees f ON f.tenant_id = a.tenant_id AND f.id = a.fee_id
      WHERE a.tenant_id = $1 ORDER BY lower(a.name), a.id`,
    [t],
  );
  // the price of each activity fee in THIS term (one active item per fee and term)
  const items = await tx.query<{ fee_id: string; amount_minor: string }>(
    `SELECT i.fee_id, i.amount_minor FROM finance_fee_items i JOIN finance_fees f ON f.tenant_id = i.tenant_id AND f.id = i.fee_id
      WHERE i.tenant_id = $1 AND i.term_id = $2 AND i.active AND f.source = 'activity'`,
    [t, input.termId],
  );
  const feePrice = new Map(items.rows.map((r) => [r.fee_id, toMinor(r.amount_minor)]));

  // every live line of an activity fee this term, with the whole invoice's status (the school's own today, as everywhere else)
  const lines = await tx.query<LineRow>(
    `SELECT fi.fee_id, fi.name AS item_name, ln.name AS line_name, ln.amount_minor, inv.learner_id,
            public.finance_invoice_status(inv.total_minor, inv.paid_minor, inv.due_on, public.finance_school_today($1)) AS status
       FROM finance_invoice_lines ln
       JOIN finance_invoices inv ON inv.tenant_id = ln.tenant_id AND inv.id = ln.invoice_id AND inv.voided_at IS NULL AND ${lineNotTakenOffSql("ln")}
       JOIN finance_fee_items fi ON fi.tenant_id = ln.tenant_id AND fi.id = ln.fee_item_id
       JOIN finance_fees f ON f.tenant_id = fi.tenant_id AND f.id = fi.fee_id AND f.source = 'activity'
      WHERE ln.tenant_id = $1 AND inv.term_id = $2`,
    [t, input.termId],
  );

  const byFee = new Map<string, Array<{ id: string; name: string }>>();
  for (const a of acts.rows) {
    if (!a.fee_id) continue;
    const list = byFee.get(a.fee_id) ?? [];
    list.push({ id: a.id, name: a.name });
    byFee.set(a.fee_id, list);
  }
  type Billed = { learners: Map<string, { status: keyof ActivityReportInvoiceStatus; minor: number }>; minor: number };
  const billed = new Map<string, Billed>();
  const orphan = { lines: 0, learners: new Set<string>(), minor: 0 };
  for (const ln of lines.rows) {
    const id = activityOfLine(ln, byFee.get(ln.fee_id) ?? []);
    if (!id) {
      orphan.lines++;
      orphan.learners.add(ln.learner_id);
      orphan.minor += toMinor(ln.amount_minor);
      continue;
    }
    const b = billed.get(id) ?? { learners: new Map(), minor: 0 };
    const lineMinor = toMinor(ln.amount_minor);
    const mine = b.learners.get(ln.learner_id);
    b.learners.set(ln.learner_id, { status: ln.status, minor: (mine?.minor ?? 0) + lineMinor });
    b.minor += lineMinor;
    billed.set(id, b);
  }

  // members who are active learners, with the term's live invoice (if any) and the school-local day it was written
  // and the class each one is in for the term's academic year (the same lookup the billing planner uses)
  const members = await tx.query<{
    activity_id: string; learner_id: string; joined_on: string; role: string | null; admission_no: string; full_name: string; class_name: string | null; invoiced_on: string | null;
  }>(
    `SELECT m.activity_id, m.learner_id, m.joined_on::text AS joined_on, m.role, l.admission_no, l.full_name, cls.name AS class_name,
            (inv.created_at AT TIME ZONE COALESCE((SELECT tn.timezone FROM tenants tn WHERE tn.id = $1), 'Africa/Nairobi'))::date::text AS invoiced_on
       FROM activity_members m
       JOIN learners l ON l.tenant_id = m.tenant_id AND l.id = m.learner_id AND l.active
       LEFT JOIN LATERAL (SELECT c.name FROM class_memberships cm
                            JOIN classes c ON c.tenant_id = cm.tenant_id AND c.id = cm.class_id
                           WHERE cm.tenant_id = m.tenant_id AND cm.learner_id = m.learner_id AND cm.active AND cm.academic_year_id = $3
                           ORDER BY cm.created_at DESC, cm.id
                           LIMIT 1) cls ON true
       LEFT JOIN finance_invoices inv ON inv.tenant_id = m.tenant_id AND inv.learner_id = m.learner_id AND inv.term_id = $2 AND inv.voided_at IS NULL
      WHERE m.tenant_id = $1
      ORDER BY lower(l.full_name), l.admission_no, m.learner_id`,
    [t, input.termId, term.academic_year_id],
  );
  const membersOf = new Map<string, typeof members.rows>();
  for (const m of members.rows) {
    const list = membersOf.get(m.activity_id) ?? [];
    list.push(m);
    membersOf.set(m.activity_id, list);
  }

  const patrons = await tx.query<{ activity_id: string; teacher_user_id: string; full_name: string }>(
    `SELECT p.activity_id, p.teacher_user_id, u.full_name
       FROM activity_patrons p JOIN users u ON u.id = p.teacher_user_id
      WHERE p.tenant_id = $1 ORDER BY u.full_name, p.teacher_user_id`,
    [t],
  );
  const patronsOf = new Map<string, Array<{ teacher_user_id: string; full_name: string }>>();
  for (const p of patrons.rows) {
    const list = patronsOf.get(p.activity_id) ?? [];
    list.push({ teacher_user_id: p.teacher_user_id, full_name: p.full_name });
    patronsOf.set(p.activity_id, list);
  }

  const out: ActivityReportActivity[] = [];
  for (const a of acts.rows) {
    const b = billed.get(a.id);
    const archived = a.archived_at !== null;
    if (archived && !b) continue; // an archived activity is only reported for a term it billed
    const mine = membersOf.get(a.id) ?? [];
    const billable = a.fee_id !== null && a.active && !archived;
    const notBilled: ActivityReportMember[] = [];
    const participants: ActivityReportParticipant[] = [];
    let notBilledCount = 0;
    for (const m of mine) {
      const line = b?.learners.get(m.learner_id);
      let reason: NotBilledReason | null = null;
      if (billable && !line) {
        reason = m.invoiced_on === null ? "no_invoice" : m.joined_on >= m.invoiced_on ? "joined_after_billing" : "not_on_invoice";
        notBilledCount++;
        if (notBilled.length < NOT_BILLED_LIST_LIMIT) {
          notBilled.push({ learner_id: m.learner_id, admission_no: m.admission_no, full_name: m.full_name, joined_on: m.joined_on, reason });
        }
      }
      participants.push({
        learner_id: m.learner_id, admission_no: m.admission_no, full_name: m.full_name, class_name: m.class_name, role: m.role, joined_on: m.joined_on,
        billed: line !== undefined, amount_minor: line ? line.minor : null, invoice_status: line ? line.status : null, not_billed_reason: reason,
      });
    }
    const status: ActivityReportInvoiceStatus = { paid: 0, part_paid: 0, unpaid: 0, overdue: 0 };
    for (const l of b?.learners.values() ?? []) status[l.status]++;
    const ownPrice = a.price_minor === null ? null : toMinor(a.price_minor);
    const fromFee = a.fee_id !== null ? feePrice.get(a.fee_id) ?? null : null;
    out.push({
      activity_id: a.id,
      name: a.name,
      category: a.category,
      active: a.active,
      archived,
      fee_id: a.fee_id,
      fee_name: a.fee_name,
      billable,
      patrons: patronsOf.get(a.id) ?? [],
      members: mine.length,
      price_minor: ownPrice ?? fromFee,
      price_source: ownPrice !== null ? "activity" : fromFee !== null ? "fee" : null,
      learners_billed: b?.learners.size ?? 0,
      billed_minor: b?.minor ?? 0,
      invoice_status: status,
      members_not_billed_count: notBilledCount,
      members_not_billed: notBilled,
      participants,
    });
  }
  return {
    term_id: term.id,
    academic_year_id: term.academic_year_id,
    not_billed_list_limit: NOT_BILLED_LIST_LIMIT,
    activities: out,
    unattributed: { lines: orphan.lines, learners: orphan.learners.size, billed_minor: orphan.minor },
  };
}
