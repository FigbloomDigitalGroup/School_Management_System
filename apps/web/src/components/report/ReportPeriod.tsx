import { useMemo, useState } from "react";
import { listAcademicTerms, listAcademicYears } from "@figbloom/shared";
import { useQuery } from "../../lib/queryCache";
import { pickTerm, pickYear, sortTerms, sortYears } from "../../screens/admin/FeePeriodPick";

type Year = Awaited<ReturnType<typeof listAcademicYears>>[number];
type Term = Awaited<ReturnType<typeof listAcademicTerms>>[number];

export interface ReportPeriod {
  years: Year[];
  year: Year | null;
  terms: Term[];
  term: Term | null;
  setYearId: (id: string) => void;
  setTermId: (id: string) => void;
  /** True while the years, or the terms of the year shown, are still loading. */
  loading: boolean;
  error: Error | null;
  retry: () => void;
}

/**
 * Which academic year and term a report is about: the one picked, else the school's current one, else the newest year / first term (the same rule
 * as the fee reports, FeePeriodPick). `scope` names the report so two reports do not share a cache entry.
 */
export function useReportPeriod(tenantId: string, scope: string): ReportPeriod {
  const key = (...parts: string[]) => [tenantId, scope, ...parts].join(":");
  const yearsQ = useQuery(key("years"), () => listAcademicYears(tenantId), { staleTime: 60_000 });
  const [pickedYearId, setPickedYearId] = useState<string | null>(null);
  const [pickedTermId, setPickedTermId] = useState<string | null>(null);
  const years = useMemo(() => sortYears(yearsQ.data ?? []), [yearsQ.data]);
  const year = pickYear(years, pickedYearId);
  const termsQ = useQuery(year ? key("terms", year.id) : null, () => listAcademicTerms(tenantId, year!.id), { staleTime: 60_000 });
  const terms = useMemo(() => sortTerms(termsQ.data ?? []), [termsQ.data]);
  const term = pickTerm(terms, pickedTermId);
  return {
    years, year, terms, term,
    setYearId: (id) => { setPickedYearId(id); setPickedTermId(null); },
    setTermId: setPickedTermId,
    loading: yearsQ.loading || (year !== null && termsQ.loading),
    error: yearsQ.error ?? termsQ.error ?? null,
    retry: () => { yearsQ.retry(); termsQ.retry(); },
  };
}

const SELECT = "rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]";

/** The year and term choices of a report (the year choice only when the school has more than one year). */
export function ReportPeriodPicker({ period }: { period: ReportPeriod }) {
  const { years, year, terms, term } = period;
  if (year === null) return null;
  return (
    <>
      {years.length > 1 && (
        <label className="flex items-center gap-2 text-[12.5px]">
          <span className="font-semibold">Academic year</span>
          <select value={year.id} onChange={(e) => period.setYearId(e.target.value)} className={SELECT}>
            {years.map((y) => <option key={y.id} value={y.id}>{y.label}{y.is_current ? " (current)" : ""}</option>)}
          </select>
        </label>
      )}
      {terms.length > 0 && (
        <label className="flex items-center gap-2 text-[12.5px]">
          <span className="font-semibold">Term</span>
          <select value={term?.id ?? ""} onChange={(e) => period.setTermId(e.target.value)} className={SELECT}>
            {terms.map((t) => <option key={t.id} value={t.id}>{t.label}{t.is_current ? " (current)" : ""}</option>)}
          </select>
        </label>
      )}
    </>
  );
}
