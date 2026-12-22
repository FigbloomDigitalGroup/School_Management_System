import type { ApiFareBand, LearnerUpdatesImportPreview, LearnerUpdatesImportResult, OldBalanceCheck, OldImportStop, OldImportTerm } from "@figbloom/shared";
import { stageKey, type FileProblem, type OldFile } from "../../lib/oldSystem/oldSystemFiles";
import type { BalanceItem, BalancesStep, GuardianRow, StageSummary, UpdateRow } from "../../lib/oldSystem/oldSystemPlan";

/** What the page says about the Import from the old system screen's parts that are not React: pure, so they are tested without a browser. */

export const KIND_LABEL: Record<OldFile["kind"], string> = {
  students: "Students and parents",
  ledger: "Invoice ledger",
  transport: "Transport report",
};

const plural = (n: number, one: string, many = `${one}s`) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** One line about a file that was read. */
export function fileLine(f: OldFile): string {
  switch (f.kind) {
    case "students": {
      const current = f.students.filter((s) => s.status === "current").length;
      const others = f.students.length - current;
      return `${plural(f.students.length, "learner")}: ${current.toLocaleString()} current${others ? `, ${others.toLocaleString()} who left or are alumni (skipped)` : ""}.`;
    }
    case "ledger":
      return `${plural(f.ledger.rows.length, "learner")}, ${plural(f.ledger.items.length, "item")} billed.`;
    case "transport":
      return `${plural(f.riders.length, "rider")} on ${plural(new Set(f.riders.map((r) => stageKey(r.stage))).size, "stage")}.`;
  }
}

/** The notes the students file has on its rows (dates that are not dates, and so on), with the line, at most `max`. */
export function rowNotes(f: OldFile, max = 20): { lines: FileProblem[]; more: number } {
  const all: FileProblem[] = [...f.problems];
  if (f.kind === "students") for (const s of f.students) if (s.status === "current") for (const n of s.notes) all.push({ line: s.line, message: n });
  all.sort((a, b) => a.line - b.line);
  return { lines: all.slice(0, max), more: Math.max(0, all.length - max) };
}

// ---------------------------------------------------------------- matching stages to stops

/** The school's fare band a stage is, by its areas (or its name) holding the same places: one band, or null. */
export function bandForStage(stage: Pick<StageSummary, "key">, bands: readonly ApiFareBand[]): ApiFareBand | null {
  const hits = bands.filter((b) => (b.areas && stageKey(b.areas) === stage.key) || stageKey(b.name) === stage.key);
  return hits.length === 1 ? hits[0]! : null;
}

/** The stop to offer first for a stage: the only stop of the school in the stage's band. Several stops (or none) suggest nothing. */
export function suggestedStop(stage: Pick<StageSummary, "key">, bands: readonly ApiFareBand[], stops: readonly OldImportStop[]): OldImportStop | null {
  const band = bandForStage(stage, bands);
  if (!band) return null;
  const inBand = stops.filter((s) => s.fareBandId === band.id);
  return inBand.length === 1 ? inBand[0]! : null;
}

export function stopLabel(stop: OldImportStop, bandsById: ReadonlyMap<string, ApiFareBand>): string {
  const band = stop.fareBandId ? bandsById.get(stop.fareBandId) : undefined;
  return `${stop.routeName} · ${stop.stopName}${band ? ` (${band.name})` : stop.fareBandId ? "" : " (no fare band)"}`;
}

/** The price of a trip on a band in a term: the term's own price when it has one, else the usual one (null: the band has none for that trip). */
export function bandPrice(band: ApiFareBand, trip: "two_way" | "one_way", termId: string | null): number | null {
  const term = termId ? band.term_prices.find((p) => p.term_id === termId) : undefined;
  const own = term ? (trip === "two_way" ? term.two_way_minor : term.one_way_minor) : null;
  if (own != null) return own;
  return trip === "two_way" ? band.two_way_minor : band.one_way_minor;
}

/**
 * What the office should know about sending a stage's riders to a stop: the stop has no band (its riders cannot be billed), the band has no
 * one-way price for the stage's one-way riders, or the band's price is not what the old system charged. Empty when all is as before.
 * `bandsReadable` false: prices cannot be compared (the person may not read fare bands), said once.
 */
