import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  apiAddFeeChoices, apiListFeeChoices, apiListFees, apiRemoveFeeChoices, fetchClassOptions, fetchClassRoster, formatMoney, listAcademicYears, userMessage,
  yearGroupsOf, type ApiFeeChoice,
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
  NEXT_RUN_NOTE, changeSummary, classCount, classRows, elsewhereTag, feeAmountWords, feeLimits, feeOptionGroups, feesForClass, hasChanges,
  noAmountWarning, noFeeForClassNote, notForClassNote, optedInHeading, optedInSections, optionalFeesOf, pickFeeForClass, planChoiceChanges,
  sameFeeEveryYearGroup, savedMessage, tickedElsewhere, tickedElsewhereNote, withAllTicked, withTick, type PickedFee,
} from "./OptionalFeesView";

const optionalKey = (tenantId: string, ...parts: string[]) => [tenantId, "fee-structure", "optional", ...parts].join(":");

const NO_CHOICES: ReadonlyMap<string, readonly ApiFeeChoice[]> = new Map();

/**
 * Optional fees (admin/optional-fees, API build; opened from Fee structure and from Fees): choose a class and an optional fee, tick the learners
 * who take it. The fee list holds only the fees invoices charge that class, each once with its amount (a fee the school added for nine year
 * groups is nine fees with one name; the class's own is the one listed), and a fee stays picked from class to class. A tick is saved with
 * "Save changes" (adds and removes together); the list beside it shows everyone who has opted in to the fee in every year group. A choice stays
 * until it is removed, and it only matters to the NEXT billing run: learners already invoiced this term are not changed, which the screen says.
 * Reading needs the Finance read right and ticking needs the write right; the API decides and its refusal is shown as said.
 */
