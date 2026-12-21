import {
  ACTIVITY_CATEGORY_LABEL, ACTIVITY_NOT_BILLED_REASON_LABEL, toSpreadsheetCsv,
  type ActivityNotBilledReason, type ApiActivityReport, type ApiActivityReportParticipant, type ApiActivityReportRow,
} from "@figbloom/shared";

/**
 * The logic of the Activities report screen (ActivityReport.tsx), free of React so it can be tested on its own. The report is the server's
 * (`GET /finance/reports/activities?term_id=`, read from the term's live invoice lines): per activity, the patrons, the members, the price a
 * member pays, the learners billed and the billed total, the status of their invoices, and the members who were NOT billed. This file orders,
 * words and writes it out as CSV; the only figures it works out are sums of the server's own (the billed total of the activities). Amounts are
 * minor units (cents).
 *
 * The rosters ("Who is in each activity") are the server's `participants`: every member of an activity, whatever the activity bills. This file
 * orders them (class, then name), words what each was billed and writes them out as CSV; it decides nothing about who is a member.
 */

/** Said on the screen, once: what the figures are, and the late joiner. */
export const REPORT_NOTE =
  "This shows what was billed, not what was paid: a payment settles an invoice, not a single fee line, so paid, part paid, unpaid and overdue are the status of each learner's whole invoice. A learner who joins an activity after the term was billed is not billed automatically: add a charge to their invoice by hand.";

export type ActivityState = "running" | "closed" | "archived";

export interface NotBilledView {
  learnerId: string;
  admissionNo: string;
  name: string;
  /** YYYY-MM-DD, the day the learner joined the activity. */
  joinedOn: string;
  reason: ActivityNotBilledReason;
  reasonLabel: string;
}

export type ParticipantStatus = "paid" | "part_paid" | "unpaid" | "overdue";

export interface ParticipantView {
  learnerId: string;
  admissionNo: string;
  name: string;
  /** The learner's class this term; null when they have none (the table says "No class"). */
  className: string | null;
  role: string | null;
  /** YYYY-MM-DD, the day the learner joined the activity. */
  joinedOn: string;
  billed: boolean;
  amountMinor: number | null;
  /** The whole invoice's status when billed; null otherwise. */
  status: ParticipantStatus | null;
  statusLabel: string | null;
  /** Why a member of a billable activity was not billed, in words; null otherwise. */
  notBilledLabel: string | null;
}

export interface ActivityReportRowView {
  activityId: string;
  name: string;
  kind: string;
  state: ActivityState;
  stateLabel: string;
  feeName: string | null;
  /** Why members are not expected on an invoice (no fee, or the activity is closed or archived); null for a billable activity. */
  billingNote: string | null;
  billable: boolean;
  patrons: string[];
  members: number;
  priceMinor: number | null;
  /** Where the price comes from, in words; null when there is no price this term. */
  priceSourceLabel: string | null;
  learnersBilled: number;
  billedMinor: number;
  paid: number;
  partPaid: number;
  unpaid: number;
  overdue: number;
  /** The full number of members not billed (the list below may be cut). */
  notBilledCount: number;
  notBilled: NotBilledView[];
  /** How many of them the list does not name. */
  notBilledUnlisted: number;
  /** Every member of the activity (the roster), by class then name. */
  participants: ParticipantView[];
}

export interface ActivityReportView {
  rows: ActivityReportRowView[];
  /** The most members named per activity. */
  listLimit: number;
  /** The sum of what the activities billed. */
  totalBilledMinor: number;
  /** The sum of the members not billed, over the activities. */
  notBilledTotal: number;
  /** Billed lines that fit no activity (a rename or a move to another fee after billing); null when there are none. */
  unattributed: { lines: number; learners: number; billedMinor: number } | null;
  /** No activity at all to report on. */
  empty: boolean;
}

const stateOf = (r: ApiActivityReportRow): ActivityState => (r.archived ? "archived" : r.active ? "running" : "closed");
const STATE_LABEL: Record<ActivityState, string> = { running: "Running", closed: "Closed", archived: "Archived" };

function billingNoteOf(r: ApiActivityReportRow, state: ActivityState): string | null {
  if (r.fee_id === null) return "Not billed: no fee linked";
  if (state === "archived") return "Archived: members are not expected on invoices";
  if (state === "closed") return "Closed: members are not expected on invoices";
  return null;
}

