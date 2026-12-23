import { useEffect, useState } from "react";
import {
  MIN_SEARCH_LENGTH, apiAddMissedFees, apiCreateFee, apiCreateFeeCategory, apiUpdateFee, apiUpdateFeeCategory, fetchTenantCurrentTerm,
  learnerLine, searchLearners, searchText, userMessage,
  type ApiFee, type ApiFeeCategory, type FoundLearner, type YearGroup,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { SelectField, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { confirmDialog } from "../../components/ui/Confirm";
import { useQuery } from "../../lib/queryCache";
import { fetchLearnerTermInvoices } from "./financeReportData";
import {
  ACTIVITY_FORM_NOTE, FREQUENCY_OPTIONS, audienceOptions, KIND_OPTIONS, UNIT_OPTIONS, addedMessage, blanksEveryTerm, categoryChoices, checkCategoryName, createFees, emptyFeeForm,
  feeChange, formFromFee, isActivityForm, isCustomLearnerForm, isTransportForm, moveCategory, newFeeInputs, partlyAddedMessage, sameInEveryTerm, withKind, yearChoices, yearSelectOptions, yearValueOf,
  type FeeForm, type FeeFormErrors, type FeeKind, type SheetTerm, type YearChoice,
} from "./FeeStructureView";

const CHECKBOX_STYLE = { accentColor: "#17402A" };

/**
 * Add a fee, or change one: its name, heading, how often it is billed, who pays, whether it is optional or for new comers only, and its
 * amount in each term of the academic year shown. What is checked here is what the API checks as well; its answer is shown in the form
 * when it still refuses.
 */
export function FeeFormModal({ tenantId, fee, presetCategoryId, terms, yearName, categories, groups, onClose, onSaved, onAdded }: {
  tenantId: string;
  /** The fee being changed; null adds a new one. */
  fee: ApiFee | null;
  /** The heading a new fee starts under (the "Add fee" of a heading). */
  presetCategoryId: string | null;
  terms: SheetTerm[];
  yearName: string;
  categories: ApiFeeCategory[];
  groups: YearGroup[];
  onClose: () => void;
  onSaved: (message: string) => void;
  /** Some fees were added but the form stays open (a year group the API refused): the sheet behind it reads again. */
  onAdded: () => void;
}) {
  const [form, setForm] = useState<FeeForm>(() => (fee ? formFromFee(fee, terms) : { ...emptyFeeForm(terms), categoryId: presetCategoryId ?? "" }));
  /** Adding: the year groups ticked for "One year group" (each gets its own fee). Changing a fee keeps the single select. */
  const [ticked, setTicked] = useState<string[]>([]);
  /** Adding a custom fee for one learner: whether to also put it onto their live current-term invoice straight away. */
  const [addToInvoiceNow, setAddToInvoiceNow] = useState(true);
  const [errors, setErrors] = useState<FeeFormErrors>({});
  const [failure, setFailure] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const change = (patch: Partial<FeeForm>) => setForm((f) => ({ ...f, ...patch }));
  const choices = yearChoices(groups);
  const transport = isTransportForm(form);
  const activity = isActivityForm(form);
  const customLearner = isCustomLearnerForm(form);
  const optionalAllowed = (fee === null || fee.source === "fixed") && !transport && !activity && form.appliesTo !== "learner";
  const firstAmount = terms.map((t) => form.amounts[t.id]?.trim() ?? "").find((a) => a !== "") ?? "";

  async function save() {
    setFailure(null);
    setSaving(true);
    try {
      if (fee === null) {
        const made = newFeeInputs(form, ticked, terms);
        if (!made.ok) { setErrors(made.errors); return; }
        setErrors({});
        const created: ApiFee[] = [];
        // one fee per year group ticked: one that is refused does not undo the others, and stays ticked
        const outcome = await createFees(made.inputs, async (input) => {
          const f = await apiCreateFee(input, tenantId);
          created.push(f);
          return f;
        }, userMessage);
        if (outcome.failed.length === 0) {
          const base = addedMessage(outcome.added, groups);
          const one = created[0];
          if (addToInvoiceNow && one && one.applies_to === "learner" && one.learner_id) {
            const extra = await attachCustomFeeToCurrentInvoice(tenantId, one);
            onSaved(extra ? `${base} ${extra}` : base);
            return;
          }
          onSaved(base);
          return;
        }
        if (outcome.added.length > 0) onAdded();
        setTicked(outcome.failed.flatMap((f) => (f.input.formLevel == null ? [] : [yearValueOf(f.input.formLevel, f.input.educationLevel)])));
        setFailure(partlyAddedMessage(outcome, groups));
        return;
      }
      const changed = feeChange(fee, form, terms);
      if (!changed.ok) { setErrors(changed.errors); return; }
      setErrors({});
      if (changed.change === null) { onSaved("Nothing was changed."); return; }
      if (blanksEveryTerm(fee, form, terms) && !(await confirmDialog({
        title: `Stop billing ${fee.name} in ${yearName}?`,
        body: "Every term's amount is blank, so it will not be billed in any term of this academic year. Invoices already written are not touched.",
        confirmLabel: "Save",
      }))) return;
      await apiUpdateFee(fee.id, changed.change, tenantId);
      onSaved(`${form.name.trim()} saved.`);
    } catch (err) {
      setFailure(userMessage(err));
    } finally {
      setSaving(false);
    }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fee structure"
      title={fee ? `Edit ${fee.name}` : "Add a fee"}
      blurb="Learners already billed keep their invoice. A change here only affects invoices written after it."
      width={640}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void save()} disabled={saving}>{saving ? "Saving…" : fee ? "Save fee" : "Add fee"}</Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        {failure && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{failure}</p>}
        <TextField id="fee-name" label="Name" value={form.name} maxLength={120} placeholder="e.g. School fees" error={errors.name} onChange={(e) => change({ name: e.target.value })} />
        {fee === null && (
          <SelectField
            id="fee-kind"
            label="Kind of fee"
            value={form.kind ?? "fixed"}
            options={KIND_OPTIONS}
            hint={
              transport ? "Billed to every learner who rides the bus, at the price of their stop's fare band. Not optional: riding is the choice."
                : form.kind === "custom" ? "A fee for one student of choice with a custom amount (for example additional tuition or a bespoke arrangement)."
                : undefined
            }
            onChange={(e) => setForm((f) => withKind(f, e.target.value as FeeKind, terms))}
          />
        )}
        {activity && <p id="fee-activity-note" className="text-[11.5px] leading-snug text-ink-faint">{ACTIVITY_FORM_NOTE}</p>}
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField id="fee-category" label="Heading" value={form.categoryId} options={categoryChoices(categories, fee?.category_id ?? "")} onChange={(e) => change({ categoryId: e.target.value })} />
          <SelectField
            id="fee-frequency"
            label="Billed"
            value={form.frequency}
            options={FREQUENCY_OPTIONS}
            hint={
              form.frequency === "one_off" ? "Once ever per learner, in the first term they are billed and it has an amount."
                : form.frequency === "year" ? "Once, in the first term a learner is billed this year."
                : "In every term it has an amount."
            }
            onChange={(e) => change({ frequency: e.target.value as FeeForm["frequency"] })}
          />
        </div>
        <div className="grid gap-3 sm:grid-cols-2">
          <SelectField
            id="fee-audience"
            label="Who pays"
            value={form.appliesTo}
            options={audienceOptions(form, fee)}
            onChange={(e) => {
              const next = e.target.value as FeeForm["appliesTo"];
              // the kind follows: "One learner" is the custom fee, leaving it is a fee with an amount again
              change({
                appliesTo: next,
                ...(next === "learner" ? { optional: false } : {}),
                ...(fee === null && next === "learner" ? { kind: "custom" as FeeKind } : {}),
                ...(fee === null && form.kind === "custom" && next !== "learner" ? { kind: "fixed" as FeeKind } : {}),
              });
            }}
          />
          {form.appliesTo === "form_level" && fee !== null && (
            <SelectField
              id="fee-year"
              label="Year group"
              value={form.year}
              error={errors.year}
              options={[{ value: "", label: choices.length === 0 ? "No classes yet" : "Choose…" }, ...yearSelectOptions(groups, form.year)]}
              onChange={(e) => change({ year: e.target.value })}
            />
          )}
        </div>
        {form.appliesTo === "form_level" && fee === null && <YearGroupPicker choices={choices} ticked={ticked} error={errors.year} onChange={setTicked} />}
        {customLearner && form.appliesTo === "learner" && (
          <div className="grid gap-2">
            <FeeLearnerPicker
              tenantId={tenantId}
              learnerId={form.learnerId ?? ""}
              learnerLabel={form.learnerLabel ?? ""}
              error={errors.learner}
              onPick={(l) => change({
                learnerId: l ? l.id : "",
                learnerLabel: l ? `${l.name} · ADM ${l.admissionNo}` : "",
              })}
            />
            {fee === null && (
              <label className="flex items-start gap-2">
                <input
                  type="checkbox"
                  checked={addToInvoiceNow}
                  onChange={(e) => setAddToInvoiceNow(e.target.checked)}
                  style={CHECKBOX_STYLE}
                  className="mt-0.5"
                />
                <span className="text-[12.5px]">Also add to this learner's current-term invoice now <span className="text-ink-faint">(if they are already billed)</span></span>
              </label>
            )}
          </div>
        )}
        <div className="grid gap-2">
          <label className="flex items-start gap-2">
            <input
              type="checkbox"
              checked={form.optional}
              disabled={!optionalAllowed}
              onChange={(e) => change({ optional: e.target.checked })}
              style={CHECKBOX_STYLE}
              className="mt-0.5"
            />
            <span className="text-[13px]">Optional <span className="text-ink-faint">— billed only to learners who have chosen it</span></span>
          </label>
          <label className="flex items-start gap-2">
            <input type="checkbox" checked={form.newLearnersOnly} onChange={(e) => change({ newLearnersOnly: e.target.checked })} style={CHECKBOX_STYLE} className="mt-0.5" />
            <span className="text-[13px]">New comers only <span className="text-ink-faint">— charged once to a learner marked as a new admission, then the mark is cleared</span></span>
          </label>
        </div>
        {fee && <p className="text-[11.5px] text-ink-faint">A new name or a different Who pays applies to every term of this fee.</p>}

        {transport ? (
          <TransportTerms form={form} terms={terms} yearName={yearName} errors={errors} onChange={change} />
        ) : (
        <fieldset className="grid gap-2 border-t border-line-soft pt-3" aria-describedby="fee-amounts-note">
          <legend className="mb-1 text-small font-semibold">Amount per term, {yearName}</legend>
          {terms.length === 0 ? (
            <p className="text-[12.5px] text-ink-muted">This academic year has no terms yet. Set them up under School settings first.</p>
          ) : (
            <div className="grid gap-2" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(150px, 1fr))" }}>
              {terms.map((t) => (
                <label key={t.id} className="block">
                  <span className="mb-1 block text-[11.5px] font-semibold">{t.label}</span>
                  <input
                    value={form.amounts[t.id] ?? ""}
                    onChange={(e) => change({ amounts: { ...form.amounts, [t.id]: e.target.value } })}
                    inputMode="numeric"
                    placeholder="Not billed"
                    aria-label={`Amount for ${t.label}`}
                    className="w-full rounded-md border border-[#D3DAD5] px-2.5 py-2 text-right font-mono text-[13px] outline-none focus:border-forest"
                  />
                </label>
              ))}
            </div>
          )}
          {errors.amounts && <p role="alert" className="text-[11.5px] text-warn-ink">{errors.amounts}</p>}
          <p id="fee-amounts-note" className="text-[11.5px] leading-snug text-ink-faint">
            Whole shillings, no cents. Leave a term blank when the fee is not billed then.
            {form.frequency === "year" ? " A once-a-year fee is billed in the first term a learner is billed: fill every term so a learner who joins later is still charged."
              : form.frequency === "one_off" ? " A one-off fee is billed once ever per learner and never repeated in later terms or years." : ""}
          </p>
          {terms.length > 1 && firstAmount !== "" && (
            <div>
              <button type="button" onClick={() => setForm((f) => sameInEveryTerm(f, terms, firstAmount))} className="text-[12px] font-semibold text-forest hover:underline">
                Use {firstAmount} in every term
              </button>
            </div>
          )}
        </fieldset>
        )}
      </div>
    </Modal>
  );
}

