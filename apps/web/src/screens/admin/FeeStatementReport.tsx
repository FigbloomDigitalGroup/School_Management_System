import { useEffect, useMemo, useState } from "react";
import { useLocation } from "react-router-dom";
import { MIN_SEARCH_LENGTH, learnerLine, searchLearners, searchText, type FoundLearner } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { ReportActions } from "../../components/report/ReportActions";
import { ReportTable } from "../../components/report/ReportTable";
import { Button } from "../../components/ui/Button";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { feeStatementSpec, statementTotals } from "./FeeStatementReportView";
import { balanceText, countOf } from "./financeReportText";
import { fetchLearnerStatement } from "./financeReportData";
import { useReportsBack } from "../../components/report/reportsBack";

const key = (tenantId: string, ...parts: string[]) => [tenantId, "fee-statement", ...parts].join(":");

/** The text once it has stood still for `ms`: a search is sent when the person pauses, not on every key. */
function useSettled(value: string, ms: number): string {
  const [settled, setSettled] = useState(value);
  useEffect(() => {
    const t = setTimeout(() => setSettled(value), ms);
    return () => clearTimeout(t);
  }, [value, ms]);
  return settled;
}

/** The learner a fee list sent here with (a learner's fees window: "Fee statement"), if any: the statement opens on them. */
export interface FeeStatementLink {
  learner: { id: string; name: string; admissionNo: string | null };
}

function linkedLearner(state: unknown): FoundLearner | null {
  const l = (state as Partial<FeeStatementLink> | null)?.learner;
  if (!l || typeof l.id !== "string" || typeof l.name !== "string") return null;
  return { id: l.id, name: l.name, admissionNo: l.admissionNo ?? "", className: null, boarding: false };
}

/**
 * Learner fee statement (admin/fee-statement): pick a learner and see every invoice and payment across all their terms in date order, with a
 * running balance and the closing balance. The printed page is the one to hand a parent: school name, learner, admission number, class, the
 * date printed. Download gives the same lines as CSV. The figures are the learner's own invoices and successful payments as the API holds them
 * (FeeStatementReportView); Finance read is needed and the API decides, its refusal shown as said. Opened from a learner's fees window, it
 * starts on that learner.
 */
export function FeeStatementReport() {
  const back = useReportsBack();
  const { tenant } = useTenantSession();
  const location = useLocation();
  const [typed, setTyped] = useState("");
  const [picked, setPicked] = useState<FoundLearner | null>(() => linkedLearner(location.state));
  const text = searchText(useSettled(typed, 300));
  const searching = picked === null && text.length >= MIN_SEARCH_LENGTH;

  const found = useQuery(searching ? key(tenant.id, "search", text.toLowerCase()) : null, () => searchLearners(tenant.id, text), { staleTime: 30_000 });
  const statementQ = useQuery(picked ? key(tenant.id, "learner", picked.id) : null, () => fetchLearnerStatement(tenant.id, { id: picked!.id, name: picked!.name, admissionNo: picked!.admissionNo }), { staleTime: 0 });

  const data = statementQ.data;
  const spec = useMemo(() => (data ? feeStatementSpec({ ...data, country: tenant.country }) : null), [data, tenant.country]);
  const totals = useMemo(() => (spec ? statementTotals(spec.groups[0]?.rows ?? []) : null), [spec]);

  return (
    <>
      <PageHead
        back={back}
        eyebrow="Fees"
        title="Learner fee statement"
        blurb="Every invoice and payment for one learner, across all terms, with a running balance. Print it to hand to a parent."
        actions={
          <ReportActions
            spec={picked && !statementQ.loading && !statementQ.error ? spec : null}
            schoolName={tenant.name}
            fileParts={[tenant.name, "fee statement", picked?.name, picked?.admissionNo]}
            printLabel="Print statement"
          />
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {picked === null ? (
          <section className="grid max-w-[560px] gap-2" aria-label="Find a learner">
            <label className="grid gap-1.5 text-[12.5px]">
              <span className="font-semibold">Find a learner</span>
              <input
                type="search"
                value={typed}
                onChange={(e) => setTyped(e.target.value)}
                placeholder="Name or admission number"
                autoFocus
                className="rounded-md border border-[#D3DAD5] bg-white px-3 py-2 text-[13px]"
              />
            </label>
            <p className="text-[12px] text-ink-muted">Learners on the active roll are searched. Type at least {MIN_SEARCH_LENGTH} letters or digits.</p>
            {found.error && <SectionError boxed what="search for learners" error={found.error} onRetry={found.retry} />}
            {searching && found.loading && <TableSkeleton rows={3} />}
            {searching && !found.loading && !found.error && found.data && found.data.length === 0 && (
              <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px]">No learner on the roll matches “{text}”.</p>
            )}
            {searching && found.data && found.data.length > 0 && (
              <ul className="overflow-hidden rounded-lg border border-line bg-white">
                {found.data.map((l) => (
                  <li key={l.id} className="border-b border-line-soft last:border-0">
                    <button type="button" onClick={() => setPicked(l)} className="block w-full px-4 py-2.5 text-left hover:bg-sunken">
                      <span className="block text-[13px] font-semibold">{l.name}</span>
                      <span className="block text-[12px] text-ink-muted">{learnerLine({ admissionNo: l.admissionNo, className: l.className, boarding: l.boarding })}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </section>
        ) : (
          <div className="flex flex-wrap items-center gap-3 text-[13px]">
            <span><span className="font-semibold">{picked.name}</span>{picked.admissionNo ? ` · Adm no ${picked.admissionNo}` : ""}</span>
            <Button onClick={() => { setPicked(null); setTyped(""); }}>Choose another learner</Button>
          </div>
        )}

        {picked && statementQ.error && (
          <SectionError boxed what="load the statement" error={statementQ.error} onRetry={statementQ.retry} />
        )}
        {picked && !statementQ.error && statementQ.loading && <TableSkeleton rows={6} />}

        {picked && !statementQ.error && !statementQ.loading && spec && totals && data && (
          <>
            <p className="text-[13px]">
              {spec.groups[0]!.rows.length === 0
                ? `${picked.name} has no invoices yet.`
                : `${countOf(data.invoices.length, "invoice")} and ${countOf(data.payments.length, "payment")}. Closing balance: ${balanceText(totals.closing, tenant.country)}.`}
              {data.learner.className ? ` Class now: ${data.learner.className}.` : ""}
            </p>
            <ReportTable
              spec={spec}
              rowKey={(e, _g, i) => `${i}:${e.date}:${e.kind}`}
              empty={{ title: "Nothing billed to this learner yet", body: "Their invoices and payments will be listed here once the term is billed." }}
              minWidth="720px"
            />
            <p className="text-[12px] leading-relaxed text-ink-muted">{spec.note}</p>
          </>
        )}
      </div>
    </>
  );
}
