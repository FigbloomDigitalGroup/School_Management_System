import { useMemo } from "react";
import { createPortal } from "react-dom";
import { apiFetchInvoiceDetail, formatMoney, type ApiInvoiceDetail } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { Skeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { buildInvoicePrintDoc, invoicePrintTitle, type InvoicePrintDoc } from "./InvoicePrintView";

/**
 * The formatted A4 invoice page (black on white, readable on any printer or saved PDF). Purely presentational:
 * `buildInvoicePrintDoc` decides what is shown.
 */
export function InvoicePrintSheet({ doc }: { doc: InvoicePrintDoc }) {
  return (
    <article className="invoice-print bg-white p-6 text-[13px] leading-snug text-black" aria-label={`Fee invoice for ${doc.learnerName}`}>
      <header className="mb-4 flex flex-wrap items-start justify-between gap-4 border-b-2 border-black pb-3">
        <div>
          <p className="text-[12px] font-semibold uppercase tracking-wide">{doc.schoolName}</p>
          {doc.schoolMeta.length > 0 && <p className="mt-0.5 text-[11.5px] text-[#444]">{doc.schoolMeta.join(" · ")}</p>}
          <h3 className="mt-2 text-[22px] font-semibold">Fee Invoice</h3>
          <p className="mt-0.5 text-[12px] text-[#444]">{doc.termName} · Printed {doc.printedOn}</p>
        </div>
        <div className="text-right text-[12px]">
          <p className="font-mono text-[13px] font-semibold">#{doc.reference}</p>
          <p className="mt-1 font-semibold uppercase tracking-wide">{doc.statusLabel}</p>
          <p className="mt-1 text-[#444]">Due: {doc.dueDate}</p>
          {doc.issuedDate && <p className="text-[#444]">Issued: {doc.issuedDate}</p>}
        </div>
      </header>

      <section className="mb-4 rounded border border-[#BBB] px-3.5 py-2.5">
        <p className="text-[11px] font-semibold uppercase tracking-wide text-[#444]">Billed to</p>
        <p className="mt-0.5 text-[15px] font-semibold">{doc.learnerName}</p>
        {doc.learnerMeta.length > 0 && <p className="mt-0.5 text-[12px] text-[#333]">{doc.learnerMeta.join(" · ")}</p>}
      </section>

      {doc.voidedNote && (
        <p className="mb-4 border border-black bg-[#F4F4F4] px-3 py-2 text-[12px] font-medium">{doc.voidedNote}</p>
      )}

      {doc.groups.length === 0 ? (
        <p className="mb-4 text-[12.5px] text-[#444]">No fee lines on this invoice.</p>
      ) : (
        <table className="mb-4 w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-black text-[12px] font-semibold">
              <th scope="col" className="py-1.5 pr-3">Description</th>
              <th scope="col" className="px-2 py-1.5 text-right">Amount</th>
            </tr>
          </thead>
          {doc.groups.map((g) => (
            <tbody key={g.heading} aria-label={g.heading}>
              <tr>
                <th scope="colgroup" colSpan={2} className="bg-[#EEF1EF] px-2 py-1.5 text-left text-[12px] font-semibold">
                  <span className="flex items-center justify-between gap-3">
                    <span>{g.heading}</span>
                    <span className="font-mono font-medium">{g.subtotal}</span>
                  </span>
                </th>
              </tr>
              {g.lines.map((l) => (
                <tr key={l.id} className="border-b border-[#DDD] align-top">
                  <td className="py-1.5 pl-4 pr-3">
                    <span className={l.takenOff ? "line-through" : undefined}>{l.name}</span>
                    {l.takenOff && <span className="ml-2 text-[11px] font-semibold uppercase tracking-wide">Taken off</span>}
                  </td>
                  <td className={`whitespace-nowrap px-2 py-1.5 text-right font-mono text-[12.5px]${l.takenOff ? " line-through" : ""}`}>{l.amount}</td>
                </tr>
              ))}
            </tbody>
          ))}
        </table>
      )}

      {doc.charges.length > 0 && (
        <section className="mb-4">
          <h4 className="mb-1 border-b border-black pb-1 text-[12px] font-semibold uppercase tracking-wide">Additional charges</h4>
          <table className="w-full border-collapse text-left">
            <tbody>
              {doc.charges.map((c) => (
                <tr key={c.id} className="border-b border-[#DDD]">
                  <td className="py-1.5 pr-3">
                    {c.reason}
                    {c.date && <span className="ml-2 text-[11px] text-[#555]">{c.date}</span>}
                  </td>
                  <td className="whitespace-nowrap px-2 py-1.5 text-right font-mono text-[12.5px]">{c.amount}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </section>
      )}

      {doc.adjustments.length > 0 && (
        <section className="mb-4">
          <h4 className="mb-1 border-b border-black pb-1 text-[12px] font-semibold uppercase tracking-wide">Discounts &amp; adjustments</h4>
          <ul className="grid gap-1 text-[12px] text-[#333]">
            {doc.adjustments.map((a) => (
              <li key={a.id}>{a.date ? `${a.date}: ` : ""}{a.text}</li>
            ))}
          </ul>
        </section>
      )}

      <div className="ml-auto max-w-xs border-t-2 border-black pt-2">
        <dl className="grid gap-1 text-[13px]">
          {doc.totals.map((t) => (
            <div key={t.label} className={`flex items-baseline justify-between gap-6 ${t.strong ? "border-t border-[#BBB] pt-1 font-semibold" : ""}`}>
              <dt>{t.label}</dt>
              <dd className="whitespace-nowrap font-mono">{t.amount}</dd>
            </div>
          ))}
        </dl>
      </div>

      <footer className="mt-6 border-t border-[#BBB] pt-3 text-[11.5px] leading-relaxed text-[#333]">
        {doc.paymentLines.length > 1 && <p className="mb-0.5 font-semibold uppercase tracking-wide text-[11px]">How to pay</p>}
        {doc.paymentLines.map((line) => (
          <p key={line}>{line}</p>
        ))}
        <p className="mt-1 text-[#555]">Quote the invoice reference if you contact the school about this invoice.</p>
      </footer>
    </article>
  );
}

/**
 * Prints only the `.invoice-print-root` copy under `<body>`, using the exact same browser print pattern as
 * `printFeePage` in `FeeStructurePrint.tsx`. `document.title` becomes the proposed PDF filename.
 */
export function printInvoicePage(title: string) {
  const previousTitle = document.title;
  document.title = title;
  document.body.classList.add("printing-invoice");
  let finished = false;
  const done = () => {
    if (finished) return;
    finished = true;
    document.body.classList.remove("printing-invoice");
    document.title = previousTitle;
    window.removeEventListener("afterprint", done);
  };
  window.addEventListener("afterprint", done);
  window.print();
  setTimeout(done, 1000);
}

/**
 * Preview and print one learner's invoice (printer or Save as PDF). Accepts an already-loaded `detail`
 * (when opened from `InvoiceModal`) or fetches it by `invoice.id` (when opened straight from a table row).
 */
export function PrintInvoiceModal({ invoice, termName, detail: presetDetail, onClose }: {
  invoice: { id: string; studentName: string; cls: string; admissionNo?: string | null };
  termName: string;
  detail?: ApiInvoiceDetail | null;
  onClose: () => void;
}) {
  const { tenant } = useTenantSession();
  const detailQ = useQuery(
    presetDetail ? null : `${tenant.id}:fees:invoice:${invoice.id}`,
    () => apiFetchInvoiceDetail(tenant.id, invoice.id),
    { staleTime: 0 },
  );
  const detail = presetDetail ?? detailQ.data ?? null;
  const printedOn = useMemo(() => new Date().toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric" }), []);
  const doc = useMemo(() => {
    const money = (minor: number) => formatMoney(minor, tenant.country);
    if (!detail) return null;
    return buildInvoicePrintDoc({
      detail,
      learner: { name: invoice.studentName, cls: invoice.cls, admissionNo: invoice.admissionNo },
      termName,
      school: {
        name: tenant.name,
        county: tenant.county,
        moeRegistration: tenant.moe_registration,
        paybill: tenant.payment_paybill,
        paybillAccount: tenant.payment_paybill_account ?? null,
        till: tenant.payment_till,
        bankDetails: tenant.payment_bank_details,
        notes: tenant.payment_notes,
      },
      money,
      printedOn,
    });
  }, [detail, invoice.studentName, invoice.cls, invoice.admissionNo, termName, tenant.name, tenant.county, tenant.moe_registration, tenant.payment_paybill, tenant.payment_paybill_account, tenant.payment_till, tenant.payment_bank_details, tenant.payment_notes, tenant.country, printedOn]);

  return (
    <>
      <Modal
        open
        onClose={onClose}
        eyebrow="Invoice"
        title={`Print ${invoice.studentName}'s invoice`}
        blurb="Use the print window to send this invoice to a printer or choose Save as PDF."
        width={760}
        actions={
          <>
            <Button onClick={onClose}>Close</Button>
            <Button
              variant="accent"
              disabled={!doc}
              onClick={() => doc && printInvoicePage(invoicePrintTitle(tenant.name, invoice.studentName, termName))}
            >
              Print invoice
            </Button>
          </>
        }
      >
        {detailQ.error && !detail && (
          <p role="alert" className="text-[12.5px] text-warn-ink">
            Could not load the invoice: {detailQ.error.message.replace(/\.?$/, ".")}{" "}
            <Button onClick={() => detailQ.retry()}>Try again</Button>
          </p>
        )}
        {!detailQ.error && !doc && <Skeleton className="h-56 w-full" />}
        {doc && (
          <div className="overflow-x-auto rounded-lg border border-line" aria-label="Preview of the printed invoice">
            <InvoicePrintSheet doc={doc} />
          </div>
        )}
      </Modal>
      {doc && createPortal(
        <div className="invoice-print-root" aria-hidden="true">
          <InvoicePrintSheet doc={doc} />
        </div>,
        document.body,
      )}
    </>
  );
}
