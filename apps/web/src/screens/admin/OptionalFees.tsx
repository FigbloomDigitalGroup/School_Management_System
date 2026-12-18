import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  apiAddFeeChoices, apiListFeeChoices, apiListFees, apiRemoveFeeChoices, fetchClassOptions, fetchClassRoster, listAcademicYears, userMessage,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { pickYear, sortYears } from "./FeePeriodPick";
import {
  NEXT_RUN_NOTE, changeSummary, classCount, classRows, hasChanges, noAmountWarning, optedInHeading, optedInList, optionalFeesOf, pickOptionalFee,
  planChoiceChanges, savedMessage, withAllTicked, withTick,
} from "./OptionalFeesView";

const optionalKey = (tenantId: string, ...parts: string[]) => [tenantId, "fee-structure", "optional", ...parts].join(":");

/**
 * Optional fees (admin/optional-fees, API build; opened from Fee structure and from Fees): choose an optional fee and a class, tick the learners
 * who take it. A tick is saved with "Save changes" (adds and removes together); the list beside it shows everyone who has opted in, from every
 * class. A choice stays until it is removed, and it only matters to the NEXT billing run: learners already invoiced this term are not changed,
 * which the screen says. Reading needs the Finance read right and ticking needs the write right; the API decides and its refusal is shown as said.
 */
