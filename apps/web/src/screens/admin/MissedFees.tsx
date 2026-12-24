import { useState } from "react";
import { apiAddMissedFees, apiFetchMissedFeesPreview, formatMoney, userMessage, type Term } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { Skeleton } from "../../components/ui/Skeleton";
import { useAsync } from "../../lib/useAsync";
import { transportProblemHint } from "./TransportPricesView";
import {
  addButtonLabel, blockedReason, doneMessage, feeChoices, learnerRows, missedState, moreLearnersNote, newComersNote, notBilledNote, paidNote,
  pickedIds, sameNameNote, toggled, willAddLine,
} from "./MissedFeesView";

/** The learner table shows this many rows; the totals above it count everyone. */
const SHOWN_LEARNERS = 300;

/**
 * The Add missed fees window. Bill learners skips everyone who already has the term's invoice, so a fee the school forgot, an activity a learner
 * joined, a bus they started taking or an optional fee chosen after billing never reaches them. This window asks the server's billing planner
 * (`GET .../missed-fees-preview`, which writes nothing) what those invoices are missing, lets the school tick which fees to add (none is ticked
 * at first), and adds them (`POST .../missed-fees-runs`) as new lines on the existing invoices. Nothing is worked out in the browser.
 */
export function MissedFeesModal({ term, tenantId, country, onClose, onDone }: {
  term: Term; tenantId: string; country: string;
  onClose: () => void; onDone: (message: string) => void;
}) {
  const [reload, setReload] = useState(0);
  const all = useAsync(() => apiFetchMissedFeesPreview(term.id, undefined, tenantId), [tenantId, term.id, reload], { cache: false });
  const [picked, setPicked] = useState<Set<string>>(new Set());
  const choices = all.data ? feeChoices(all.data) : [];
  const ids = pickedIds(choices, picked);
  const idsKey = ids.join(",");
  const sel = useAsync(
    () => (ids.length > 0 ? apiFetchMissedFeesPreview(term.id, ids, tenantId) : Promise.resolve(null)),
    [tenantId, term.id, idsKey, reload],
    { cache: false },
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const money = (minor: number) => formatMoney(minor, country);
  const selection = ids.length > 0 && !sel.loading ? sel.data : null;
  const state = all.data ? missedState(all.data, ids, selection) : null;
  const canAdd = state === "ready" && !saving;

  async function add() {
    if (!canAdd || !selection) return;
    setSaving(true);
    setSaveError("");
    try {
      const run = await apiAddMissedFees({ termId: term.id, feeIds: ids }, tenantId);
      onDone(doneMessage(run, term.name, money));
    } catch (err) {
      // Nothing was saved: the run is one transaction. Read again, since the preview may now say why it was refused.
      setSaveError(userMessage(err));
      setReload((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }

  const rows = selection ? learnerRows(selection) : [];
  const shown = rows.slice(0, SHOWN_LEARNERS);
  const notes = selection
    ? [paidNote(selection.paid_invoices), newComersNote(selection.new_comers_charged)].filter((n): n is string => n !== null)
    : [];
  const sameName = selection ? sameNameNote(selection.same_name_count) : null;
  const notBilled = all.data ? notBilledNote(all.data.not_billed) : null;
  const more = selection ? moreLearnersNote(selection.invoices, shown.length) : null;

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={`Add missed fees for ${term.name}`}
      blurb="Adds fees that invoices already created for this term are missing: a fee added after billing, an activity joined, a bus route started or an optional fee chosen since. Tick the fees to add."
      footNote="A fee taken off with Take a fee off is offered here again, for the learners it is for. A fee added here can be taken off again the same way. Today's prices are used."
      width={760}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!canAdd} onClick={() => void add()}>
            {addButtonLabel(selection?.lines ?? 0, selection?.invoices ?? 0, saving)}
          </Button>
        </>
      }
    >
      {all.error ? (
        <div className="grid gap-2">
          <p className="text-[13px] text-warn-ink">Could not check what the invoices are missing: {userMessage(all.error)}</p>
          <div><Button onClick={() => setReload((n) => n + 1)}>Try again</Button></div>
        </div>
      ) : all.loading || !all.data ? (
        <div className="grid gap-2"><Skeleton className="h-4 w-64" /><Skeleton className="h-4 w-48" /><Skeleton className="h-4 w-56" /></div>
      ) : choices.length === 0 ? (
        <div className="grid gap-2 text-[13px] leading-relaxed">
          <p>Every invoice for {term.name} already has every fee that applies to its learner.</p>
          {notBilled && <p className="text-ink-muted">{notBilled}</p>}
        </div>
      ) : (
        <div className="grid gap-4">
          <fieldset className="overflow-hidden rounded-lg border border-line" disabled={saving}>
            <legend className="sr-only">Fees to add</legend>
            <div className="flex items-center justify-between gap-3 border-b border-line bg-sunken px-4 py-2 text-[11.5px] font-semibold text-ink-muted">
              <span>Fees missing from invoices</span>
              <span>Learners · amount</span>
            </div>
            <ul className="max-h-[220px] divide-y divide-line-soft overflow-y-auto">
              {choices.map((c) => (
                <li key={c.feeId}>
                  <label className="flex cursor-pointer items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-page">
                    <input
                      type="checkbox"
                      checked={picked.has(c.feeId)}
                      onChange={(e) => { setSaveError(""); setPicked((p) => toggled(p, c.feeId, e.target.checked)); }}
                    />
                    <span className="min-w-0 flex-1">
                      <span className="font-medium">{c.name}</span>
                      {c.heading && <span className="ml-1.5 text-[12px] text-ink-muted">{c.heading}</span>}
                    </span>
                    <span className="shrink-0 font-mono text-[12.5px] text-ink-muted">
                      {c.learners.toLocaleString()} · {money(c.totalMinor)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>

          {all.data.problems.length > 0 && ids.length === 0 && (
            <p className="text-[12.5px] leading-relaxed text-warn-ink">
              Some of these fees cannot be priced yet. Tick a fee to see what is missing.
            </p>
          )}

          {ids.length === 0 ? (
            <p className="text-[13px] text-ink-muted">Tick the fees to add. Nothing is added until you press the button.</p>
          ) : sel.error ? (
            <div className="grid gap-2">
              <p className="text-[13px] text-warn-ink">Could not check those fees: {userMessage(sel.error)}</p>
              <div><Button onClick={() => setReload((n) => n + 1)}>Try again</Button></div>
            </div>
          ) : !selection ? (
            <div className="grid gap-2"><Skeleton className="h-4 w-72" /><Skeleton className="h-4 w-52" /></div>
          ) : (
            <div className="grid gap-3">
              {selection.problems.length > 0 && (
                <div role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3.5 py-3 text-[13px] leading-relaxed text-warn-ink">
                  <p className="font-semibold">{blockedReason(selection.problems.length)}</p>
                  <ul className="mt-1.5 grid gap-1">
                    {selection.problems.map((p) => {
                      const hint = transportProblemHint(p.code);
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
                {selection.lines > 0 ? (
                  <li>
                    <span className="font-semibold">{willAddLine(selection)}</span>,{" "}
                    <span className="font-mono font-medium">{money(selection.total_minor)}</span> in total.
                  </li>
                ) : (
                  <li className="text-ink-muted">Nothing to add for the ticked fees.</li>
                )}
                {notes.map((n) => <li key={n} className="text-ink-muted">{n}</li>)}
                {sameName && <li className="text-ink-muted">{sameName}</li>}
                {notBilled && <li className="text-ink-muted">{notBilled}</li>}
              </ul>

              {shown.length > 0 && (
                <div className="max-h-[300px] overflow-y-auto rounded-lg border border-line">
                  <table className="w-full border-collapse text-left text-[12.5px]">
                    <thead className="sticky top-0">
                      <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                        <th scope="col" className="px-3.5 py-2">Learner</th>
                        <th scope="col" className="px-3 py-2">Class</th>
                        <th scope="col" className="px-3 py-2">Fees added</th>
                        <th scope="col" className="px-3.5 py-2 text-right">Amount</th>
                      </tr>
                    </thead>
                    <tbody>
                      {shown.map((r) => (
                        <tr key={r.key} className="border-b border-line-soft last:border-0">
                          <th scope="row" className="px-3.5 py-1.5 text-left font-medium">
                            {r.name}
                            {r.paidMinor > 0 && <span className="block text-[11.5px] font-normal text-ink-muted">{money(r.paidMinor)} already paid</span>}
                          </th>
                          <td className="px-3 py-1.5 text-ink-muted">{r.className}</td>
                          <td className="px-3 py-1.5">{r.fees}</td>
                          <td className="px-3.5 py-1.5 text-right font-mono">{money(r.totalMinor)}</td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                  {more && <p className="border-t border-line-soft px-3.5 py-2 text-[12px] text-ink-muted">{more}</p>}
                </div>
              )}
            </div>
          )}

          {saveError && <p role="alert" className="text-[13px] text-warn-ink">{saveError}</p>}
        </div>
      )}
    </Modal>
  );
}
