import { formatMoney } from "@figbloom/shared";
import { Mono } from "../../components/ui/DataTable";
import { alreadyBilledLine, newComersLine, nothingMessage, nothingToBillLine, uniformLine, uniformProblemHint, willBillLine, type PreviewView } from "./BillingPreviewView";
import { transportProblemHint } from "./TransportPricesView";

/**
 * What the server says billing a term would do (Bill-a-term window, API build): the invoices that would be created and their total, the
 * new comers charged one-off fees, who is already billed, who has nothing to bill, totals per heading and per fee, and anything the server
 * could not price. It only draws `previewView`; every figure is the server's. A transport problem (a rider with no stop, a stop with no fare
 * band, a switched-off band, a band with no one-way price) already names its stops, bands and riders in the server's sentence, so the panel adds
 * only the next step, and not the count again.
 */
export function BillingPreviewPanel({ view, country }: { view: PreviewView; country: string }) {
  const money = (minor: number | null) => (minor === null ? "—" : formatMoney(minor, country));
  const notes = [newComersLine(view.newComers), uniformLine(view.uniform, (m) => money(m)), alreadyBilledLine(view.alreadyBilled), nothingToBillLine(view.nothingToBill)].filter((n): n is string => n !== null);

  return (
    <div className="grid gap-4">
      {view.problems.length > 0 && (
        <div role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-3 text-[13px] leading-relaxed text-warn-ink">
          <p className="font-semibold">{view.blockedReason}</p>
          <ul className="mt-1.5 grid gap-1">
            {view.problems.map((p) => {
              const hint = transportProblemHint(p.code) ?? uniformProblemHint(p.code);
              return (
                <li key={`${p.code}:${p.message}`}>
                  {p.message}
                  {hint === null && p.count > 1 && <span className="ml-1.5 font-mono text-[12px]">({p.count.toLocaleString()})</span>}
                  {hint !== null && <span className="mt-0.5 block text-[12px] opacity-90">{hint}</span>}
                </li>
              );
            })}
          </ul>
        </div>
      )}

      <ul className="grid gap-1.5 text-[13px] leading-relaxed">
        {view.wouldCreate > 0 ? (
          <li>
            <span className="font-semibold">{willBillLine(view.wouldCreate)}</span>,{" "}
            <span className="font-mono font-medium">{money(view.totalMinor)}</span> in total.
          </li>
        ) : (
          <li className="text-ink-muted">{view.state === "nothing" ? nothingMessage(view) : "No invoice can be created until the problems above are fixed."}</li>
        )}
        {notes.map((n) => <li key={n} className="text-ink-muted">{n}</li>)}
      </ul>

      {view.sections.length > 0 && (
        <div className="overflow-hidden rounded-lg border border-line">
          <table className="w-full border-collapse text-left text-[12.5px]">
            <thead>
              <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                <th scope="col" className="px-3.5 py-2">Heading and fee</th>
                <th scope="col" className="px-3 py-2 text-right">Learners</th>
                <th scope="col" className="px-3.5 py-2 text-right">Total</th>
              </tr>
            </thead>
            {view.sections.map((s) => (
              <tbody key={s.key} aria-label={s.title}>
                <tr className="border-b border-line-soft bg-page font-semibold">
                  <th scope="rowgroup" className="px-3.5 py-2 text-left">{s.title}</th>
                  <td className="px-3 py-2 text-right font-mono">{s.learners === null ? "—" : s.learners.toLocaleString()}</td>
                  <td className="px-3.5 py-2 text-right"><Mono>{money(s.totalMinor)}</Mono></td>
                </tr>
                {s.fees.map((f) => (
                  <tr key={f.feeId} className="border-b border-line-soft last:border-0">
                    <th scope="row" className="px-3.5 py-1.5 pl-6 text-left font-normal">{f.name}</th>
                    <td className="px-3 py-1.5 text-right font-mono">{f.learners.toLocaleString()}</td>
                    <td className="px-3.5 py-1.5 text-right"><Mono>{money(f.totalMinor)}</Mono></td>
                  </tr>
                ))}
              </tbody>
            ))}
          </table>
        </div>
      )}
    </div>
  );
}
