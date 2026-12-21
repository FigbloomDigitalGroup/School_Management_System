import { parseShillings, type ApiFareBand, type ApiTransportStop, type BandTermPrice, type NewFareBand } from "@figbloom/shared";
import { MAX_AMOUNT_MINOR } from "./FeeStructureView";

/**
 * The logic of the Transport prices screen (TransportPrices.tsx), kept free of React so it can be tested on its own: the fare band form, the
 * stops grouped by band, the selection a bulk assignment sends, and the words about riders who cannot be priced. Amounts are minor units
 * (cents); what a person types is whole shillings (`parseShillings`). The price of a rider is never worked out here: the server prices every
 * rider (billing, its preview and the transport report share one rule), so this file only lists, groups and words what the server holds.
 * docs/handoffs/FEE-STRUCTURE-DESIGN.md, slice 2.
 */

/** Said on the screen, once: what a rider with no price does to billing. */
export const BLOCKS_BILLING_NOTE =
  "A rider with no priced stop blocks billing. Billing a term is refused, with the riders named, until every rider can be priced: each rider needs a stop, "
  + "the stop needs a fare band, and a one-way rider needs a band that has a one-way price.";

export const PRICE_CHANGE_NOTE = "A new price applies to the next billing run. Invoices already written keep the amount they were billed.";

/** Said once above a band's term prices: what a blank box means. */
export const TERM_PRICES_NOTE =
  "Leave a box empty to charge the usual price above in that term. A price typed here replaces the usual price for that term only, for that way of travelling.";

export const MAX_BAND_NAME = 80;
export const MAX_BAND_AREAS = 1000;

// ---------------------------------------------------------------- why a rider cannot be priced

const FIX_HINTS: Record<string, string> = {
  transport_rider_no_stop: "Put these riders on a stop (Fleet, the route's riders), then bill again.",
  transport_stop_no_band: "Put the stop in a fare band (Fees, Fee structure, Transport prices), then bill again.",
  transport_band_inactive: "Switch the band back on, or move its stops to another band (Fees, Fee structure, Transport prices).",
  transport_no_one_way_price: "Give the band a one-way price (Fees, Fee structure, Transport prices), or make these riders two way (Fleet).",
};

/** The office's next step for one of the server's transport problem codes, or null for any other code (a code this screen does not know is left to the server's own sentence). */
export function transportProblemHint(code: string): string | null {
  return FIX_HINTS[code] ?? null;
}

// ---------------------------------------------------------------- the fare band form

/** What is typed in one term's two price boxes; a blank box is the band's usual price. */
export interface TermPriceForm {
  twoWay: string;
  oneWay: string;
}

export interface BandForm {
  name: string;
  areas: string;
  /** The usual price: whole shillings as typed; required. */
  twoWay: string;
  /** The usual one-way price: whole shillings as typed; blank means the band has no one-way price. */
  oneWay: string;
  /** By term id: the price that term charges instead of the usual one. Absent (or a term not in it) is the usual price. */
  termPrices?: Record<string, TermPriceForm>;
}

export type BandFormField = "name" | "areas" | "twoWay" | "oneWay";
export type BandFormErrors = Partial<Record<BandFormField, string>> & {
  /** By term id: what is wrong in that term's boxes. */
  terms?: Record<string, Partial<Record<"twoWay" | "oneWay", string>>>;
};

export const emptyBandForm = (): BandForm => ({ name: "", areas: "", twoWay: "", oneWay: "" });

const shillings = (cents: number | null): string => (cents === null ? "" : String(cents / 100));

export function formFromBand(band: Pick<ApiFareBand, "name" | "areas" | "two_way_minor" | "one_way_minor"> & Partial<Pick<ApiFareBand, "term_prices">>): BandForm {
  const form: BandForm = {
    name: band.name,
    areas: band.areas,
    twoWay: String(band.two_way_minor / 100),
    oneWay: band.one_way_minor === null ? "" : String(band.one_way_minor / 100),
  };
  const terms = band.term_prices ?? [];
  if (terms.length > 0) form.termPrices = Object.fromEntries(terms.map((t) => [t.term_id, { twoWay: shillings(t.two_way_minor), oneWay: shillings(t.one_way_minor) }]));
  return form;
}

/** What one term's boxes hold in the form (empty boxes for a term that has nothing typed). */
export const termPriceOf = (form: Pick<BandForm, "termPrices">, termId: string): TermPriceForm => form.termPrices?.[termId] ?? { twoWay: "", oneWay: "" };

/** The form with one term's box changed. */
export function withTermPrice(form: BandForm, termId: string, patch: Partial<TermPriceForm>): BandForm {
  return { ...form, termPrices: { ...form.termPrices, [termId]: { ...termPriceOf(form, termId), ...patch } } };
}

