import type { ApiInvoiceAdjustment, ApiInvoiceDetail } from "@figbloom/shared";
import { adjustmentLine, chargeRows, dayLabel, lineGroups, lineNameMap, statusView, takenOffLineIds, totalRows, type StatusTone } from "./InvoiceActionsView";

/**
 * Pure view builder for printing one learner's invoice (InvoicePrint.tsx), free of React so it can be tested on its own.
 * Produces the same reference (`FIG-XXXXXXXX`), grouped fee lines, live charges, discounts/adjustments and totals as the
 * invoice window and server PDF so printed paper, screen and PDF never disagree. How to pay is the school's own details.
 */

/** The school's own payment details, as Term setup saves them and the parent Fees page shows them ("How to pay"). */
export interface InvoicePrintSchool {
  name: string;
  county?: string | null;
  moeRegistration?: string | null;
  paybill?: string | null;
  /** The account number the school gives with its paybill (migration 181); never made up here. */
  paybillAccount?: string | null;
  till?: string | null;
  bankDetails?: string | null;
  notes?: string | null;
}

export interface InvoicePrintLearner {
  name: string;
  cls?: string | null;
  admissionNo?: string | null;
}

export interface InvoicePrintGroup {
  heading: string;
  subtotal: string;
  /** `takenOff`: the fee was taken off this invoice (migration 205): shown struck through, not in the heading's subtotal, as in the invoice window. */
  lines: Array<{ id: string; name: string; amount: string; takenOff: boolean }>;
}

export interface InvoicePrintCharge {
  id: string;
  reason: string;
  date: string;
  amount: string;
}

export interface InvoicePrintTotal {
  label: string;
  amount: string;
  strong: boolean;
  tone?: "warn";
}

export interface InvoicePrintDoc {
  reference: string;
  schoolName: string;
  schoolMeta: string[];
  termName: string;
  statusLabel: string;
  statusTone: StatusTone;
  dueDate: string;
  issuedDate: string;
  printedOn: string;
  learnerName: string;
  learnerMeta: string[];
  voidedNote: string | null;
  groups: InvoicePrintGroup[];
  charges: InvoicePrintCharge[];
  adjustments: Array<{ id: string; date: string; text: string }>;
  totals: InvoicePrintTotal[];
  paymentLines: string[];
}

/** Matches `invoiceReference` in `apps/api/src/modules/finance/invoicePdf.ts`. */
export function invoiceRef(invoiceId: string): string {
  return `FIG-${invoiceId.slice(0, 8).toUpperCase()}`;
}

/** Proposed PDF filename when the browser print dialog saves to PDF. */
export function invoicePrintTitle(schoolName: string, learnerName: string, termName: string): string {
  return `Invoice - ${learnerName} - ${termName} - ${schoolName}`;
}

/** Build the printable invoice document from the API detail response. Cancelled charges are omitted from the payable list. */
export function buildInvoicePrintDoc(input: {
  detail: ApiInvoiceDetail;
  learner: InvoicePrintLearner;
  termName: string;
  school: InvoicePrintSchool;
  money: (minor: number) => string;
  printedOn: string;
}): InvoicePrintDoc {
  const { detail, learner, termName, school, money, printedOn } = input;
  const inv = detail.invoice;
  const reference = invoiceRef(inv.id);
  const status = statusView(inv);

  const schoolMeta = [
    school.county?.trim() || null,
    school.moeRegistration?.trim() ? `MOE: ${school.moeRegistration.trim()}` : null,
  ].filter((x): x is string => x !== null);

  const learnerMeta = [
    learner.admissionNo?.trim() ? `Adm No: ${learner.admissionNo.trim()}` : null,
    learner.cls?.trim() && learner.cls.trim() !== "—" ? `Class: ${learner.cls.trim()}` : null,
  ].filter((x): x is string => x !== null);

  const takenOff = takenOffLineIds(detail.adjustments);
  const groups: InvoicePrintGroup[] = lineGroups(detail.lines, takenOff).map((g) => ({
    heading: g.heading,
    subtotal: money(g.subtotalMinor),
    lines: g.lines.map((l) => ({ id: l.id, name: l.name, amount: money(l.amount_minor), takenOff: takenOff.has(l.id) })),
  }));
  const lineNames = lineNameMap(detail.lines);

  const charges: InvoicePrintCharge[] = chargeRows(detail.charges)
    .filter((c) => !c.cancelled)
    .map((c) => ({ id: c.id, reason: c.reason, date: dayLabel(c.addedAt), amount: money(c.amountMinor) }));

  const adjustments = detail.adjustments.map((a: ApiInvoiceAdjustment) => ({
    id: a.id,
    date: dayLabel(a.created_at),
    text: adjustmentLine(a, money, lineNames),
  }));

  const totals: InvoicePrintTotal[] = totalRows(inv, detail.adjustments).map((t) => ({
    label: t.label,
    amount: money(t.amountMinor),
    strong: t.strong === true,
    ...(t.tone ? { tone: t.tone } : {}),
  }));

  // the school's options as the parent Fees page lists them: the paybill with the school's own account number (when it set one), the till,
  // the bank and its notes; the invoice reference is said apart, so a parent is never told an account number the school did not give
  const paymentLines: string[] = [];
  const paybill = school.paybill?.trim();
  if (paybill) {
    const account = school.paybillAccount?.trim();
    paymentLines.push(account ? `M-Pesa Paybill: ${paybill} · Account number: ${account}` : `M-Pesa Paybill: ${paybill}`);
  }
  if (school.till?.trim()) paymentLines.push(`M-Pesa Till: ${school.till.trim()}`);
  if (school.bankDetails?.trim()) paymentLines.push(`Bank: ${school.bankDetails.trim()}`);
  if (school.notes?.trim()) paymentLines.push(school.notes.trim());
  paymentLines.push(`Invoice reference: ${reference}`);

  const voidedNote = inv.status === "voided"
    ? `VOIDED on ${dayLabel(inv.voided_at)}. Reason: ${inv.void_reason ?? "none given"}. Keep for record only; nothing is due on this invoice.`
    : null;

  return {
    reference,
    schoolName: school.name,
    schoolMeta,
    termName,
    statusLabel: status.label,
    statusTone: status.tone,
    dueDate: dayLabel(inv.due_on) || inv.due_on,
    issuedDate: dayLabel(inv.created_at),
    printedOn,
    learnerName: learner.name,
    learnerMeta,
    voidedNote,
    groups,
    charges,
    adjustments,
    totals,
    paymentLines,
  };
}