/**
 * Adds a freshly created single-learner fee straight onto that learner's live current-term invoice (if they have one and the fee has an
 * amount in the current term). Returns a short sentence describing what happened, or null if nothing extra needs saying.
 */
async function attachCustomFeeToCurrentInvoice(tenantId: string, created: ApiFee): Promise<string | null> {
  if (!created.learner_id) return null;
  try {
    const term = await fetchTenantCurrentTerm(tenantId);
    if (!term || !created.items.some((i) => i.term_id === term.id)) return null;
    const invoices = await fetchLearnerTermInvoices(tenantId, created.learner_id, term.id);
    if (invoices.length === 0) return `They have no invoice for ${term.name} yet, so it will be added when you run Bill learners.`;
    const run = await apiAddMissedFees({ termId: term.id, feeIds: [created.id] }, tenantId);
    if (run.lines_added > 0) return `Added to their ${term.name} invoice.`;
    if (run.same_name_skipped > 0) return `Their ${term.name} invoice already has a line named "${created.name}", so it was not added twice. Rename it or adjust the invoice total.`;
    return null;
  } catch (err) {
    return `Could not add it to their invoice automatically: ${userMessage(err)} Use Add missed fees on the Fees page.`;
  }
}

function useSettledValue(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const timer = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(timer);
  }, [value, ms]);
  return settled;
}