export function stopWarnings(
  stage: StageSummary,
  stop: OldImportStop,
  bandsById: ReadonlyMap<string, ApiFareBand>,
  termId: string | null,
  money: (cents: number) => string,
  bandsReadable = true,
): string[] {
  if (!stop.fareBandId) return ["This stop has no fare band, so its riders cannot be billed transport. Put it in a band (Transport prices) first."];
  if (!bandsReadable) return ["The prices cannot be compared: reading fare bands needs the Fees area."];
  const band = bandsById.get(stop.fareBandId);
  if (!band) return ["This stop's fare band is switched off, so its riders cannot be billed transport."];
  const out: string[] = [];
  for (const [trip, riders, words] of [["two_way", stage.twoWay, "two way"], ["one_way", stage.oneWay, "one way"]] as const) {
    if (riders === 0) continue;
    const now = bandPrice(band, trip, termId);
    if (now == null) {
      out.push(`${band.name} has no ${words} price, so ${plural(riders, `${words} rider`)} here cannot be billed.`);
      continue;
    }
    const before = stage.oldPriceCents[trip];
    if (before != null && before !== now) out.push(`${words[0]!.toUpperCase()}${words.slice(1)}: the old system charged ${money(before)}, ${band.name} charges ${money(now)}.`);
  }
  return out;
}

/** The route and stop names the Update learners import reads, for each stage matched to a stop. */
export function stageStopNames(chosen: ReadonlyMap<string, string>, stops: readonly OldImportStop[]): Map<string, { route: string; stop: string }> {
  const byId = new Map(stops.map((s) => [s.stopId, s]));
  const out = new Map<string, { route: string; stop: string }>();
  for (const [key, stopId] of chosen) {
    const s = byId.get(stopId);
    if (s) out.set(key, { route: s.routeName, stop: s.stopName });
  }
  return out;
}

// ---------------------------------------------------------------- what an import said, in the old file's terms

/** "Line 34 (ADM-0001-2026)": where a problem the API found in the file the page made is in the person's own file. */
export function sourceOf(csvLine: number, rows: readonly (GuardianRow | UpdateRow)[]): string {
  const r = rows[csvLine - 2];
  return r ? `Line ${r.line} (${r.admissionNo})` : `Row ${csvLine - 1}`;
}

// ---------------------------------------------------------------- 3. checking and saving the updates

/** One part of the update file (the API takes at most 1,000 rows and 2,000 changes a file) and what checking it found. */
export interface CheckedPart {
  rows: UpdateRow[];
  preview: LearnerUpdatesImportPreview;
}

const COUNT_KEYS = ["learners_changed", "unchanged_rows", "details_changed", "class_placed", "bus_set", "activities_added", "houses_allocated"] as const;
export type UpdateCounts = Record<(typeof COUNT_KEYS)[number], number>;

function addUp(list: readonly Partial<UpdateCounts>[]): UpdateCounts {
  const out = Object.fromEntries(COUNT_KEYS.map((k) => [k, 0])) as UpdateCounts;
  for (const c of list) for (const k of COUNT_KEYS) out[k] += c[k] ?? 0;
  return out;
}

export interface UpdatesChecked {
  rows: number;
  /** Rows with a problem: while there is one, nothing is saved. */
  errors: number;
  counts: UpdateCounts;
}

/** What checking every part found, added up. */
export function updatesChecked(parts: readonly CheckedPart[]): UpdatesChecked {
  return {
    rows: parts.reduce((n, p) => n + p.preview.row_count, 0),
    errors: parts.reduce((n, p) => n + p.preview.error_count, 0),
    counts: addUp(parts.map((p) => p.preview.summary)),
  };
}

/** Saving is on only when no part has a problem and something would change. */
export function canSaveUpdates(parts: readonly CheckedPart[] | null | undefined): boolean {
  if (!parts || parts.length === 0) return false;
  const c = updatesChecked(parts);
  return c.errors === 0 && c.counts.learners_changed > 0;
}

export function updatesReadyLine(c: UpdatesChecked): string {
  if (c.errors > 0) {
    return `${plural(c.errors, "row has a problem", "rows have a problem")}: nothing is saved until ${c.errors === 1 ? "it is" : "they are"} fixed or left out.`;
  }
  if (c.counts.learners_changed === 0) return "Nothing to change: the school already has all of it.";
  return `Ready to save: ${plural(c.counts.learners_changed, "learner")} to change.`;
}

/** What saving would change (or changed), in plain words. */
export function updateCountLines(c: UpdateCounts): string[] {
  const lines: string[] = [];
  if (c.bus_set > 0) lines.push(`${plural(c.bus_set, "learner")} put on their bus stop.`);
  if (c.activities_added > 0) lines.push(`${plural(c.activities_added, "activity membership")} added.`);
  if (c.details_changed > 0) lines.push(`Religion or date of birth filled in for ${plural(c.details_changed, "learner")}.`);
  if (c.unchanged_rows > 0) lines.push(`${plural(c.unchanged_rows, "learner is", "learners are")} already as the files say and left as they are.`);
  return lines;
}

