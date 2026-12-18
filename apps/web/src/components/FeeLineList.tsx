import { formatMoney } from "@figbloom/shared";
import { feeLinesView, type GroupableLine } from "../lib/feeLineGroups";
import { Mono } from "./ui/DataTable";

/** A line as the family Fees screens have it: the invoice line's name and amount, and (API build) the heading it was billed under. */
export interface FeeLineItem extends GroupableLine {
  id: string;
  name: string;
}

function LineRow({ line, country }: { line: FeeLineItem; country: string }) {
  return (
    <div className="flex items-center justify-between gap-3 border-b border-line-soft px-4 py-2.5 last:border-0">
      <span className="text-[13px]">{line.name}</span>
      <Mono>{formatMoney(line.amount_cents, country)}</Mono>
    </div>
  );
}

/**
 * What a term's invoice is made of, on a parent's or a learner's Fees screen. Lines billed under the school's headings are shown under
 * each heading, in the school's order, with a subtotal, and lines with no heading last under "Other" (the API build; the PDF invoice is
 * grouped the same way on the server). When no line has a heading (a legacy invoice, a school that does not use headings) it is the plain
 * list it always was. The caller says what to show when there are no lines.
 */
export function FeeLineList({ lines, country }: { lines: readonly FeeLineItem[]; country: string }) {
  const view = feeLinesView(lines);
  if (!view.grouped) {
    return <>{lines.map((l) => <LineRow key={l.id} line={l} country={country} />)}</>;
  }
  return (
    <>
      {view.groups.map((g) => (
        <section key={g.key} aria-label={g.title} className="border-b border-line last:border-0">
          <h3 className="bg-page px-4 pb-1 pt-2.5 text-[11.5px] font-semibold uppercase tracking-[0.08em] text-ink-faint">{g.title}</h3>
          {g.lines.map((l) => <LineRow key={l.id} line={l} country={country} />)}
          <div className="flex items-center justify-between gap-3 bg-page px-4 py-2 text-[12px] text-ink-muted">
            <span>Subtotal, {g.title}</span>
            <Mono>{formatMoney(g.subtotalCents, country)}</Mono>
          </div>
        </section>
      ))}
    </>
  );
}