/** A band's name as it can be saved, or why not (the API also refuses two bands with the same name, ignoring case, switched-off ones included). */
export function checkBandName(name: string, bands: readonly Pick<ApiFareBand, "id" | "name">[], ownId?: string): { ok: true; name: string } | { ok: false; message: string } {
  const trimmed = name.trim();
  if (trimmed.length === 0) return { ok: false, message: "Give the fare band a name, for example Zone A." };
  if (trimmed.length > MAX_BAND_NAME) return { ok: false, message: `Keep the name to ${MAX_BAND_NAME} characters.` };
  if (bands.some((b) => b.id !== ownId && b.name.trim().toLowerCase() === trimmed.toLowerCase())) return { ok: false, message: "There is already a fare band with that name." };
  return { ok: true, name: trimmed };
}

/** A typed price in cents: more than 0, whole shillings, not too large. `blankOk` lets an empty box mean "no price" (null). */
function readPrice(text: string, blankOk: boolean): { ok: true; cents: number | null } | { ok: false; message: string } {
  if (text.trim() === "") return blankOk ? { ok: true, cents: null } : { ok: false, message: "Enter the price in whole shillings." };
  const parsed = parseShillings(text);
  if (!parsed.ok) return { ok: false, message: parsed.message };
  if (parsed.cents <= 0) return { ok: false, message: "The price must be more than 0." };
  if (parsed.cents > MAX_AMOUNT_MINOR) return { ok: false, message: "That price is too large." };
  return { ok: true, cents: parsed.cents };
}

/** One term's prices as typed, in cents; null is the usual price. */
type ReadTerm = { termId: string; twoWayCents: number | null; oneWayCents: number | null };

function readBand(form: BandForm, bands: readonly Pick<ApiFareBand, "id" | "name">[], ownId?: string):
  { ok: true; name: string; areas: string; twoWayCents: number; oneWayCents: number | null; terms: ReadTerm[] } | { ok: false; errors: BandFormErrors } {
  const errors: BandFormErrors = {};
  const name = checkBandName(form.name, bands, ownId);
  if (!name.ok) errors.name = name.message;
  const areas = form.areas.trim();
  if (areas.length > MAX_BAND_AREAS) errors.areas = `Keep the areas to ${MAX_BAND_AREAS} characters.`;
  const two = readPrice(form.twoWay, false);
  if (!two.ok) errors.twoWay = two.message;
  const one = readPrice(form.oneWay, true);
  if (!one.ok) errors.oneWay = one.message;
  const terms: ReadTerm[] = [];
  for (const [termId, t] of Object.entries(form.termPrices ?? {})) {
    const termTwo = readPrice(t.twoWay, true);
    const termOne = readPrice(t.oneWay, true);
    if (!termTwo.ok || !termOne.ok) {
      errors.terms = { ...errors.terms, [termId]: { ...(termTwo.ok ? {} : { twoWay: termTwo.message }), ...(termOne.ok ? {} : { oneWay: termOne.message }) } };
    } else {
      terms.push({ termId, twoWayCents: termTwo.cents, oneWayCents: termOne.cents });
    }
  }
  if (!name.ok || !two.ok || !one.ok || Object.keys(errors).length > 0) return { ok: false, errors };
  return { ok: true, name: name.name, areas, twoWayCents: two.cents!, oneWayCents: one.cents, terms };
}

export type NewBandResult = { ok: true; input: NewFareBand } | { ok: false; errors: BandFormErrors };

/** A new fare band, ready to send (`apiCreateFareBand`). A blank one-way price is left out: the band then has none. A term with both boxes blank is left out: it charges the usual price. */
export function newBandInput(form: BandForm, bands: readonly Pick<ApiFareBand, "id" | "name">[]): NewBandResult {
  const read = readBand(form, bands);
  if (!read.ok) return read;
  return {
    ok: true,
    input: {
      name: read.name,
      twoWayCents: read.twoWayCents,
      ...(read.areas === "" ? {} : { areas: read.areas }),
      ...(read.oneWayCents === null ? {} : { oneWayCents: read.oneWayCents }),
      ...(read.terms.some((t) => t.twoWayCents !== null || t.oneWayCents !== null)
        ? { termPrices: read.terms.filter((t) => t.twoWayCents !== null || t.oneWayCents !== null) satisfies BandTermPrice[] }
        : {}),
    },
  };
}

export type BandChangeResult = { ok: true; change: Partial<NewFareBand> | null } | { ok: false; errors: BandFormErrors };

/**
 * What to send to change a band: only what differs (`change: null` when nothing does, so no call is made). A one-way price that was set and
 * is now blank is sent as null, which removes it. A term whose boxes differ from what the band holds is sent whole (a term emptied goes back
 * to the usual prices); a term that is the same is left out.
 */
