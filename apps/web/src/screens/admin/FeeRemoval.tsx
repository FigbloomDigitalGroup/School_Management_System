import { useState } from "react";
import { apiFetchFeeRemovalPreview, apiRemoveFees, formatMoney, invoiceReasonProblem, userMessage, type Term } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { Skeleton } from "../../components/ui/Skeleton";
import { useAsync } from "../../lib/useAsync";
import {
  allTicks, choiceDetail, confirmWords, defaultTicks, doneMessage, feeChoices, lineRows, removalNotes, takeOffButtonLabel, tickedIds, tickedSummary, toggled,
} from "./FeeRemovalView";

/**
 * The Take a fee off window. A fee that should never have been on the term's invoices (most often an optional fee billed to every learner before
 * it was marked optional) is taken off in one run instead of one Change total per learner. This window asks the server for the fees on the
 * invoices (`GET .../fee-removal-preview`, which writes nothing), lets the school choose one, lists that fee's lines with who can come off,
 * and takes the ticked lines off (`POST .../fee-removals`) with a reason. Only a school administrator may, as with Change total. Nothing is
 * worked out in the browser beyond the ticks.
 */
export function FeeRemovalModal({ term, tenantId, country, onClose, onDone }: {
  term: Term; tenantId: string; country: string;
  onClose: () => void; onDone: (message: string) => void;
}) {
  const [reload, setReload] = useState(0);
  const all = useAsync(() => apiFetchFeeRemovalPreview(term.id, undefined, tenantId), [tenantId, term.id, reload], { cache: false });
  const [choiceKey, setChoiceKey] = useState<string | null>(null);
  const choices = all.data ? feeChoices(all.data) : [];
  const choice = choices.find((c) => c.key === choiceKey) ?? null;
  const idsKey = choice ? choice.feeIds.join(",") : "";
  const sel = useAsync(
    () => (choice ? apiFetchFeeRemovalPreview(term.id, choice.feeIds, tenantId) : Promise.resolve(null)),
    [tenantId, term.id, idsKey, reload],
    { cache: false },
  );
  // null = what is ticked at first (everyone who did not choose the fee); the person's own ticks replace it
  const [ticks, setTicks] = useState<Set<string> | null>(null);
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState("");

  const money = (minor: number) => formatMoney(minor, country);
  const selection = choice && !sel.loading ? sel.data : null;
  const lines = selection?.lines ?? [];
  const ticked = ticks ?? defaultTicks(lines);
  const ids = tickedIds(lines, ticked);
  const summary = tickedSummary(lines, ticked);
  const canTakeOff = !!choice && !!selection && ids.length > 0 && !saving;

  function pick(key: string) {
    setChoiceKey(key);
    setTicks(null);
    setSaveError("");
  }

  function setTicked(next: Set<string>) {
    setSaveError("");
    setTicks(next);
  }

  async function takeOff() {
    if (!canTakeOff || !choice) return;
    const bad = invoiceReasonProblem(reason, "the fee is being taken off");
    if (bad) { setSaveError(bad); return; }
    const ask = confirmWords(choice.name, summary.invoices, summary.totalMinor, money);
    const sure = await confirmDialog({ title: ask.title, body: ask.body, confirmLabel: "Take off", danger: true });
    if (!sure) return;
    setSaving(true);
    setSaveError("");
    try {
      const run = await apiRemoveFees({ termId: term.id, lineIds: ids, reason }, tenantId);
      onDone(doneMessage(run, choice.name, money));
    } catch (err) {
      // Nothing was saved: the run is one transaction. Read again, since the lines may have changed meanwhile.
      setSaveError(userMessage(err));
      setReload((n) => n + 1);
    } finally {
      setSaving(false);
    }
  }

  const rows = selection ? lineRows(lines, money) : [];
  const notes = choice && selection ? removalNotes(choice, selection) : [];

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={`Take a fee off ${term.name}'s invoices`}
      blurb="Use this when a fee was billed to learners by mistake, for example an optional fee billed to everyone. Choose the fee, tick the learners it comes off, and say why."
      footNote="Families who have paid more than their invoice would come to keep the fee: settle those with a refund or credit."
      width={820}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!canTakeOff} onClick={() => void takeOff()}>
            {takeOffButtonLabel(summary.lines, summary.totalMinor, saving, money)}
          </Button>
        </>
      }
    >
      {all.error ? (
        <div className="grid gap-2">
          <p className="text-[13px] text-warn-ink">Could not read the fees on the invoices: {userMessage(all.error)}</p>
          <div><Button onClick={() => setReload((n) => n + 1)}>Try again</Button></div>
        </div>
      ) : all.loading || !all.data ? (
        <div className="grid gap-2"><Skeleton className="h-4 w-64" /><Skeleton className="h-4 w-48" /><Skeleton className="h-4 w-56" /></div>
      ) : choices.length === 0 ? (
        <p className="text-[13px] leading-relaxed">There are no fees on the invoices for {term.name} yet.</p>
      ) : (
        <div className="grid gap-4">
          <fieldset className="overflow-hidden rounded-lg border border-line" disabled={saving}>
            <legend className="sr-only">Fee to take off</legend>
            <div className="flex items-center justify-between gap-3 border-b border-line bg-sunken px-4 py-2 text-[11.5px] font-semibold text-ink-muted">
              <span>Fees on the invoices</span>
              <span>Learners · amount</span>
            </div>
            <ul className="max-h-[220px] divide-y divide-line-soft overflow-y-auto">
              {choices.map((c) => (
                <li key={c.key}>
                  <label className="flex cursor-pointer items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-page">
                    <input type="radio" name="fee-removal-fee" checked={c.key === choiceKey} onChange={() => pick(c.key)} />
                    <span className="min-w-0 flex-1">
                      <span className={c.nothingLeft ? "font-medium text-ink-muted" : "font-medium"}>{c.name}</span>
                      {c.heading && <span className="ml-1.5 text-[12px] text-ink-muted">{c.heading}</span>}
                      <span className="block text-[11.5px] text-ink-faint">{choiceDetail(c)}</span>
                    </span>
                    <span className="shrink-0 font-mono text-[12.5px] text-ink-muted">
                      {c.learners.toLocaleString()} · {money(c.totalMinor)}
                    </span>
                  </label>
                </li>
              ))}
            </ul>
          </fieldset>

          {!choice ? (
            <p className="text-[13px] text-ink-muted">Choose the fee to take off. Nothing changes until you press the button.</p>
          ) : sel.error ? (
            <div className="grid gap-2">
              <p className="text-[13px] text-warn-ink">Could not read the invoices for {choice.name}: {userMessage(sel.error)}</p>
              <div><Button onClick={() => setReload((n) => n + 1)}>Try again</Button></div>
            </div>
          ) : !selection ? (
            <div className="grid gap-2"><Skeleton className="h-4 w-72" /><Skeleton className="h-4 w-52" /></div>
          ) : (
            <div className="grid gap-3">
              <ul className="grid gap-1.5 text-[13px] leading-relaxed">
                {notes.map((n) => <li key={n} className="text-ink-muted">{n}</li>)}
              </ul>

              {rows.length === 0 ? (
                <p className="text-[13px] text-ink-muted">{choice.name} is not on any invoice for {term.name}.</p>
              ) : (
                <>
                  <div className="flex flex-wrap items-center gap-2">
                    <Button disabled={saving} onClick={() => setTicked(defaultTicks(lines))}>Tick everyone who did not choose it</Button>
                    <Button disabled={saving} onClick={() => setTicked(allTicks(lines))}>Tick all</Button>
                    <Button disabled={saving} onClick={() => setTicked(new Set())}>Untick all</Button>
                    <span className="ml-auto text-[12px] text-ink-muted">
                      {summary.lines.toLocaleString()} of {selection.totals.can_remove.toLocaleString()} ticked
                    </span>
                  </div>

                  <div className="max-h-[300px] overflow-y-auto rounded-lg border border-line">
                    <table className="w-full border-collapse text-left text-[12.5px]">
                      <thead className="sticky top-0">
                        <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                          <th scope="col" className="w-9 px-3.5 py-2"><span className="sr-only">Take off</span></th>
                          <th scope="col" className="px-3 py-2">Learner</th>
                          <th scope="col" className="px-3 py-2">Class</th>
                          <th scope="col" className="px-3 py-2 text-right">Amount</th>
                          <th scope="col" className="px-3.5 py-2">&nbsp;</th>
                        </tr>
                      </thead>
                      <tbody>
                        {rows.map((r) => (
                          <tr key={r.key} className={`border-b border-line-soft last:border-0 ${r.tickable ? "" : "text-ink-muted"}`}>
                            <td className="px-3.5 py-1.5">
                              <input
                                type="checkbox"
                                aria-label={`Take ${choice.name} off ${r.name}'s invoice`}
                                checked={r.tickable && ticked.has(r.key)}
                                disabled={!r.tickable || saving}
                                onChange={(e) => setTicked(toggled(ticked, lines, r.key, e.target.checked))}
                              />
                            </td>
                            <th scope="row" className="px-3 py-1.5 text-left font-medium">
                              {r.name}
                              <span className="block text-[11.5px] font-normal text-ink-muted">{r.admissionNo}</span>
                            </th>
                            <td className="px-3 py-1.5 text-ink-muted">{r.className}</td>
                            <td className="px-3 py-1.5 text-right font-mono">{money(r.amountMinor)}</td>
                            <td className="px-3.5 py-1.5 text-[12px] text-ink-muted">{r.state}</td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>

                  <TextField
                    id="fee-removal-reason"
                    label="Why is it being taken off?"
                    maxLength={300}
                    placeholder="e.g. Swimming is optional: billed by mistake"
                    value={reason}
                    disabled={saving}
                    onChange={(e) => { setSaveError(""); setReason(e.target.value); }}
                  />
                </>
              )}
            </div>
          )}

          {saveError && <p role="alert" className="text-[13px] text-warn-ink">{saveError}</p>}
        </div>
      )}
    </Modal>
  );
}
