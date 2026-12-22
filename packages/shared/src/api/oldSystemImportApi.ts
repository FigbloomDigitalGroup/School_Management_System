import { apiFetchActivities } from "./activitiesApi";
import { apiClient } from "./client";
import { isApiError, userMessage } from "./errors";
import { apiListRoutes } from "./fleetApi";
import { listInvoicesForTerm } from "./feesApi";
import { listLearners, readableApiError } from "./peopleApi";
import { chunk, settlePool } from "./pool";
import { apiListFareBands, apiListStopsWithBands, type ApiFareBand } from "./transportPricesApi";
import { currentAcademicYear, listAcademicTerms, listAcademicYears, listClasses } from "./setupApi";

/**
 * What the "Import from the old system" page (apps/web, docs/OLD-SYSTEM-IMPORT.md) reads from the school before it works out what the old
 * system's files would add, and the one write it makes that no other screen makes in this form: the learners' older balances, as charges
 * that carry one reason, so the same file never charges a learner twice. Learners, guardians, bus and activities go through the imports
 * Figbloom already has (peopleApi's learner and guardian imports, the Update learners import).
 *
 * A part of the school this person may not read (activities without the Activities area, fare bands without the Fees area, terms) comes
 * back empty, with `readable` saying so, instead of failing the page: the step that needs it says it cannot be done.
 */

export interface OldImportLearner {
  id: string;
  admissionNo: string;
  religion: string | null;
  dateOfBirth: string | null;
}

export interface OldImportStop {
  routeId: string;
  routeName: string;
  stopId: string;
  stopName: string;
  sequence: number;
  fareBandId: string | null;
}

export interface OldImportTerm {
  id: string;
  label: string;
  yearLabel: string;
  startsOn: string;
  endsOn: string;
  isCurrent: boolean;
}

export interface OldImportContext {
  learners: OldImportLearner[];
  /** This academic year's classes. */
  classes: { id: string; name: string }[];
  yearLabel: string | null;
  activityNames: string[];
  /** Every active route's stops (with no position too), route by route in stop order. */
  stops: OldImportStop[];
  fareBands: ApiFareBand[];
  terms: OldImportTerm[];
  readable: { activities: boolean; transport: boolean; fareBands: boolean; terms: boolean };
}

async function orForbidden<T>(read: () => Promise<T>, fallback: T): Promise<[T, boolean]> {
  try {
    return [await read(), true];
  } catch (err) {
    if (isApiError(err) && err.code === "forbidden") return [fallback, false];
    throw err;
  }
}

/** Everything the page compares the files with. The learners (and classes) must be readable; the rest is read when it may be. */
export async function apiFetchOldImportContext(tenantId: string): Promise<OldImportContext> {
  try {
    const year = await currentAcademicYear(tenantId);
    const [learners, classes, [activities, activitiesOk], [routes, transportOk], [fareBands, bandsOk], [terms, termsOk]] = await Promise.all([
      listLearners(tenantId, true),
      year ? listClasses(tenantId, year.id) : Promise.resolve([]),
      orForbidden(() => apiFetchActivities(tenantId, { patrons: false }), []),
      orForbidden(() => apiListRoutes(tenantId), []),
      orForbidden(() => apiListFareBands(tenantId, true), [] as ApiFareBand[]),
      orForbidden(async () => {
        const [ys, ts] = await Promise.all([listAcademicYears(tenantId), listAcademicTerms(tenantId)]);
        const yearOf = new Map(ys.map((y) => [y.id, y.label]));
        return ts.map((t): OldImportTerm => ({
          id: t.id, label: t.label, yearLabel: yearOf.get(t.academic_year_id) ?? "", startsOn: t.starts_on, endsOn: t.ends_on, isCurrent: t.is_current,
        }));
      }, [] as OldImportTerm[]),
    ]);
    const activeRoutes = routes.filter((r) => r.active);
    const stopLists = await settlePool(activeRoutes, 4, (r) => apiListStopsWithBands(r.id, tenantId));
    const failed = stopLists.find((s) => !s.ok);
    if (failed && !failed.ok) throw failed.error;
    const stops = stopLists.flatMap((res, i) =>
      res.ok
        ? res.value.map((s): OldImportStop => ({
            routeId: activeRoutes[i]!.id, routeName: activeRoutes[i]!.name, stopId: s.id, stopName: s.name, sequence: s.sequence, fareBandId: s.fare_band_id,
          }))
        : [],
    );
    return {
      learners: learners.map((l) => ({ id: l.id, admissionNo: l.admission_no, religion: l.religion ?? null, dateOfBirth: l.date_of_birth })),
      classes: classes.map((c) => ({ id: c.id, name: c.name })),
      yearLabel: year?.label ?? null,
      activityNames: activities.map((a) => a.name),
      stops,
      fareBands,
      terms: terms.sort((a, b) => b.startsOn.localeCompare(a.startsOn)),
      readable: { activities: activitiesOk, transport: transportOk, fareBands: bandsOk, terms: termsOk },
    };
  } catch (err) {
    throw readableApiError(err);
  }
}