export function bandChange(
  original: Pick<ApiFareBand, "id" | "name" | "areas" | "two_way_minor" | "one_way_minor"> & Partial<Pick<ApiFareBand, "term_prices">>,
  form: BandForm,
  bands: readonly Pick<ApiFareBand, "id" | "name">[],
): BandChangeResult {
  const read = readBand(form, bands, original.id);
  if (!read.ok) return read;
  const change: Partial<NewFareBand> = {};
  if (read.name !== original.name) change.name = read.name;
  if (read.areas !== original.areas) change.areas = read.areas;
  if (read.twoWayCents !== original.two_way_minor) change.twoWayCents = read.twoWayCents;
  if (read.oneWayCents !== original.one_way_minor) change.oneWayCents = read.oneWayCents;
  const held = new Map((original.term_prices ?? []).map((t) => [t.term_id, t]));
  const termChanges = read.terms.filter((t) => {
    const was = held.get(t.termId);
    return (was?.two_way_minor ?? null) !== t.twoWayCents || (was?.one_way_minor ?? null) !== t.oneWayCents;
  });
  if (termChanges.length > 0) change.termPrices = termChanges;
  return { ok: true, change: Object.keys(change).length === 0 ? null : change };
}

// ---------------------------------------------------------------- how a band is shown

/** "Two way KES 5,000 · One way KES 3,000", or "... · no one-way price". */
export function priceLine(band: Pick<ApiFareBand, "two_way_minor" | "one_way_minor">, money: (cents: number) => string): string {
  return `Two way ${money(band.two_way_minor)} · ${band.one_way_minor === null ? "no one-way price" : `One way ${money(band.one_way_minor)}`}`;
}

/**
 * The terms whose price differs from the usual one, one short line each, for the band's row: "Term 2 · 2027: two way KES 3,800". A price
 * that is the usual one is not named, and a year already in the term's own label is not repeated.
 */
export function termPriceLines(band: Partial<Pick<ApiFareBand, "term_prices">>, money: (cents: number) => string): string[] {
  return (band.term_prices ?? []).map((t) => {
    const parts = [t.two_way_minor === null ? null : `two way ${money(t.two_way_minor)}`, t.one_way_minor === null ? null : `one way ${money(t.one_way_minor)}`].filter((p) => p !== null);
    // a term the school already labelled with its year ("Term 3, 2026") is not given the year again
    const name = t.term_label.includes(t.academic_year_label) ? t.term_label : `${t.term_label} · ${t.academic_year_label}`;
    return `${name}: ${parts.join(" · ")}`;
  });
}

/** A band in a picker: its name and its prices, so nobody picks blind. */
export function bandOptionLabel(band: Pick<ApiFareBand, "name" | "two_way_minor" | "one_way_minor" | "active">, money: (cents: number) => string): string {
  return `${band.name}${band.active ? "" : " (switched off)"}: ${priceLine(band, money)}`;
}

/** Switched-on bands first, then the cheapest two-way price, then by name. */
export function sortBands<B extends Pick<ApiFareBand, "id" | "name" | "active" | "two_way_minor">>(bands: readonly B[]): B[] {
  return [...bands].sort((a, b) => Number(b.active) - Number(a.active) || a.two_way_minor - b.two_way_minor || a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id));
}

// ---------------------------------------------------------------- stops grouped by band

export interface StopEntry {
  /** Unique across routes: a stop belongs to one route. */
  key: string;
  routeId: string;
  routeName: string;
  stopId: string;
  name: string;
  sequence: number;
  bandId: string | null;
}

/** Every stop of every route, by route name and then stop order. */
export function stopEntries(routes: readonly { id: string; name: string }[], stopsByRoute: ReadonlyMap<string, readonly ApiTransportStop[]>): StopEntry[] {
  return [...routes]
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.id.localeCompare(b.id))
    .flatMap((r) => [...(stopsByRoute.get(r.id) ?? [])]
      .sort((a, b) => a.sequence - b.sequence)
      .map((s): StopEntry => ({ key: `${r.id}:${s.id}`, routeId: r.id, routeName: r.name, stopId: s.id, name: s.name, sequence: s.sequence, bandId: s.fare_band_id })));
}

export interface StopGroup {
  /** "none" for the stops with no band, else the band's id. */
  key: string;
  bandId: string | null;
  title: string;
  /** `none`: no band yet (shown first); `band`: a switched-on band; `off`: a switched-off band that stops still use (billing refuses its riders); `unknown`: a band the lists did not carry. */
  kind: "none" | "band" | "off" | "unknown";
  stops: StopEntry[];
}

