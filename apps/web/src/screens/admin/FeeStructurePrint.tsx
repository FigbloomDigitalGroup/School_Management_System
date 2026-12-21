import { useMemo, useState } from "react";
import { createPortal } from "react-dom";
import type { ApiFee, ApiFeeCategory, YearGroup } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { SelectField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { ALL_YEAR_GROUPS, buildPrintDoc, printChoices, printTitle, validChoice, type PrintDoc } from "./FeeStructurePrintView";
import type { SheetTerm } from "./FeeStructureView";

/**
 * The page that is printed: the school, "Fee structure" and who it is for, then a section per heading with a row per fee and an amount per
 * term, then what a learner pays every term. Black on white and plain, so it reads the same on any printer and as a PDF. It only draws:
 * `buildPrintDoc` decides what is on it.
 */
export function FeePrintSheet({ doc, schoolName, yearName, printedOn }: { doc: PrintDoc; schoolName: string; yearName: string; printedOn: string }) {
  const columns = doc.terms.length + 1;
  return (
    <article className="fee-print bg-white p-5 text-[13px] leading-snug text-black" aria-label={`Fee structure, ${doc.forLabel}`}>
      <header className="mb-4 border-b-2 border-black pb-3">
        <p className="text-[12px] font-semibold uppercase tracking-wide">{schoolName}</p>
        <h3 className="mt-1 text-[22px] font-semibold">Fee structure: {doc.forLabel}</h3>
        <p className="mt-1 text-[12px]">{yearName} · printed {printedOn}</p>
      </header>

      {doc.empty ? (
        <p>No fees are set for {doc.forLabel} in {yearName}.</p>
      ) : (
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-black text-[12px] font-semibold">
              <th scope="col" className="py-1.5 pr-3">Fee</th>
              {doc.terms.map((t) => <th key={t} scope="col" className="px-2 py-1.5 text-right">{t}</th>)}
            </tr>
          </thead>
          {doc.sections.map((s) => (
            <tbody key={s.key} aria-label={s.title}>
              <tr>
                <th scope="colgroup" colSpan={columns} className="bg-[#EEF1EF] px-2 py-1.5 text-left text-[12.5px] font-semibold">{s.title}</th>
              </tr>
              {s.rows.map((r) => (
                <tr key={r.key} className="border-b border-[#BBB] align-top">
                  <th scope="row" className="py-1.5 pr-3 font-normal">
                    <span className="font-medium">{r.name}</span>
                    {r.notes.length > 0 && <span className="block text-[11px] text-[#444]">{r.notes.join(" · ")}</span>}
                  </th>
                  {r.cells.map((c, i) => <td key={i} className="px-2 py-1.5 text-right font-mono text-[12.5px]">{c}</td>)}
                </tr>
              ))}
            </tbody>
          ))}
          {doc.totals.length > 0 && (
            <tfoot>
              {doc.totals.map((t) => (
                <tr key={t.label} className="border-t-2 border-black font-semibold">
                  <th scope="row" className="py-2 pr-3 text-left">{t.label}</th>
                  {t.cells.map((c, i) => <td key={i} className="px-2 py-2 text-right font-mono text-[12.5px]">{c}</td>)}
                </tr>
              ))}
            </tfoot>
          )}
        </table>
      )}

      {doc.notes.map((n) => <p key={n} className="mt-3 text-[11px] leading-relaxed text-[#444]">{n}</p>)}
    </article>
  );
}

/**
 * Prints the page and nothing else. The page is in the document twice: in the window as a preview, and once more under <body> (the portal below),
 * which is hidden on screen. While `body.printing-fees` is set, index.css hides everything under <body> but that copy, so the page prints from its
 * first line, on as many sheets as it needs, whatever the window around the preview does. The title becomes the PDF's proposed file name.
 */
export function printFeePage(title: string) {
  const previousTitle = document.title;
  document.title = title;
  document.body.classList.add("printing-fees");
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    document.body.classList.remove("printing-fees");
    document.title = previousTitle;
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
  // browsers whose print() returns only after the dialog closes, and those that never fire afterprint
  setTimeout(done, 1000);
}

/**
 * Print the fee structure (Fee structure, API build): pick a year group to print just what its learners pay, or every year group together. What
 * will print is shown as it is. Nothing is saved or sent; the browser's own print window does the rest (printer or "Save as PDF").
 */
export function PrintFeeStructureModal({ schoolName, yearName, terms, fees, categories, groups, money, onClose }: {
  schoolName: string;
  yearName: string;
  terms: readonly SheetTerm[];
  fees: readonly ApiFee[];
  categories: readonly ApiFeeCategory[];
  groups: readonly YearGroup[];
  money: (minor: number) => string;
  onClose: () => void;
}) {
  const [picked, setPicked] = useState(ALL_YEAR_GROUPS);
  const choice = validChoice(picked, groups);
  const doc = useMemo(() => buildPrintDoc({ fees, categories, terms, groups, choice, money }), [fees, categories, terms, groups, choice, money]);
  const printedOn = useMemo(() => new Date().toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric" }), []);

  return (
    <>
      <Modal
        open
        onClose={onClose}
        eyebrow="Fee structure"
        title="Print fee structure"
        blurb="Pick a year group to print what its learners pay, or print every year group's fees together. The print window lets you choose a printer or save a PDF."
        width={760}
        actions={
          <>
            <Button onClick={onClose}>Close</Button>
            <Button variant="accent" onClick={() => printFeePage(printTitle(schoolName, doc.forLabel))} disabled={doc.empty}>Print</Button>
          </>
        }
      >
        <div className="grid gap-4">
          <div className="max-w-xs">
            <SelectField id="print-year-group" label="Year group" value={choice} options={printChoices(groups)} onChange={(e) => setPicked(e.target.value)} />
          </div>
          <div className="overflow-x-auto rounded-lg border border-line" aria-label="Preview of the printed page">
            <FeePrintSheet doc={doc} schoolName={schoolName} yearName={yearName} printedOn={printedOn} />
          </div>
        </div>
      </Modal>
      {createPortal(
        <div className="fee-print-root" aria-hidden="true">
          <FeePrintSheet doc={doc} schoolName={schoolName} yearName={yearName} printedOn={printedOn} />
        </div>,
        document.body,
      )}
    </>
  );
}