const PRICE_SOURCE_LABEL = { activity: "The activity's own price", fee: "The fee's amount" } as const;

const STATUS_LABEL: Record<ParticipantStatus, string> = { paid: "Paid", part_paid: "Part paid", unpaid: "Unpaid", overdue: "Overdue" };

/** Class names in reading order ("Grade 2" before "Grade 10"), a learner with no class last, then by name. */
export function compareParticipants(a: Pick<ParticipantView, "className" | "name" | "admissionNo">, b: Pick<ParticipantView, "className" | "name" | "admissionNo">): number {
  if ((a.className === null) !== (b.className === null)) return a.className === null ? 1 : -1;
  const byClass = (a.className ?? "").localeCompare(b.className ?? "", undefined, { numeric: true, sensitivity: "base" });
  return byClass || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.admissionNo.localeCompare(b.admissionNo);
}

function participantView(p: ApiActivityReportParticipant): ParticipantView {
  return {
    learnerId: p.learner_id, admissionNo: p.admission_no, name: p.full_name, className: p.class_name, role: p.role, joinedOn: p.joined_on,
    billed: p.billed, amountMinor: p.amount_minor, status: p.invoice_status, statusLabel: p.invoice_status === null ? null : STATUS_LABEL[p.invoice_status],
    notBilledLabel: p.not_billed_reason === null ? null : ACTIVITY_NOT_BILLED_REASON_LABEL[p.not_billed_reason],
  };
}

function rowView(r: ApiActivityReportRow): ActivityReportRowView {
  const state = stateOf(r);
  const notBilled = r.members_not_billed.map((m): NotBilledView => ({
    learnerId: m.learner_id, admissionNo: m.admission_no, name: m.full_name, joinedOn: m.joined_on, reason: m.reason, reasonLabel: ACTIVITY_NOT_BILLED_REASON_LABEL[m.reason],
  }));
  return {
    activityId: r.activity_id, name: r.name, kind: ACTIVITY_CATEGORY_LABEL[r.category], state, stateLabel: STATE_LABEL[state],
    feeName: r.fee_name, billingNote: billingNoteOf(r, state), billable: r.billable,
    patrons: r.patrons.map((p) => p.full_name).sort((a, b) => a.localeCompare(b)),
    members: r.members, priceMinor: r.price_minor, priceSourceLabel: r.price_source === null ? null : PRICE_SOURCE_LABEL[r.price_source],
    learnersBilled: r.learners_billed, billedMinor: r.billed_minor,
    paid: r.invoice_status.paid, partPaid: r.invoice_status.part_paid, unpaid: r.invoice_status.unpaid, overdue: r.invoice_status.overdue,
    notBilledCount: r.members_not_billed_count, notBilled, notBilledUnlisted: Math.max(0, r.members_not_billed_count - notBilled.length),
    participants: r.participants.map(participantView).sort(compareParticipants),
  };
}

/** The report as the screen shows it: the activities by name, the server's figures untouched, and the sums the footer needs. */
export function reportView(report: ApiActivityReport): ActivityReportView {
  const rows = report.activities.map(rowView).sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.activityId.localeCompare(b.activityId));
  const u = report.unattributed;
  return {
    rows,
    listLimit: report.not_billed_list_limit,
    totalBilledMinor: rows.reduce((sum, r) => sum + r.billedMinor, 0),
    notBilledTotal: rows.reduce((sum, r) => sum + r.notBilledCount, 0),
    unattributed: u.lines > 0 ? { lines: u.lines, learners: u.learners, billedMinor: u.billed_minor } : null,
    empty: rows.length === 0,
  };
}

const plural = (n: number, one: string, many: string) => (n === 1 ? one : many);

/** The line above the table. */
export function reportSummary(view: Pick<ActivityReportView, "rows" | "empty">, termLabel: string): string {
  if (view.empty) return `There are no activities to report on for ${termLabel}. Add an activity, link it to an activity fee and bill the term.`;
  const n = view.rows.length;
  const billable = view.rows.filter((r) => r.billable).length;
  return `${n.toLocaleString()} ${plural(n, "activity", "activities")} for ${termLabel}, ${billable.toLocaleString()} of them billed.`;
}