/**
 * The stops grouped as the screen shows them: the stops with no band on top (they are what blocks billing), then one group per band that has
 * stops, in the order of `sortBands`. A stop in a band the lists did not carry (read between two calls) is kept in its own group, not dropped.
 */
export function groupStops(entries: readonly StopEntry[], bands: readonly Pick<ApiFareBand, "id" | "name" | "active" | "two_way_minor">[]): StopGroup[] {
  const groups: StopGroup[] = [];
  const none = entries.filter((e) => e.bandId === null);
  if (none.length > 0) groups.push({ key: "none", bandId: null, title: "No band yet", kind: "none", stops: none });
  const known = new Set(bands.map((b) => b.id));
  for (const b of sortBands(bands)) {
    const stops = entries.filter((e) => e.bandId === b.id);
    if (stops.length > 0) groups.push({ key: b.id, bandId: b.id, title: b.name, kind: b.active ? "band" : "off", stops });
  }
  const strays = entries.filter((e) => e.bandId !== null && !known.has(e.bandId));
  for (const id of [...new Set(strays.map((e) => e.bandId!))]) {
    groups.push({ key: id, bandId: id, title: "A band not in the list", kind: "unknown", stops: strays.filter((e) => e.bandId === id) });
  }
  return groups;
}

/** How many stops have no band. */
export const stopsWithoutBand = (entries: readonly Pick<StopEntry, "bandId">[]): number => entries.filter((e) => e.bandId === null).length;

// ---------------------------------------------------------------- bulk assignment

export interface RouteAssignment {
  routeId: string;
  routeName: string;
  changes: { stopId: string; bandId: string | null }[];
}

/**
 * What a bulk assignment sends: the selected stops, per route (the API's stop editor works on one route at a time), each to `bandId` (null
 * takes them out of their band). A selected stop already in that band is left out: nothing to change there.
 */
export function assignmentPlan(entries: readonly StopEntry[], selected: ReadonlySet<string>, bandId: string | null): RouteAssignment[] {
  const byRoute = new Map<string, RouteAssignment>();
  for (const e of entries) {
    if (!selected.has(e.key) || e.bandId === bandId) continue;
    const plan = byRoute.get(e.routeId) ?? { routeId: e.routeId, routeName: e.routeName, changes: [] };
    plan.changes.push({ stopId: e.stopId, bandId });
    byRoute.set(e.routeId, plan);
  }
  return [...byRoute.values()];
}

export interface RouteAssignmentResult { routeName: string; count: number; error: string | null }

/** The sentence after a bulk assignment. Routes that failed are named with the server's own reason; the others were saved. */
export function assignmentMessage(results: readonly RouteAssignmentResult[], bandName: string | null): { tone: "ok" | "error"; text: string } {
  const saved = results.filter((r) => r.error === null).reduce((n, r) => n + r.count, 0);
  const failed = results.filter((r) => r.error !== null);
  const target = bandName === null ? "taken out of their band" : `put in ${bandName}`;
  const done = saved === 0 ? "" : `${saved} stop${saved === 1 ? "" : "s"} ${target}.`;
  if (failed.length === 0) return { tone: "ok", text: done || "Nothing to change: the stops are already there." };
  const why = failed.map((r) => `${r.routeName}: ${r.error}`).join(" ");
  return { tone: "error", text: `${done}${done ? " " : ""}Not saved: ${why}` };
}

/** Selecting or clearing a whole group at once. */
export function toggleGroup(selected: ReadonlySet<string>, group: Pick<StopGroup, "stops">, on: boolean): Set<string> {
  const next = new Set(selected);
  for (const s of group.stops) {
    if (on) next.add(s.key);
    else next.delete(s.key);
  }
  return next;
}

// ---------------------------------------------------------------- a band on one stop (the Fleet stop editor)

/** The choices of a stop's band picker: no band, every switched-on band with its prices, and the stop's own band even when it has been switched off. */
export function bandPickerOptions(
  bands: readonly Pick<ApiFareBand, "id" | "name" | "active" | "two_way_minor" | "one_way_minor">[],
  currentId: string,
  money: (cents: number) => string,
): { value: string; label: string }[] {
  return [
    { value: "", label: "No band (riders here cannot be billed transport)" },
    ...sortBands(bands)
      .filter((b) => b.active || b.id === currentId)
      .map((b) => ({ value: b.id, label: bandOptionLabel(b, money) })),
  ];
}

/**
 * What a stop row sends for its band in the route's whole-list save: `undefined` (left out, so the stop keeps its band) when the person did
 * not touch the picker, the band's id when they picked one, null when they chose "No band". `was` is the band the row was loaded with
 * ("" for none, and for a new row).
 */
export function bandToSend(row: { band: string; was: string }): string | null | undefined {
  if (row.band === row.was) return undefined;
  return row.band === "" ? null : row.band;
}