/**
 * Search-and-pick one learner for a custom fee (`applies_to: "learner"`). Reuses `searchLearners` from `@figbloom/shared`,
 * the exact pattern used by Learner fee statement.
 */
export function FeeLearnerPicker({ tenantId, learnerId, learnerLabel, error, onPick }: {
  tenantId: string;
  learnerId: string;
  learnerLabel: string;
  error?: string;
  onPick: (learner: FoundLearner | null) => void;
}) {
  const [typed, setTyped] = useState("");
  const query = searchText(useSettledValue(typed, 250));
  const searching = !learnerId && query.length >= MIN_SEARCH_LENGTH;
  const found = useQuery(searching ? `${tenantId}:fee-learner-search:${query.toLowerCase()}` : null, () => searchLearners(tenantId, query), { staleTime: 30_000 });

  return (
    <div className="grid gap-1.5">
      <span className="text-small font-semibold">Learner</span>
      {learnerId ? (
        <div className="flex items-center justify-between gap-3 rounded-lg border border-line bg-page px-3 py-2 text-[13px]">
          <span className="min-w-0 truncate font-medium">{learnerLabel || learnerId}</span>
          <button type="button" onClick={() => { onPick(null); setTyped(""); }} className="shrink-0 text-[12px] font-semibold text-forest hover:underline">
            Change
          </button>
        </div>
      ) : (
        <>
          <input
            id="fee-learner-search"
            type="search"
            value={typed}
            onChange={(e) => setTyped(e.target.value)}
            placeholder="Search learner name or admission number"
            aria-invalid={error ? true : undefined}
            className="w-full rounded-md border border-[#D3DAD5] bg-white px-2.5 py-2 text-[13px] outline-none focus:border-forest"
          />
          {searching && found.loading && <p className="text-[12px] text-ink-faint">Searching…</p>}
          {searching && found.error && <p role="alert" className="text-[12px] text-warn-ink">{userMessage(found.error)}</p>}
          {searching && !found.loading && !found.error && found.data && found.data.length === 0 && (
            <p className="text-[12px] text-ink-muted">No active learner matches “{query}”.</p>
          )}
          {searching && found.data && found.data.length > 0 && (
            <ul className="max-h-48 overflow-y-auto rounded-lg border border-line bg-white">
              {found.data.map((l) => (
                <li key={l.id} className="border-b border-line-soft last:border-0">
                  <button
                    type="button"
                    onClick={() => { onPick(l); setTyped(""); }}
                    className="block w-full px-3 py-2 text-left hover:bg-page"
                  >
                    <span className="block text-[13px] font-medium">{l.name}</span>
                    <span className="block text-[11.5px] text-ink-faint">{learnerLine({ admissionNo: l.admissionNo, className: l.className, boarding: l.boarding })}</span>
                  </button>
                </li>
              ))}
            </ul>
          )}
        </>
      )}
      {error && <p role="alert" className="text-[11.5px] text-warn-ink">{error}</p>}
      <p className="text-[11.5px] leading-snug text-ink-faint">Only this learner is billed this fee, at the custom amount entered below.</p>
    </div>
  );
}