export function OptionalFees() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();

  const yearsQ = useQuery(optionalKey(tenant.id, "years"), () => listAcademicYears(tenant.id), { staleTime: 60_000 });
  const year = pickYear(sortYears(yearsQ.data ?? []), null);
  const feesQ = useQuery(year ? optionalKey(tenant.id, "fees", year.id) : null, () => apiListFees(year!.id, tenant.id), { staleTime: 0 });
  const classesQ = useQuery(optionalKey(tenant.id, "classes"), () => fetchClassOptions(tenant.id), { staleTime: 60_000 });

  const optionalFees = useMemo(() => optionalFeesOf(feesQ.data ?? []), [feesQ.data]);
  const [pickedFeeId, setPickedFeeId] = useState<string | null>(null);
  const [pickedClassId, setPickedClassId] = useState<string | null>(null);
  const fee = pickOptionalFee(optionalFees, pickedFeeId);
  const classes = classesQ.data ?? [];
  const classId = classes.find((c) => c.id === pickedClassId)?.id ?? classes[0]?.id ?? null;

  const choicesQ = useQuery(fee ? optionalKey(tenant.id, "choices", fee.id) : null, () => apiListFeeChoices(fee!.id, tenant.id), { staleTime: 0 });
  const rosterQ = useQuery(classId ? optionalKey(tenant.id, "roster", classId) : null, () => fetchClassRoster(classId!), { staleTime: 60_000 });

  const chosen = useMemo(() => new Set((choicesQ.data ?? []).map((c) => c.learner_id)), [choicesQ.data]);
  const roster = useMemo(() => (rosterQ.data ?? []).map((s) => ({ id: s.id, admission_no: s.admission_no, full_name: s.full_name })), [rosterQ.data]);

  // The ticks the person has changed, kept with the fee and class they belong to: another fee or class starts clean.
  const scope = `${fee?.id ?? ""}:${classId ?? ""}`;
  const [editState, setEditState] = useState<{ scope: string; edits: ReadonlyMap<string, boolean> }>({ scope: "", edits: new Map() });
  const edits = useMemo<ReadonlyMap<string, boolean>>(() => (editState.scope === scope ? editState.edits : new Map<string, boolean>()), [editState, scope]);
  const setEdits = (next: ReadonlyMap<string, boolean>) => setEditState({ scope, edits: next });

  const rows = useMemo(() => classRows(roster, chosen, edits), [roster, chosen, edits]);
  const changes = useMemo(() => planChoiceChanges(roster, chosen, edits), [roster, chosen, edits]);
  const optedIn = useMemo(() => optedInList(choicesQ.data ?? []), [choicesQ.data]);
  const [saving, setSaving] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);

  function refresh() {
    invalidate(optionalKey(tenant.id, "choices"));
    invalidate(optionalKey(tenant.id, "fees"));
    invalidate(`${tenant.id}:fee-structure:fees`);
  }

  async function save() {
    if (!fee || !hasChanges(changes)) return;
    setSaving(true);
    try {
      const added = await apiAddFeeChoices(fee.id, changes.add, tenant.id);
      const removed = await apiRemoveFeeChoices(fee.id, changes.remove, tenant.id);
      setEdits(new Map());
      refresh();
      toast(savedMessage(fee.name, added?.added ?? 0, removed?.removed ?? 0));
    } catch (err) {
      // part of it may have been saved (the adds go first): read again so the ticks show what the school now has
      refresh();
      toast(`Could not save the changes to ${fee.name}: ${userMessage(err)}`, "error");
    } finally {
      setSaving(false);
    }
  }

  async function removeOne(learnerId: string, name: string) {
    if (!fee) return;
    setRemoving(learnerId);
    try {
      await apiRemoveFeeChoices(fee.id, [learnerId], tenant.id);
      refresh();
      toast(`${name} no longer takes ${fee.name}. Takes effect at the next billing run.`);
    } catch (err) {
      toast(`Could not remove ${name}: ${userMessage(err)}`, "error");
    } finally {
      setRemoving(null);
    }
  }

  const error = yearsQ.error ?? feesQ.error ?? classesQ.error ?? choicesQ.error ?? rosterQ.error;
  const loading = yearsQ.loading || (year !== null && feesQ.loading) || classesQ.loading;
  const warning = fee && year ? noAmountWarning(fee, year.label) : null;
  const select = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

  return (
    <>
      <PageHead
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Optional fees"
        blurb="Choose an optional fee and a class, then tick the learners who take it."
        actions={<Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Back to Fee structure</Button>}
      />

      <div className="grid gap-4 px-7 py-6">
        <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">{NEXT_RUN_NOTE}</p>

        {error && <SectionError boxed what="load optional fees" error={error} onRetry={() => { yearsQ.retry(); feesQ.retry(); classesQ.retry(); choicesQ.retry(); rosterQ.retry(); }} />}

        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && year !== null && optionalFees.length === 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-sunken px-4 py-3">
            <p className="text-[13px] leading-relaxed">
              There is no optional fee in {year.label} yet. Tick Optional when you add or change a fee in Fee structure, and it will appear here.
            </p>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Open Fee structure</Button>
          </div>
        )}

        {!error && !loading && fee && (
          <>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
              <label className="flex items-center gap-2">
                <span className="font-semibold">Optional fee</span>
                <select value={fee.id} onChange={(e) => setPickedFeeId(e.target.value)} className={select}>
                  {optionalFees.map((f) => <option key={f.id} value={f.id}>{f.name}</option>)}
                </select>
              </label>
              <label className="flex items-center gap-2">
                <span className="font-semibold">Class</span>
                <select value={classId ?? ""} onChange={(e) => setPickedClassId(e.target.value)} className={select} disabled={classes.length === 0}>
                  {classes.length === 0 && <option value="">No classes</option>}
                  {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
            </div>

            {warning && <p role="note" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-2.5 text-[12.5px] text-warn-ink">{warning}</p>}

            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
              <section className="overflow-hidden rounded-lg border border-line bg-white" aria-label="Class">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
                  <div>
                    <h2 className="text-body font-semibold">Who takes {fee.name}</h2>
                    <p className="text-[12px] text-ink-faint">{rosterQ.loading ? "Loading the class…" : classCount(rows)}</p>
                  </div>
                  <div className="flex gap-2">
                    <Button onClick={() => setEdits(withAllTicked(edits, roster, chosen, true))} disabled={rows.length === 0 || saving}>Tick all</Button>
                    <Button onClick={() => setEdits(withAllTicked(edits, roster, chosen, false))} disabled={rows.length === 0 || saving}>Untick all</Button>
                  </div>
                </header>
                {rosterQ.loading ? (
                  <div className="px-4 py-4"><TableSkeleton rows={5} /></div>
                ) : rows.length === 0 ? (
                  <div className="px-4 py-8 text-center text-[12.5px] text-ink-faint">There are no learners in this class.</div>
                ) : (
                  <ul>
                    {rows.map((r) => (
                      <li key={r.learnerId} className="border-b border-line-soft last:border-0">
                        <label className="flex cursor-pointer items-center gap-3 px-4 py-2.5 text-[13px] hover:bg-page">
                          <input
                            type="checkbox"
                            checked={r.ticked}
                            disabled={saving}
                            onChange={(e) => setEdits(withTick(edits, chosen, r.learnerId, e.target.checked))}
                          />
                          <span className="min-w-0 flex-1 truncate">{r.name}</span>
                          <span className="font-mono text-[11.5px] text-ink-faint">{r.admissionNo}</span>
                          {r.changed && <span className="text-[11.5px] font-semibold text-forest">{r.ticked ? "to add" : "to remove"}</span>}
                        </label>
                      </li>
                    ))}
                  </ul>
                )}
                <footer className="flex flex-wrap items-center justify-between gap-3 border-t border-line bg-page px-4 py-3">
                  <span className="text-[12.5px] text-ink-muted">{changeSummary(changes) ?? "No changes to save."}</span>
                  <div className="flex gap-2">
                    <Button onClick={() => setEdits(new Map())} disabled={!hasChanges(changes) || saving}>Discard</Button>
                    <Button variant="accent" onClick={() => void save()} disabled={!hasChanges(changes) || saving}>{saving ? "Saving…" : "Save changes"}</Button>
                  </div>
                </footer>
              </section>

              <section className="overflow-hidden rounded-lg border border-line bg-white" aria-label="Opted in">
                <header className="border-b border-line px-4 py-3">
                  <h2 className="text-body font-semibold">Opted in, every class</h2>
                  <p className="text-[12px] text-ink-faint">{choicesQ.loading ? "Loading…" : optedInHeading(optedIn.length, fee.name)}</p>
                </header>
                {optedIn.length > 0 && (
                  <ul className="max-h-[480px] overflow-y-auto">
                    {optedIn.map((c) => (
                      <li key={c.learnerId} className="flex items-center gap-3 border-b border-line-soft px-4 py-2 text-[13px] last:border-0">
                        <span className="min-w-0 flex-1 truncate">{c.name}</span>
                        <span className="font-mono text-[11.5px] text-ink-faint">{c.admissionNo}</span>
                        <button
                          type="button"
                          onClick={() => void removeOne(c.learnerId, c.name)}
                          disabled={removing === c.learnerId || saving}
                          aria-label={`Remove ${c.name} from ${fee.name}`}
                          className="text-[12px] font-semibold text-forest hover:underline disabled:opacity-50"
                        >
                          Remove
                        </button>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </>
  );
}