export function OptionalFees() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const money = (minor: number) => formatMoney(minor, tenant.country);

  const yearsQ = useQuery(optionalKey(tenant.id, "years"), () => listAcademicYears(tenant.id), { staleTime: 60_000 });
  const year = pickYear(sortYears(yearsQ.data ?? []), null);
  const feesQ = useQuery(year ? optionalKey(tenant.id, "fees", year.id) : null, () => apiListFees(year!.id, tenant.id), { staleTime: 0 });
  const classesQ = useQuery(optionalKey(tenant.id, "classes"), () => fetchClassOptions(tenant.id), { staleTime: 60_000 });

  const classes = useMemo(() => classesQ.data ?? [], [classesQ.data]);
  const groups = useMemo(() => yearGroupsOf(classes), [classes]);
  const [pickedClassId, setPickedClassId] = useState<string | null>(null);
  const cls = classes.find((c) => c.id === pickedClassId) ?? classes[0] ?? null;
  const classId = cls?.id ?? null;

  const optionalFees = useMemo(() => optionalFeesOf(feesQ.data ?? []), [feesQ.data]);
  const classFees = useMemo(() => feesForClass(optionalFees, cls), [optionalFees, cls]);
  const [picked, setPicked] = useState<PickedFee | null>(null);
  const { fee, missing } = pickFeeForClass(classFees, picked);
  // the same fee in every year group: the list on the right shows them all, and a tick saved under the wrong one is pointed out
  const siblings = useMemo(() => (fee ? sameFeeEveryYearGroup(optionalFees, fee) : []), [optionalFees, fee]);

  const choicesQ = useQuery(
    siblings.length > 0 ? optionalKey(tenant.id, "choices", siblings.map((f) => f.id).join(",")) : null,
    async () => {
      const lists = await Promise.all(siblings.map((f) => apiListFeeChoices(f.id, tenant.id)));
      return new Map(siblings.map((f, i) => [f.id, lists[i] ?? []]));
    },
    { staleTime: 0 },
  );
  const rosterQ = useQuery(classId ? optionalKey(tenant.id, "roster", classId) : null, () => fetchClassRoster(classId!), { staleTime: 60_000 });

  const choicesByFee = choicesQ.data ?? NO_CHOICES;
  const chosen = useMemo(() => new Set((fee ? choicesByFee.get(fee.id) ?? [] : []).map((c) => c.learner_id)), [choicesByFee, fee]);
  const roster = useMemo(() => (rosterQ.data ?? []).map((s) => ({ id: s.id, admission_no: s.admission_no, full_name: s.full_name })), [rosterQ.data]);
  const elsewhere = useMemo(() => (cls ? tickedElsewhere(roster, cls, siblings, choicesByFee, groups) : new Map<string, string[]>()), [roster, cls, siblings, choicesByFee, groups]);

  // The ticks the person has changed, kept with the fee and class they belong to: another fee or class starts clean.
  const scope = `${fee?.id ?? ""}:${classId ?? ""}`;
  const [editState, setEditState] = useState<{ scope: string; edits: ReadonlyMap<string, boolean> }>({ scope: "", edits: new Map() });
  const edits = useMemo<ReadonlyMap<string, boolean>>(() => (editState.scope === scope ? editState.edits : new Map<string, boolean>()), [editState, scope]);
  const setEdits = (next: ReadonlyMap<string, boolean>) => setEditState({ scope, edits: next });

  const rows = useMemo(() => classRows(roster, chosen, edits, elsewhere), [roster, chosen, edits, elsewhere]);
  const changes = useMemo(() => planChoiceChanges(roster, chosen, edits), [roster, chosen, edits]);
  const optedIn = useMemo(() => optedInSections(siblings, choicesByFee, groups), [siblings, choicesByFee, groups]);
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

  async function removeOne(feeId: string, forWhom: string, learnerId: string, name: string) {
    if (!fee) return;
    const what = siblings.length > 1 ? `${fee.name} (${forWhom})` : fee.name;
    setRemoving(`${feeId}:${learnerId}`);
    try {
      await apiRemoveFeeChoices(feeId, [learnerId], tenant.id);
      refresh();
      toast(`${name} no longer takes ${what}. Takes effect at the next billing run.`);
    } catch (err) {
      toast(`Could not remove ${name}: ${userMessage(err)}`, "error");
    } finally {
      setRemoving(null);
    }
  }

  const error = yearsQ.error ?? feesQ.error ?? classesQ.error ?? choicesQ.error ?? rosterQ.error;
  const loading = yearsQ.loading || (year !== null && feesQ.loading) || classesQ.loading;
  const warning = fee && year ? noAmountWarning(fee, year.label) : null;
  const options = feeOptionGroups(classFees, money, groups);
  const select = "max-w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";
  const note = "rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed";
  const warn = "rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-4 py-2.5 text-[12.5px] text-warn-ink";

  return (
    <>
      <PageHead
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Optional fees"
        blurb="Choose a class and an optional fee, then tick the learners who take it. The list shows only the fees charged to that class."
        actions={<Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure`)}>Back to Fee structure</Button>}
      />

      <div className="grid gap-4 px-7 py-6">
        <p role="note" className={note}>{NEXT_RUN_NOTE}</p>

        {error && <SectionError boxed what="load optional fees" error={error} onRetry={() => { yearsQ.retry(); feesQ.retry(); classesQ.retry(); choicesQ.retry(); rosterQ.retry(); }} />}

        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && year === null && (
          <p role="note" className={note}>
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

        {!error && !loading && year !== null && optionalFees.length > 0 && (
          <>
            <div className="flex flex-wrap items-center gap-x-5 gap-y-2 text-[12.5px]">
              <label className="flex items-center gap-2">
                <span className="font-semibold">Class</span>
                <select value={classId ?? ""} onChange={(e) => setPickedClassId(e.target.value)} className={select} disabled={classes.length === 0}>
                  {classes.length === 0 && <option value="">No classes</option>}
                  {classes.map((c) => <option key={c.id} value={c.id}>{c.name}</option>)}
                </select>
              </label>
              {fee && (
                <label className="flex min-w-0 items-center gap-2">
                  <span className="shrink-0 font-semibold">Optional fee</span>
                  <select
                    value={fee.id}
                    onChange={(e) => { const f = classFees.find((x) => x.id === e.target.value); if (f) setPicked({ id: f.id, name: f.name }); }}
                    className={select}
                  >
                    {options.length > 1
                      ? options.map((g) => (
                        <optgroup key={g.key} label={g.title}>
                          {g.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                        </optgroup>
                      ))
                      : options[0]?.options.map((o) => <option key={o.id} value={o.id}>{o.label}</option>)}
                  </select>
                </label>
              )}
            </div>

            {classes.length === 0 && <p role="note" className={note}>The school has no class yet, so there is nobody to tick.</p>}
            {cls && !fee && <p role="note" className={note}>{noFeeForClassNote(cls.name, year.label)}</p>}
          </>
        )}

        {!error && !loading && fee && cls && (
          <>
            {missing && <p role="note" className={note}>{notForClassNote(missing, cls.name, fee.name)}</p>}
            {warning && <p role="note" className={warn}>{warning}</p>}
            {tickedElsewhereNote(elsewhere, fee.name, cls.name) && <p role="note" className={warn}>{tickedElsewhereNote(elsewhere, fee.name, cls.name)}</p>}

            <div className="grid gap-4 xl:grid-cols-[minmax(0,1.2fr)_minmax(0,1fr)]">
              <section className="overflow-hidden rounded-lg border border-line bg-white" aria-label="Class">
                <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
                  <div>
                    <h2 className="text-body font-semibold">Who takes {fee.name} in {cls.name}</h2>
                    <p className="text-[12px] text-ink-faint">
                      {[feeAmountWords(fee, money), ...feeLimits(fee), rosterQ.loading ? "Loading the class…" : classCount(rows)].filter(Boolean).join(" · ")}
                    </p>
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
                          {r.elsewhere.length > 0 && <span className="text-[11.5px] text-warn-ink">{elsewhereTag(r.elsewhere)}</span>}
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
                  <p className="text-[12px] text-ink-faint">{choicesQ.loading ? "Loading…" : optedInHeading(optedIn.count, fee.name)}</p>
                </header>
                {optedIn.sections.length > 0 && (
                  <div className="max-h-[480px] overflow-y-auto">
                    {optedIn.sections.map((s) => (
                      <div key={s.feeId}>
                        {siblings.length > 1 && (
                          <h3 className="border-b border-line-soft bg-page px-4 py-1.5 text-[12px] font-semibold text-ink-muted">
                            {s.title} · {s.learners.length.toLocaleString()}
                          </h3>
                        )}
                        <ul>
                          {s.learners.map((c) => (
                            <li key={c.learnerId} className="flex items-center gap-3 border-b border-line-soft px-4 py-2 text-[13px]">
                              <span className="min-w-0 flex-1 truncate">{c.name}</span>
                              <span className="font-mono text-[11.5px] text-ink-faint">{c.admissionNo}</span>
                              <button
                                type="button"
                                onClick={() => void removeOne(s.feeId, s.title, c.learnerId, c.name)}
                                disabled={removing === `${s.feeId}:${c.learnerId}` || saving}
                                aria-label={siblings.length > 1 ? `Remove ${c.name} from ${fee.name} for ${s.title}` : `Remove ${c.name} from ${fee.name}`}
                                className="text-[12px] font-semibold text-forest hover:underline disabled:opacity-50"
                              >
                                Remove
                              </button>
                            </li>
                          ))}
                        </ul>
                      </div>
                    ))}
                  </div>
                )}
              </section>
            </div>
          </>
        )}
      </div>
    </>
  );
}
