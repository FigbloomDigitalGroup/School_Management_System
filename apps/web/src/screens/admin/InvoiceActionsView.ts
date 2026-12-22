import {
  INVOICE_CHARGE_REASON_MAX, INVOICE_MAX_MINOR, invoiceReasonProblem, isCalendarDay, parseShillings,
  type ApiInvoiceAdjustment, type ApiInvoiceCharge, type ApiInvoiceLine, type ApiInvoiceView, type InvoiceRights,
} from "@figbloom/shared";

/**
 * The logic of the invoice window on the Fees page (InvoiceActions.tsx), free of React so it can be tested on its own: how the invoice reads
 * (status, lines under their headings, live and cancelled charges, totals), what each change may be before it is sent, which changes the person may
 * make, when the void is refused before asking, and when a retry may reuse the same Idempotency-Key.
 *
 * Nothing here decides what the API will accept: it says in words what the API would refuse, early, from figures the window already read. The
 * API still checks everything.
 */

type Money = (cents: number) => string;

// ---------------------------------------------------------------- how the invoice reads

export type StatusTone = "ok" | "warn" | "info" | "muted";

/** The invoice's status as a word and a colour: paid, part paid, unpaid, overdue (and part paid), voided. */
export function statusView(inv: Pick<ApiInvoiceView, "status" | "paid_minor">): { label: string; tone: StatusTone } {
  switch (inv.status) {
    case "paid": return { label: "Paid", tone: "ok" };
    case "voided": return { label: "Voided", tone: "muted" };
    case "overdue": return { label: inv.paid_minor > 0 ? "Overdue, part paid" : "Overdue", tone: "warn" };
    case "part_paid": return { label: "Part paid", tone: "info" };
    default: return { label: "Unpaid", tone: "muted" };
  }
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

/** A calendar day as "15 Sep 2026", or an ISO time as the day it falls on (on this device); "" when it is not a date. The month is spelled here, not by the locale, so it reads the same everywhere. */
export function dayLabel(value: string | null | undefined): string {
  const text = (value ?? "").trim();
  if (!text) return "";
  const date = /^\d{4}-\d{2}-\d{2}$/.test(text) ? new Date(`${text}T00:00:00`) : new Date(text);
  if (!Number.isFinite(date.getTime())) return "";
  return `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
}

export const OTHER_HEADING = "Other";

export interface LineGroup {
  /** The category heading the fee had when the term was billed; "Other" for a fee without one. */
  heading: string;
  lines: ApiInvoiceLine[];
  subtotalMinor: number;
}

/** The invoice's lines under their headings, in the order the API sends them (the school's heading order, "Other" last). */
export function lineGroups(lines: readonly ApiInvoiceLine[]): LineGroup[] {
  const groups: LineGroup[] = [];
  for (const line of lines) {
    const heading = line.category_name?.trim() ? line.category_name : OTHER_HEADING;
    const last = groups[groups.length - 1];
    if (last && last.heading === heading) {
      last.lines.push(line);
      last.subtotalMinor += line.amount_minor;
    } else groups.push({ heading, lines: [line], subtotalMinor: line.amount_minor });
  }
  return groups;
}

export interface ChargeRow {
  id: string;
  reason: string;
  amountMinor: number;
  /** The day it was added (ISO time as the API stamped it). */
  addedAt: string;
  cancelled: boolean;
  cancelReason: string | null;
}

/** The invoice's charges as rows, live ones first (each group in the order the API sends them), cancelled ones after. */
export function chargeRows(charges: readonly ApiInvoiceCharge[]): ChargeRow[] {
  const rows = charges.map((c) => ({
    id: c.id,
    reason: c.reason,
    amountMinor: c.amount_minor,
    addedAt: c.created_at,
    cancelled: c.voided_at !== null,
    cancelReason: c.void_reason,
  }));
  return [...rows.filter((r) => !r.cancelled), ...rows.filter((r) => r.cancelled)];
}

/** One line for a recorded change of the total: "Total changed from KSh 25,000 to KSh 20,000 (KSh 5,000 less): Bursary". */
export function adjustmentLine(a: Pick<ApiInvoiceAdjustment, "from_total_minor" | "to_total_minor" | "delta_minor" | "reason">, money: Money): string {
  const by = a.delta_minor < 0 ? `${money(-a.delta_minor)} less` : `${money(a.delta_minor)} more`;
  return `Total changed from ${money(a.from_total_minor)} to ${money(a.to_total_minor)} (${by}): ${a.reason}`;
}

export interface TotalRow { label: string; amountMinor: number; strong?: boolean; tone?: "warn" }

/** The figures under the lines: the fees, what was charged on top, what the total was changed by, the billed total, paid and still owed. */
export function totalRows(inv: Pick<ApiInvoiceView, "lines_minor" | "charges_minor" | "adjustments_minor" | "total_minor" | "paid_minor" | "balance_minor" | "status">): TotalRow[] {
  const rows: TotalRow[] = [{ label: "Fees", amountMinor: inv.lines_minor }];
  if (inv.charges_minor > 0) rows.push({ label: "Charges added", amountMinor: inv.charges_minor });
  if (inv.adjustments_minor !== 0) rows.push({ label: "Total changed by", amountMinor: inv.adjustments_minor });
  rows.push({ label: "Billed", amountMinor: inv.total_minor, strong: true });
  rows.push({ label: "Paid", amountMinor: inv.paid_minor });
  if (inv.status !== "voided") rows.push({ label: "Balance", amountMinor: inv.balance_minor, strong: true, ...(inv.balance_minor > 0 ? { tone: "warn" as const } : {}) });
  return rows;
}

// ---------------------------------------------------------------- what the person may do

export type InvoiceActionKind = "due" | "charge" | "total" | "void";

export interface ActionChoice { kind: InvoiceActionKind; label: string }

/** The changes this person may make to this invoice, as buttons. A voided invoice has none; a person without a right does not see the button. */
export function availableActions(inv: Pick<ApiInvoiceView, "status">, rights: InvoiceRights): ActionChoice[] {
  if (inv.status === "voided") return [];
  const out: ActionChoice[] = [];
  if (rights.changeDueDate) out.push({ kind: "due", label: "Change due date" });
  if (rights.administer) {
    out.push({ kind: "charge", label: "Add a charge" });
    out.push({ kind: "total", label: "Change total" });
    out.push({ kind: "void", label: "Void invoice" });
  }
  return out;
}

/** Whether the person may cancel a charge on this invoice. */
export function mayCancelCharges(inv: Pick<ApiInvoiceView, "status">, rights: InvoiceRights): boolean {
  return rights.administer && inv.status !== "voided";
}

/**
 * Whether the invoice can be voided, and if not why, in a line. The API refuses an invoice with a payment, a live charge or a payment proof;
 * the first two are known from the invoice, the proof only when the API says so.
 */
export function voidCheck(inv: Pick<ApiInvoiceView, "status" | "paid_minor" | "charges_minor">, money: Money): { allowed: true } | { allowed: false; why: string } {
  if (inv.status === "voided") return { allowed: false, why: "This invoice is already voided." };
  if (inv.paid_minor > 0) return { allowed: false, why: `${money(inv.paid_minor)} has been paid on this invoice, so it can't be voided. You can change its total instead.` };
  if (inv.charges_minor > 0) return { allowed: false, why: `This invoice has ${money(inv.charges_minor)} of charges on it. Cancel the charges first, then void it.` };
  return { allowed: true };
}

export const VOID_NOTE =
  "Voiding can't be undone. The invoice stays on record, marked void with your reason. The next Bill learners run bills this learner again from the fee structure as it is then.";

// ---------------------------------------------------------------- what each change may be before it is sent

export type Entry<T> = ({ ok: true } & T) | { ok: false; message: string };

/** The new due date: a real day, and not the one it already has. */
export function dueDateEntry(text: string, current: string): Entry<{ dueOn: string }> {
  const day = text.trim();
  if (!isCalendarDay(day)) return { ok: false, message: "Choose the date the invoice is due." };
  if (day === current) return { ok: false, message: "That is already the due date. Choose a different day." };
  return { ok: true, dueOn: day };
}

/** An extra charge: an amount in whole shillings above nothing, and what it is for (up to 200 characters). */
export function chargeEntry(amountText: string, reasonText: string): Entry<{ amountCents: number; reason: string }> {
  const parsed = parseShillings(amountText);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (parsed.cents <= 0) return { ok: false, message: "Enter the amount to charge, in whole shillings." };
  if (parsed.cents > INVOICE_MAX_MINOR) return { ok: false, message: "That amount is too large." };
  const reason = reasonText.trim();
  if (!reason) return { ok: false, message: "Say what the charge is for." };
  if (reason.length > INVOICE_CHARGE_REASON_MAX) return { ok: false, message: `What the charge is for can be at most ${INVOICE_CHARGE_REASON_MAX} characters.` };
  return { ok: true, amountCents: parsed.cents, reason };
}

/** The lowest the total can be set to: what the family has paid, or the live charges if those are more. */
export function totalFloorMinor(inv: Pick<ApiInvoiceView, "paid_minor" | "charges_minor">): number {
  return Math.max(inv.paid_minor, inv.charges_minor);
}

/** What the new-total form says about the floor, in a line. */
export function totalFloorNote(inv: Pick<ApiInvoiceView, "paid_minor" | "charges_minor">, money: Money): string {
  const floor = totalFloorMinor(inv);
  const parts = [`${money(inv.paid_minor)} has been paid`];
  if (inv.charges_minor > 0) parts.push(`${money(inv.charges_minor)} of charges are on it`);
  return `${parts.join(" and ")}, so the total can't go below ${money(floor)}. Use a whole number of shillings; 0 waives the whole invoice.`;
}

/**
 * A new total, in whole shillings, checked the way the API will: not the same as now, not below what is paid or charged, and a reason of 3 to
 * 300 characters. An empty box is not a total of 0: it is asked for.
 */
export function totalEntry(
  amountText: string, reasonText: string, inv: Pick<ApiInvoiceView, "total_minor" | "paid_minor" | "charges_minor">, money: Money,
): Entry<{ newTotalCents: number; expectedTotalCents: number; reason: string }> {
  if (amountText.replace(/[\s,]/g, "") === "") return { ok: false, message: "Enter the new total, in whole shillings." };
  const parsed = parseShillings(amountText);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (parsed.cents > INVOICE_MAX_MINOR) return { ok: false, message: "That amount is too large." };
  if (parsed.cents === inv.total_minor) return { ok: false, message: `That is the invoice's total already (${money(inv.total_minor)}). Enter a different total.` };
  if (parsed.cents < inv.paid_minor) return { ok: false, message: `The total can't be less than the ${money(inv.paid_minor)} already paid.` };
  if (parsed.cents < inv.charges_minor) return { ok: false, message: `The total can't be less than the ${money(inv.charges_minor)} of charges on the invoice. Cancel a charge first if it should come off.` };
  const bad = invoiceReasonProblem(reasonText, "the total is being changed");
  if (bad) return { ok: false, message: bad };
  return { ok: true, newTotalCents: parsed.cents, expectedTotalCents: inv.total_minor, reason: reasonText.trim() };
}

/** "KSh 5,000 less" or "KSh 2,000 more": how far a new total is from the current one, for the line above the button. */
export function totalChangeNote(newTotalCents: number, currentCents: number, money: Money): string {
  if (newTotalCents === currentCents) return "";
  return newTotalCents < currentCents ? `${money(currentCents - newTotalCents)} less than now` : `${money(newTotalCents - currentCents)} more than now`;
}

/** A reason for cancelling a charge or voiding an invoice, trimmed; a sentence when it is too short or too long. */
export function reasonEntry(text: string, what: string): Entry<{ reason: string }> {
  const bad = invoiceReasonProblem(text, what);
  return bad ? { ok: false, message: bad } : { ok: true, reason: text.trim() };
}

// ---------------------------------------------------------------- retrying safely

export interface ActionKey { fingerprint: string; key: string }

/** One string for what a request would send, so two requests with the same contents are recognised as the same. */
export function actionFingerprint(kind: InvoiceActionKind | "cancel", invoiceId: string, parts: ReadonlyArray<string | number>): string {
  return [kind, invoiceId, ...parts].join("|");
}

/**
 * The Idempotency-Key for the request about to be sent: the previous one when nothing was changed since (a double click, or a retry after the
 * answer never came: the API answers the first result instead of changing twice), a new one as soon as anything in the request differs. A
 * window forgets its key once a change went through, so the same charge added on purpose a second time is a second charge.
 */
export function keyForAction(previous: ActionKey | null, fingerprint: string, makeKey: () => string): ActionKey {
  return previous && previous.fingerprint === fingerprint ? previous : { fingerprint, key: makeKey() };
}

// ---------------------------------------------------------------- what is said after a change

export const dueDateMessage = (dueOn: string): string => `Due date changed to ${dayLabel(dueOn)}.`;
export const chargeAddedMessage = (amountCents: number, totalMinor: number, money: Money): string =>
  `${money(amountCents)} charge added. The invoice now comes to ${money(totalMinor)}.`;
export const chargeCancelledMessage = (reason: string, amountMinor: number, money: Money): string =>
  `Charge "${reason}" cancelled. ${money(amountMinor)} comes off the invoice.`;
export const totalChangedMessage = (totalMinor: number, money: Money): string => `Total changed. The invoice now comes to ${money(totalMinor)}.`;
export const invoiceVoidedMessage = (learner: string): string => `${learner}'s invoice voided.`;