export interface OldBalanceCheck {
  /** Learners with a live invoice in the term (ids). */
  invoiced: Set<string>;
  /** Learners who already have a live charge with the reason in the term (ids): brought in before, never again. */
  alreadyBroughtIn: Set<string>;
}

/** Who has an invoice in the term, and who already carries a live charge with `reason` there (the invoices with charges are read one by one). */
export async function apiCheckOldBalances(tenantId: string, termId: string, reason: string): Promise<OldBalanceCheck> {
  try {
    const invoices = await listInvoicesForTerm(tenantId, termId);
    const invoiced = new Set(invoices.map((i) => i.learner_id));
    const withCharges = invoices.filter((i) => i.charges_minor > 0);
    const details = await settlePool(withCharges, 4, (i) =>
      apiClient().get("/v1/tenants/{tenantId}/finance/invoices/{invoiceId}", { path: { tenantId, invoiceId: i.id }, tenantId }));
    const failed = details.find((d) => !d.ok);
    if (failed && !failed.ok) throw failed.error;
    const alreadyBroughtIn = new Set<string>();
    details.forEach((d, i) => {
      if (d.ok && d.value.charges.some((c) => !c.voided_at && c.reason.trim() === reason)) alreadyBroughtIn.add(withCharges[i]!.learner_id);
    });
    return { invoiced, alreadyBroughtIn };
  } catch (err) {
    throw readableApiError(err);
  }
}

/** The arrears import takes at most this many learners in one call. */
export const OLD_BALANCES_PER_CALL = 200;

export interface OldBalancesResult {
  imported: number;
  totalCents: number;
  /** Learners the API did not charge, with its reason (e.g. not an active learner). */
  skipped: { admissionNo: string; reason: string }[];
}

/**
 * Charges each learner their older balance in the term, `reason` on every charge (Fees > Import arrears, `POST .../finance/arrears/import`,
 * which adds the charge to the learner's invoice for the term or makes one). Sent 200 at a time; when a later call fails the error says how
 * many were charged before it, and checking again (apiCheckOldBalances) leaves those out. Needs the Fees area's administer right and a
 * recent sign-in (the client asks for the password when the API says so).
 */
export async function apiImportOldBalances(
  tenantId: string,
  input: { termId: string; dueOn: string; reason: string; items: { admissionNo: string; cents: number }[] },
): Promise<OldBalancesResult> {
  const out: OldBalancesResult = { imported: 0, totalCents: 0, skipped: [] };
  for (const batch of chunk(input.items, OLD_BALANCES_PER_CALL)) {
    try {
      const r = await apiClient().post("/v1/tenants/{tenantId}/finance/arrears/import", {
        path: { tenantId },
        body: { term_id: input.termId, due_on: input.dueOn, reason: input.reason, items: batch.map((i) => ({ admission_no: i.admissionNo, amount_minor: i.cents })) },
        tenantId,
      });
      out.imported += r.imported;
      out.totalCents += r.total_minor;
      for (const s of r.skipped_items) out.skipped.push({ admissionNo: batch[s.index]?.admissionNo ?? s.reference, reason: s.reason });
    } catch (err) {
      if (out.imported === 0) throw readableApiError(err);
      throw new Error(`${out.imported} balance${out.imported === 1 ? " was" : "s were"} brought in before this stopped: ${userMessage(readableApiError(err))} Check again to bring in the rest.`);
    }
  }
  return out;
}