/**
 * The year groups a new fee is for: tick one or several. Each ticked year group gets its own fee (same name, heading and amounts) that reaches
 * that year group alone, so "Grade 1" never bills Playgroup, PP1 or Form 1, and one year group's fee can be changed later on its own.
 */
/** The two sentences under the tick list, for what is being added: a fee (the default) or, on the Uniform prices screen, an item. */
export interface YearGroupNotes { none: string; many: (count: number) => string }

const FEE_NOTES: YearGroupNotes = {
  none: "Tick every year group that pays this fee. Each one gets its own fee that reaches that year group only.",
  many: (n) => `${n} year groups ticked: each gets its own fee with this name and these amounts, so one can be changed later without touching the others.`,
};

export function YearGroupPicker({ choices, ticked, error, onChange, notes = FEE_NOTES }: {
  choices: YearChoice[];
  ticked: string[];
  error?: string;
  onChange: (next: string[]) => void;
  notes?: YearGroupNotes;
}) {
  const toggle = (value: string, on: boolean) => onChange(on ? [...ticked, value] : ticked.filter((v) => v !== value));
  const all = choices.length > 0 && choices.every((c) => ticked.includes(c.value));
  return (
    <fieldset className="grid gap-2" aria-describedby="fee-years-note" aria-invalid={error ? true : undefined}>
      <legend className="mb-1 text-small font-semibold">Year groups</legend>
      {choices.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">No classes yet. Add the school's classes first, then come back to aim a fee at a year group.</p>
      ) : (
        <>
          <div className="grid gap-x-4 gap-y-2" style={{ gridTemplateColumns: "repeat(auto-fill, minmax(118px, 1fr))" }}>
            {choices.map((c) => (
              <label key={c.value} className="flex items-center gap-2 text-[13px]">
                <input type="checkbox" checked={ticked.includes(c.value)} onChange={(e) => toggle(c.value, e.target.checked)} style={CHECKBOX_STYLE} />
                {c.label}
              </label>
            ))}
          </div>
          <div className="flex gap-4 text-[12px] font-semibold text-forest">
            <button type="button" className="hover:underline" onClick={() => onChange(all ? [] : choices.map((c) => c.value))}>{all ? "Clear all" : "Tick all"}</button>
          </div>
        </>
      )}
      {error && <p role="alert" className="text-[11.5px] text-warn-ink">{error}</p>}
      <p id="fee-years-note" className="text-[11.5px] leading-snug text-ink-faint">
        {ticked.length > 1 ? notes.many(ticked.length) : notes.none}
      </p>
    </fieldset>
  );
}

