import type { ApiFee } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { ACTIVITY_TAG, ACTIVITY_TOTAL_NOTE, PAID_NOTE, PRICED_BY_BAND, TRANSPORT_TOTAL_NOTE, type Sheet } from "./FeeStructureView";

/**
 * The fee sheet as a grid (Fee structure, API build): one row per fee under its heading, one column per term of the academic year. It only
 * draws: the sheet is built by `buildSheet`, and what Edit, Archive and Add do is the screen's. Amounts are what invoices are written
 * with; a payment settles an invoice, not a line, so the note under the grid says there is no paid figure.
 */
export function FeeSheet({ sheet, money, onEdit, onArchive, onAdd }: {
  sheet: Sheet;
  money: (cents: number) => string;
  onEdit: (fee: ApiFee) => void;
  onArchive: (fee: ApiFee) => void;
  /** Add a fee under this heading (null: with no heading). */
  onAdd: (categoryId: string | null) => void;
}) {
  const columns = sheet.terms.length + 2;
  return (
    <section className="overflow-x-auto rounded-lg border border-line bg-white" aria-label="Fee sheet">
      <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
        <thead>
          <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
            <th scope="col" className="px-4 py-2.5">Fee</th>
            {sheet.terms.map((t) => <th key={t.id} scope="col" className="px-3 py-2.5 text-right">{t.label}</th>)}
            <th scope="col" className="px-4 py-2.5 text-right"><span className="sr-only">Actions</span></th>
          </tr>
        </thead>
        {sheet.sections.map((section) => (
          <tbody key={section.key} aria-label={section.title}>
            <tr className="border-b border-line-soft bg-page">
              <th scope="colgroup" colSpan={columns - 1} className="px-4 py-2 text-left text-[12.5px] font-semibold">
                {section.title}
                {section.inactive && <span className="ml-2 font-normal text-ink-faint">(not in use)</span>}
              </th>
              <td className="px-4 py-1.5 text-right">
                {!section.inactive && (
                  <button
                    type="button"
                    onClick={() => onAdd(section.key === "other" ? null : section.key)}
                    aria-label={`Add a fee under ${section.title}`}
                    className="text-[12px] font-semibold text-forest hover:underline"
                  >
                    Add fee
                  </button>
                )}
              </td>
            </tr>
            {section.rows.length === 0 && (
              <tr className="border-b border-line-soft">
                <td colSpan={columns} className="px-4 py-2.5 text-[12.5px] text-ink-faint">No fees under this heading yet.</td>
              </tr>
            )}
            {section.rows.map((row) => (
              <tr key={row.fee.id} className="border-b border-line-soft align-top last:border-0">
                <th scope="row" className="px-4 py-2.5 font-normal">
                  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                    <span className="font-medium">{row.fee.name}</span>
                    {row.tags.map((tag) => <Badge key={tag} tone={tag === "Optional" || tag === "Transport" || tag === ACTIVITY_TAG ? "info" : "muted"}>{tag}</Badge>)}
                  </div>
                  <div className="mt-0.5 text-[11.5px] text-ink-faint">{row.audience}</div>
                  {row.hint && <div className="text-[11.5px] text-ink-faint">{row.hint}</div>}
                </th>
                {row.cells.map((cents, i) => (
                  <td key={sheet.terms[i]!.id} className="px-3 py-2.5 text-right font-mono text-[12.5px]">
                    {cents === null
                      ? <span className="text-ink-faint" aria-label="Not billed">—</span>
                      : row.pricedByBand ? <span className="font-sans text-[11.5px] text-ink-muted">{PRICED_BY_BAND}</span> : money(cents)}
                  </td>
                ))}
                <td className="whitespace-nowrap px-4 py-2.5 text-right">
                  <button type="button" onClick={() => onEdit(row.fee)} aria-label={`Edit ${row.fee.name}`} className="text-[12px] font-semibold text-forest hover:underline">Edit</button>
                  <button type="button" onClick={() => onArchive(row.fee)} aria-label={`Archive ${row.fee.name}`} className="ml-3 text-[12px] font-semibold text-warn-ink hover:underline">Archive</button>
                </td>
              </tr>
            ))}
          </tbody>
        ))}
        {sheet.feeCount > 0 && (
          <tfoot>
            <tr className="border-t border-line bg-sunken">
              <th scope="row" className="px-4 py-2.5 text-left text-[12.5px] font-semibold">
                Compulsory every-term fees for every learner
                <div className="font-normal text-[11.5px] text-ink-faint">Left out: once-a-year, new comers only, optional, and fees for boarders, day scholars or one year group.{sheet.transportFees > 0 ? ` ${TRANSPORT_TOTAL_NOTE}` : ""}{sheet.activityFees > 0 ? ` ${ACTIVITY_TOTAL_NOTE}` : ""}</div>
              </th>
              {sheet.everyLearner.map((cents, i) => (
                <td key={sheet.terms[i]!.id} className="px-3 py-2.5 text-right align-top font-mono text-[12.5px] font-semibold">
                  {cents === null ? <span className="font-normal text-ink-faint">—</span> : money(cents)}
                </td>
              ))}
              <td />
            </tr>
          </tfoot>
        )}
      </table>
      {sheet.feeCount > 0 && <p className="border-t border-line-soft px-4 py-2.5 text-[11.5px] leading-relaxed text-ink-faint">{PAID_NOTE}</p>}
    </section>
  );
}