/** The note about billed lines that fit no activity, or null when there are none. */
export function unattributedNote(view: Pick<ActivityReportView, "unattributed">, money: (minor: number) => string): string | null {
  const u = view.unattributed;
  if (!u) return null;
  return `Some billed lines could not be matched to an activity, for example after a rename or a move to another fee: ${u.lines.toLocaleString()} ${plural(u.lines, "line", "lines")} for ${u.learners.toLocaleString()} ${plural(u.learners, "learner", "learners")}, ${money(u.billedMinor)}. They are not in the rows below.`;
}

/** "and 23 more not listed" under a list that was cut, or null when every member is named. */
export function notListedNote(row: Pick<ActivityReportRowView, "notBilledUnlisted">): string | null {
  return row.notBilledUnlisted > 0 ? `and ${row.notBilledUnlisted.toLocaleString()} more not listed` : null;
}

/** Said once when any list was cut: the counts are whole, the names are the first ones. */
export function cappedNote(view: Pick<ActivityReportView, "rows" | "listLimit">): string | null {
  if (!view.rows.some((r) => r.notBilledUnlisted > 0)) return null;
  return `The report names at most ${view.listLimit.toLocaleString()} members not billed for each activity. The counts are complete, and so is the activities file; the members file has the names listed.`;
}

/** The activities that have members not billed, for the lists under the table. */
export function activitiesWithNotBilled(view: Pick<ActivityReportView, "rows">): ActivityReportRowView[] {
  return view.rows.filter((r) => r.notBilledCount > 0);
}

/** "3 paid, 1 part paid, 2 unpaid, 0 overdue" in one phrase, for a row read aloud or in a tooltip. */
export function statusText(row: Pick<ActivityReportRowView, "paid" | "partPaid" | "unpaid" | "overdue">): string {
  return `${row.paid} paid, ${row.partPaid} part paid, ${row.unpaid} unpaid, ${row.overdue} overdue`;
}

// ---------------------------------------------------------------- CSV

/** A money amount in whole units for a spreadsheet: "1500", or "1500.50" when it has cents. No symbol, no separator. */
export function plainAmount(minor: number): string {
  return minor % 100 === 0 ? String(minor / 100) : (minor / 100).toFixed(2);
}

/** One row per activity. `currency` is the school's symbol (e.g. "KSh"), named in the headings of the money columns. */
export function activitiesCsv(view: Pick<ActivityReportView, "rows">, currency: string): string {
  const header = [
    "Activity", "Kind", "Status", "Fee", `Price (${currency})`, "Price from", "Patrons", "Members", "Learners billed", `Billed (${currency})`,
    "Paid", "Part paid", "Unpaid", "Overdue", "Members not billed",
  ];
  const rows = view.rows.map((r) => [
    r.name, r.kind, r.stateLabel, r.feeName ?? "", r.priceMinor === null ? "" : plainAmount(r.priceMinor), r.priceSourceLabel ?? "", r.patrons.join("; "),
    String(r.members), String(r.learnersBilled), plainAmount(r.billedMinor), String(r.paid), String(r.partPaid), String(r.unpaid), String(r.overdue), String(r.notBilledCount),
  ]);
  return toSpreadsheetCsv(header, rows);
}

/** One row per member not billed, with the activity and the reason. Only the members the report names (it is cut per activity). */
export function notBilledCsv(view: Pick<ActivityReportView, "rows">): string {
  const header = ["Activity", "Admission no", "Learner", "Joined on", "Reason"];
  const rows = view.rows.flatMap((r) => r.notBilled.map((m) => [r.name, m.admissionNo, m.name, m.joinedOn, m.reasonLabel]));
  return toSpreadsheetCsv(header, rows);
}

/** Whether the members file has anything in it. */
export function hasNotBilledRows(view: Pick<ActivityReportView, "rows">): boolean {
  return view.rows.some((r) => r.notBilled.length > 0);
}

const slug = (text: string) => text.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");

/** "activities-2026-term-1.csv" / "activities-members-not-billed-2026-term-1.csv". */
export function reportFileName(kind: "activities" | "members-not-billed", yearLabel: string, termLabel: string): string {
  const parts = [kind === "activities" ? "activities" : "activities-members-not-billed", slug(yearLabel), slug(termLabel)].filter(Boolean);
  return `${parts.join("-")}.csv`;
}