/**
 * What a transport fee has in place of amounts: the terms it is billed in, and what one bill covers (a term, or a number of months). No price is
 * typed: each rider is billed the price of their stop's fare band for their trip type, set under Transport prices.
 */
function TransportTerms({ form, terms, yearName, errors, onChange }: {
  form: FeeForm;
  terms: SheetTerm[];
  yearName: string;
  errors: FeeFormErrors;
  onChange: (patch: Partial<FeeForm>) => void;
}) {
  const period = form.unitPeriod ?? "term";
  return (
    <fieldset className="grid gap-3 border-t border-line-soft pt-3" aria-describedby="fee-transport-note">
      <legend className="mb-1 text-small font-semibold">Billed in, {yearName}</legend>
      {terms.length === 0 ? (
        <p className="text-[12.5px] text-ink-muted">This academic year has no terms yet. Set them up under School settings first.</p>
      ) : (
        <div className="flex flex-wrap gap-x-5 gap-y-2">
          {terms.map((t) => (
            <label key={t.id} className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                checked={form.billedTerms?.[t.id] === true}
                onChange={(e) => onChange({ billedTerms: { ...form.billedTerms, [t.id]: e.target.checked } })}
                style={CHECKBOX_STYLE}
                aria-label={`Billed in ${t.label}`}
              />
              {t.label}
            </label>
          ))}
        </div>
      )}
      {errors.amounts && <p role="alert" className="text-[11.5px] text-warn-ink">{errors.amounts}</p>}
      <div className="grid gap-3 sm:grid-cols-2">
        <SelectField
          id="fee-unit"
          label="The band price covers"
          value={period}
          options={UNIT_OPTIONS}
          onChange={(e) => onChange({ unitPeriod: e.target.value as FeeForm["unitPeriod"], unitCount: e.target.value === "term" ? "1" : form.unitCount ?? "1" })}
        />
        {period === "month" && (
          <TextField
            id="fee-unit-count"
            label="Months in one bill"
            value={form.unitCount ?? ""}
            inputMode="numeric"
            error={errors.unitCount}
            hint="1 to 12. Three months bills three times the band's monthly price."
            onChange={(e) => onChange({ unitCount: e.target.value })}
          />
        )}
      </div>
      <p id="fee-transport-note" className="text-[11.5px] leading-snug text-ink-faint">
        No amount is typed here. Each rider is billed the price of their stop's fare band for their trip (two way or one way), set on the Transport prices page.
        A band can charge a different price in a term; that is set there too. A rider with no priced stop blocks billing until it is fixed.
      </p>
    </fieldset>
  );
}

