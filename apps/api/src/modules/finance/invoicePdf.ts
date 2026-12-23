import type { Tx } from "../../db/sql.js";
import { notFound } from "../../http/errors.js";
import { renderSimplePdf } from "../reporting/exportFormat.js";
import { getInvoiceDetail, groupInvoiceLines, OTHER_HEADING, type InvoiceDetail } from "./invoices.js";

export interface InvoicePdfData {
  schoolName: string;
  schoolCounty: string | null;
  schoolMoeReg: string | null;
  schoolEmail: string | null;
  schoolPhone: string | null;
  termName: string;
  learnerName: string;
  admissionNo: string;
  boarding: boolean;
  guardianNames: string[];
  detail: InvoiceDetail;
}

export function formatKesMinor(amountMinor: number, currency = "KES"): string {
  const whole = (amountMinor / 100).toLocaleString("en-KE", {
    minimumFractionDigits: 2,
    maximumFractionDigits: 2,
  });
  return `${currency} ${whole}`;
}

export function invoiceReference(invoiceId: string): string {
  return `FIG-${invoiceId.slice(0, 8).toUpperCase()}`;
}

/**
 * The text lines of the invoice PDF, top to bottom (the PDF is these lines in one font: what the tests and the renderer share).
 * The fee breakdown is grouped under the school's category headings in their order, lines without a category under "Other" last.
 * An invoice none of whose lines has a category (billed before categories, or by a school that does not use them) has no headings:
 * its breakdown reads exactly as it always did.
 */
export function invoicePdfLines(data: InvoicePdfData): string[] {
  const { detail } = data;
  const inv = detail.invoice;
  const ref = invoiceReference(inv.id);

  const lines: string[] = [];
  if (data.schoolCounty || data.schoolMoeReg) {
    lines.push([data.schoolCounty, data.schoolMoeReg ? `MOE: ${data.schoolMoeReg}` : null].filter(Boolean).join(" | "));
  }
  if (data.schoolPhone || data.schoolEmail) {
    lines.push([data.schoolPhone, data.schoolEmail].filter(Boolean).join(" | "));
  }
  lines.push("----------------------------------------------------------------");
  lines.push(`FEE INVOICE  #${ref}   Status: ${inv.status.toUpperCase()}`);
  lines.push(`Term: ${data.termName}   Due Date: ${inv.due_on}`);
  lines.push(`Learner: ${data.learnerName} (Adm: ${data.admissionNo}) [${data.boarding ? "Boarder" : "Day"}]`);
  if (data.guardianNames.length > 0) {
    lines.push(`Parent/Guardian: ${data.guardianNames.join(", ")}`);
  }
  lines.push("----------------------------------------------------------------");
  lines.push("FEE BREAKDOWN");

  const headings = detail.lines.some((l) => l.category_name != null);
  // a fee taken off (migration 205) stays listed as billed, says so, and comes off below with the other changes of the total; once put back
  // (migration 210) it is billed again: a removal some put-back reverses no longer marks its line
  const putBack = new Set(detail.adjustments.map((a) => a.restores_adjustment_id).filter((id): id is string => typeof id === "string"));
  const takenOff = new Set(
    detail.adjustments.filter((a) => !putBack.has(a.id)).map((a) => a.removed_line_id).filter((id): id is string => typeof id === "string"),
  );
  const lineName = new Map(detail.lines.map((l) => [l.id, l.name]));
  for (const group of groupInvoiceLines(detail.lines)) {
    if (headings) lines.push(`  ${group.heading ?? OTHER_HEADING}`);
    for (const line of group.lines) {
      lines.push(`${headings ? "    " : "  "}- ${line.name}: ${formatKesMinor(line.amount_minor, inv.currency)}${takenOff.has(line.id) ? " (taken off)" : ""}`);
    }
  }
  for (const charge of detail.charges) {
    if (charge.voided_at) continue;
    lines.push(`  + Charge (${charge.reason}): ${formatKesMinor(charge.amount_minor, inv.currency)}`);
  }
  for (const adj of detail.adjustments) {
    const sign = adj.delta_minor >= 0 ? "+" : "-";
    // a discount on the fees (migration 198) says so, with the percentage when it was given as one
    const what =
      adj.kind === "discount" ? (adj.discount_percent != null ? `Discount, ${adj.discount_percent}% of fees` : "Discount")
      : adj.kind === "fee_removed" ? `Taken off: ${(adj.removed_line_id && lineName.get(adj.removed_line_id)) || "a fee"}`
      : adj.kind === "fee_restored" ? `Put back: ${(adj.restored_line_id && lineName.get(adj.restored_line_id)) || "a fee"}`
      : "Adjustment";
    lines.push(`  * ${what} (${adj.reason}): ${sign}${formatKesMinor(Math.abs(adj.delta_minor), inv.currency)}`);
  }

  lines.push("----------------------------------------------------------------");
  lines.push(`Total Billed:    ${formatKesMinor(inv.total_minor, inv.currency)}`);
  lines.push(`Amount Paid:     ${formatKesMinor(inv.paid_minor, inv.currency)}`);
  lines.push(`Balance Due:     ${formatKesMinor(inv.balance_minor, inv.currency)}`);
  if (inv.unapplied_minor > 0) {
    lines.push(`Unapplied Credit: ${formatKesMinor(inv.unapplied_minor, inv.currency)}`);
  }
  lines.push("----------------------------------------------------------------");
  lines.push(`Payment Reference: ${ref} (use when paying via M-Pesa / PayHero / Bank)`);
  return lines;
}