// ---------------------------------------------------------------- rosters

/** "No class" where the learner has none this term. */
export const NO_CLASS_LABEL = "No class";

/** The "show" choice that means every activity. */
export const ALL_ACTIVITIES = "all";

const placesIn = (rows: ReadonlyArray<Pick<ActivityReportRowView, "participants">>) => rows.reduce((n, r) => n + r.participants.length, 0);

/** The activities a roster shows: all of them, or the one picked (an unknown pick, e.g. after the term changed, shows all). */
export function rosterRows(view: Pick<ActivityReportView, "rows">, pick: string): ActivityReportRowView[] {
  if (pick === ALL_ACTIVITIES) return view.rows;
  const one = view.rows.filter((r) => r.activityId === pick);
  return one.length > 0 ? one : view.rows;
}

/** The pick to use: the one chosen while it is still an activity of the report, else all. */
export function validRosterPick(view: Pick<ActivityReportView, "rows">, pick: string): string {
  return pick !== ALL_ACTIVITIES && view.rows.some((r) => r.activityId === pick) ? pick : ALL_ACTIVITIES;
}

/** The line above the rosters: how many places the activities hold, and how many have nobody yet. */
export function rosterSummary(rows: ReadonlyArray<Pick<ActivityReportRowView, "participants">>): string {
  if (rows.length === 0) return "There are no activities to list.";
  const places = placesIn(rows);
  const empty = rows.filter((r) => r.participants.length === 0).length;
  const head = `${places.toLocaleString()} ${plural(places, "place", "places")} in ${rows.length.toLocaleString()} ${plural(rows.length, "activity", "activities")}`;
  return empty > 0 ? `${head}; ${empty.toLocaleString()} with nobody in ${plural(empty, "it", "them")} yet.` : `${head}.`;
}

/** "28 members" / "1 member", for a roster heading. */
export function memberCount(n: number): string {
  return `${n.toLocaleString()} ${plural(n, "member", "members")}`;
}

/** What a member's billing cell says: the amount and the invoice's status, why they were not billed, or nothing for an activity that bills nobody. */
export function participantBilling(p: ParticipantView, row: Pick<ActivityReportRowView, "billable">): { amountMinor: number | null; text: string } {
  if (p.billed) return { amountMinor: p.amountMinor, text: p.statusLabel ?? "" };
  if (row.billable) return { amountMinor: null, text: p.notBilledLabel ?? "Not billed" };
  return { amountMinor: null, text: "" };
}

/** The rosters of the shown activities as CSV: one row per member, the activity named on every row so one file serves them all. */
export function participantsCsv(view: Pick<ActivityReportView, "rows">, pick: string, currency: string): string {
  const header = ["Activity", "Admission no", "Learner", "Class", "Role", "Joined on", `Billed (${currency})`, "Invoice status", "Not billed because"];
  const rows = rosterRows(view, pick).flatMap((r) =>
    r.participants.map((p) => [
      r.name, p.admissionNo, p.name, p.className ?? "", p.role ?? "", p.joinedOn, p.amountMinor === null ? "" : plainAmount(p.amountMinor), p.statusLabel ?? "", p.notBilledLabel ?? "",
    ]),
  );
  return toSpreadsheetCsv(header, rows);
}

/** Whether the rosters file has anything in it. */
export function hasParticipants(view: Pick<ActivityReportView, "rows">, pick: string): boolean {
  return rosterRows(view, pick).some((r) => r.participants.length > 0);
}

/** "activity-rosters-2026-term-1.csv", or "activity-roster-karate-2026-term-1.csv" for one activity. */
export function rosterFileName(yearLabel: string, termLabel: string, activityName?: string): string {
  const parts = [activityName === undefined ? "activity-rosters" : `activity-roster-${slug(activityName)}`, slug(yearLabel), slug(termLabel)].filter(Boolean);
  return `${parts.join("-")}.csv`;
}

/** The proposed file name of the printed page ("Activity roster - Karate - Term 1 - School name"). */
export function rosterPrintTitle(schoolName: string, termLabel: string, activityName: string | null): string {
  return [activityName === null ? "Activity rosters" : `Activity roster - ${activityName}`, termLabel, schoolName].filter(Boolean).join(" - ");
}