// ---------------------------------------------------------------- headings

/**
 * The school's own headings ("Compulsory", "Optional", "Transport", ...): add one, rename it, move it up or down (the sheet and the invoices
 * follow this order), or stop using it. A heading is never deleted: fees already under it keep it, and invoices already written keep its name.
 */
export function HeadingsModal({ tenantId, categories, onChanged, onClose }: {
  tenantId: string;
  categories: ApiFeeCategory[];
  /** Something was saved: the screen reads the sheet again. */
  onChanged: () => void;
  onClose: () => void;
}) {
  const ordered = [...categories].sort((a, b) => a.sort_order - b.sort_order || a.name.localeCompare(b.name));
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);

  async function run(work: () => Promise<unknown>) {
    setProblem(null);
    setBusy(true);
    try {
      await work();
      onChanged();
    } catch (err) {
      setProblem(userMessage(err));
      onChanged();
    } finally {
      setBusy(false);
    }
  }

  function add() {
    const checked = checkCategoryName(name, categories);
    if (!checked.ok) { setProblem(checked.message); return; }
    void run(async () => { await apiCreateFeeCategory({ name: checked.name }, tenantId); setName(""); });
  }

  const move = (id: string, direction: "up" | "down") =>
    run(() => Promise.all(moveCategory(categories, id, direction).map((c) => apiUpdateFeeCategory(c.id, { sortOrder: c.sortOrder }, tenantId))));

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fee structure"
      title="Headings"
      blurb="The groups your fee sheet is under, in the order they appear on the sheet and on invoices."
      width={560}
      actions={<Button onClick={onClose}>Done</Button>}
    >
      <div className="grid gap-3">
        {problem && <p role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">{problem}</p>}
        {ordered.length === 0 ? (
          <p className="text-[12.5px] text-ink-muted">No headings yet. Add the first below, for example “Compulsory”. Fees with no heading are shown under “Other”.</p>
        ) : (
          <ul className="grid gap-2">
            {ordered.map((c, i) => (
              <HeadingRow
                key={`${c.id}:${c.name}:${c.active}`}
                category={c}
                categories={categories}
                first={i === 0}
                last={i === ordered.length - 1}
                busy={busy}
                onMove={(d) => void move(c.id, d)}
                onRename={(next) => run(() => apiUpdateFeeCategory(c.id, { name: next }, tenantId))}
                onToggle={() => run(() => apiUpdateFeeCategory(c.id, { active: !c.active }, tenantId))}
                onProblem={setProblem}
              />
            ))}
          </ul>
        )}
        <div className="flex items-end gap-2 border-t border-line-soft pt-3">
          <div className="flex-1">
            <TextField id="heading-new" label="New heading" value={name} maxLength={80} placeholder="e.g. Transport" onChange={(e) => setName(e.target.value)} onKeyDown={(e) => { if (e.key === "Enter") add(); }} />
          </div>
          <Button variant="accent" onClick={add} disabled={busy}>Add heading</Button>
        </div>
      </div>
    </Modal>
  );
}