/** The problems the check found, each placed in the person's own file, and the learners they are about (to leave out). */
export function updateProblems(parts: readonly CheckedPart[]): { lines: string[]; admissionNos: string[]; more: number } {
  const lines: string[] = [];
  const admissionNos = new Set<string>();
  let more = 0;
  for (const p of parts) {
    const listed = new Set<number>();
    for (const e of p.preview.errors) {
      lines.push(`${sourceOf(e.line, p.rows)}: ${e.message}`);
      listed.add(e.line);
      const r = p.rows[e.line - 2];
      if (r) admissionNos.add(r.admissionNo);
    }
    more += Math.max(0, p.preview.error_count - listed.size);
  }
  return { lines, admissionNos: [...admissionNos], more };
}

/**
 * The notices (things worth knowing that stop nothing), placed in the person's own file; a notice about the whole file once. `more`: how many
 * are not shown; `truncated`: the API itself listed only the first ones.
 */
export function updateNotices(parts: readonly CheckedPart[], max = 20): { lines: string[]; more: number; truncated: boolean } {
  const all: string[] = [];
  const seen = new Set<string>();
  let truncated = false;
  for (const p of parts) {
    truncated ||= p.preview.notices_truncated;
    for (const n of p.preview.notices) {
      const text = n.line === 0 ? n.message : `${sourceOf(n.line, p.rows)}: ${n.message}`;
      if (seen.has(text)) continue;
      seen.add(text);
      all.push(text);
    }
  }
  return { lines: all.slice(0, max), more: Math.max(0, all.length - max), truncated };
}

/** The toast after saving: what the parts saved changed. */
export function updatesSavedLine(results: readonly LearnerUpdatesImportResult[]): string {
  const c = addUp(results);
  const bits = [
    c.bus_set > 0 ? `${plural(c.bus_set, "learner")} put on the bus` : null,
    c.activities_added > 0 ? `${plural(c.activities_added, "activity membership")} added` : null,
    c.details_changed > 0 ? `religion or date of birth filled in for ${plural(c.details_changed, "learner")}` : null,
  ].filter((b): b is string => b !== null);
  return bits.length > 0 ? `Saved: ${bits.join(", ")}.` : "Saved: nothing needed changing.";
}

// ---------------------------------------------------------------- older balances

export interface BalancesReady {
  /** Learners to charge now. */
  send: BalanceItem[];
  totalCents: number;
  /** Charged before (a live charge with the page's reason in the term): never again. */
  already: BalanceItem[];
  /** No invoice in a term that is not over: they wait for the term's bill (else the billing run would skip them). */
  waitForBill: BalanceItem[];
}

/**
 * Who of `step` may be charged in `term` now. A learner with no invoice in a term that may still be billed waits: the arrears import would
 * make an invoice holding only the balance, and the billing run skips a learner who already has an invoice in the term, so their term's fees
 * would never be billed. Only a term that has ended and is not the school's current term (it will not be billed again) may get that invoice
 * from the import: the opening balance then sits in the last old term. The current term counts as open whatever its dates say.
 */
export function balancesReady(
  step: Pick<BalancesStep, "items">,
  check: OldBalanceCheck,
  idByAdmission: ReadonlyMap<string, string>,
  term: Pick<OldImportTerm, "endsOn" | "isCurrent">,
  today: string,
): BalancesReady {
  const ended = term.endsOn < today && !term.isCurrent;
  const out: BalancesReady = { send: [], totalCents: 0, already: [], waitForBill: [] };
  for (const item of step.items) {
    const id = idByAdmission.get(item.admissionNo.trim().toLowerCase());
    if (id && check.alreadyBroughtIn.has(id)) out.already.push(item);
    else if (!ended && (!id || !check.invoiced.has(id))) out.waitForBill.push(item);
    else out.send.push(item);
  }
  out.totalCents = out.send.reduce((sum, i) => sum + i.cents, 0);
  return out;
}

export function termLabel(t: OldImportTerm): string {
  const year = t.yearLabel && !t.label.includes(t.yearLabel) ? `, ${t.yearLabel}` : "";
  return `${t.label}${year}${t.isCurrent ? " (current)" : ""}`;
}

/** The term to offer first: the current one, else the most recent that has started, else the first listed. */
export function defaultTerm(terms: readonly OldImportTerm[], today: string): OldImportTerm | null {
  return terms.find((t) => t.isCurrent) ?? terms.find((t) => t.startsOn <= today) ?? terms[0] ?? null;
}
