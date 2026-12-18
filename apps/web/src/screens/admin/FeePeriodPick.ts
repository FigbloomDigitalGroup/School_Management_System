/**
 * Which academic year and which term a fee screen opens on (Fee structure report, Optional fees): the one the person picked, else the
 * school's current one, else the newest year / the first term. Pure, so the rule is tested and the screens stay short.
 */

export interface PickableYear { id: string; starts_on: string; is_current: boolean }
export interface PickableTerm { id: string; index: number; starts_on: string; is_current: boolean }

/** Newest year first. */
export function sortYears<Y extends PickableYear>(years: readonly Y[]): Y[] {
  return [...years].sort((a, b) => b.starts_on.localeCompare(a.starts_on) || a.id.localeCompare(b.id));
}

/** A year's terms in order. */
export function sortTerms<T extends PickableTerm>(terms: readonly T[]): T[] {
  return [...terms].sort((a, b) => a.index - b.index || a.starts_on.localeCompare(b.starts_on) || a.id.localeCompare(b.id));
}

/** The year shown: the picked one (when it still exists), else the current year, else the newest. Null when the school has no year. */
export function pickYear<Y extends PickableYear>(years: readonly Y[], pickedId: string | null): Y | null {
  const sorted = sortYears(years);
  return sorted.find((y) => y.id === pickedId) ?? sorted.find((y) => y.is_current) ?? sorted[0] ?? null;
}

/** The term shown: the picked one (when it is in this year), else the current term, else the first. Null when the year has no term. */
export function pickTerm<T extends PickableTerm>(terms: readonly T[], pickedId: string | null): T | null {
  const sorted = sortTerms(terms);
  return sorted.find((t) => t.id === pickedId) ?? sorted.find((t) => t.is_current) ?? sorted[0] ?? null;
}