/**
 * Pure PDF renderer for a school fee invoice. Produces a spec-compliant PDF 1.4 buffer
 * with zero external binary dependencies.
 */
export function renderInvoicePdf(data: InvoicePdfData): { filename: string; pdf: Buffer } {
  const ref = invoiceReference(data.detail.invoice.id);
  const safeAdm = data.admissionNo.replace(/[^A-Za-z0-9_-]/g, "_").slice(0, 32) || "learner";
  const filename = `invoice-${safeAdm}-${ref.toLowerCase()}.pdf`;
  const pdf = renderSimplePdf(`${data.schoolName} - Fee Invoice`, invoicePdfLines(data));
  return { filename, pdf };
}

/**
 * Loads all tenant-scoped invoice, learner, term, school, and guardian context
 * required to render a downloadable or emailable PDF invoice.
 */
export async function buildInvoicePdfForTenant(
  tx: Tx,
  input: { tenantId: string; invoiceId: string },
): Promise<{ filename: string; pdf: Buffer; data: InvoicePdfData }> {
  const detail = await getInvoiceDetail(tx, input);

  const [schoolRes, termRes, learnerRes, guardianRes] = await Promise.all([
    tx.query<{ name: string; county: string | null; moe_registration: string | null; contact_email: string | null; contact_phone: string | null }>(
      `SELECT t.name, p.county, p.moe_registration, p.contact_email, p.contact_phone
         FROM tenants t
         LEFT JOIN school_profiles p ON p.tenant_id = t.id
        WHERE t.id = $1`,
      [input.tenantId],
    ),
    tx.query<{ label: string }>(`SELECT label FROM academic_terms WHERE tenant_id = $1 AND id = $2`, [input.tenantId, detail.invoice.term_id]),
    tx.query<{ full_name: string; admission_no: string; boarding: boolean }>(
      `SELECT full_name, admission_no, boarding FROM learners WHERE tenant_id = $1 AND id = $2`,
      [input.tenantId, detail.invoice.learner_id],
    ),
    tx.query<{ full_name: string }>(
      `SELECT g.full_name
         FROM guardian_links gl
         JOIN guardians g ON g.tenant_id = gl.tenant_id AND g.id = gl.guardian_id
        WHERE gl.tenant_id = $1 AND gl.learner_id = $2 AND gl.archived_at IS NULL AND g.active
        ORDER BY gl.is_primary_payer DESC, g.full_name`,
      [input.tenantId, detail.invoice.learner_id],
    ),
  ]);

  const school = schoolRes.rows[0];
  const learner = learnerRes.rows[0];
  if (!school || !learner) throw notFound("Invoice context not found");

  const data: InvoicePdfData = {
    schoolName: school.name,
    schoolCounty: school.county,
    schoolMoeReg: school.moe_registration,
    schoolEmail: school.contact_email,
    schoolPhone: school.contact_phone,
    termName: termRes.rows[0]?.label ?? "Current Term",
    learnerName: learner.full_name,
    admissionNo: learner.admission_no,
    boarding: learner.boarding,
    guardianNames: guardianRes.rows.map((r) => r.full_name),
    detail,
  };

  const { filename, pdf } = renderInvoicePdf(data);
  return { filename, pdf, data };
}