function HeadingRow({ category, categories, first, last, busy, onMove, onRename, onToggle, onProblem }: {
  category: ApiFeeCategory;
  categories: ApiFeeCategory[];
  first: boolean;
  last: boolean;
  busy: boolean;
  onMove: (direction: "up" | "down") => void;
  onRename: (name: string) => Promise<void>;
  onToggle: () => Promise<void>;
  onProblem: (message: string) => void;
}) {
  const [name, setName] = useState(category.name);
  const dirty = name.trim() !== category.name;
  function rename() {
    const checked = checkCategoryName(name, categories, category.id);
    if (!checked.ok) { onProblem(checked.message); return; }
    void onRename(checked.name);
  }
  return (
    <li className="flex flex-wrap items-center gap-2 rounded-lg border border-line-soft px-3 py-2">
      <div className="flex">
        <button type="button" disabled={first || busy} onClick={() => onMove("up")} aria-label={`Move ${category.name} up`} className="px-1.5 text-[14px] text-ink-muted hover:text-ink disabled:opacity-30">↑</button>
        <button type="button" disabled={last || busy} onClick={() => onMove("down")} aria-label={`Move ${category.name} down`} className="px-1.5 text-[14px] text-ink-muted hover:text-ink disabled:opacity-30">↓</button>
      </div>
      <input
        value={name}
        onChange={(e) => setName(e.target.value)}
        maxLength={80}
        aria-label={`Name of ${category.name}`}
        className="min-w-0 flex-1 rounded-md border border-[#D3DAD5] px-2.5 py-1.5 text-[13px] outline-none focus:border-forest"
      />
      <span className="text-[11.5px] text-ink-faint">{category.fee_count} fee{category.fee_count === 1 ? "" : "s"}</span>
      <Button disabled={!dirty || busy} onClick={rename}>Rename</Button>
      <button type="button" disabled={busy} onClick={() => void onToggle()} className="text-[12px] font-semibold text-warn-ink hover:underline disabled:opacity-50">
        {category.active ? "Stop using" : "Use again"}
      </button>
    </li>
  );
}
