import { useMemo, useState } from "react";
import { Link, useNavigate } from "react-router-dom";
import {
  apiArchiveFee, apiListFeeCategories, apiListFees, fetchSchoolYearGroups, formatMoney, listAcademicTerms, listAcademicYears, userMessage,
  type ApiFee,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { FeeFormModal, HeadingsModal } from "./FeeStructureForms";
import { PrintFeeStructureModal } from "./FeeStructurePrint";
import { FeeSheet } from "./FeeStructureSheet";
import { buildSheet, type SheetTerm } from "./FeeStructureView";

const structureKey = (tenantId: string, ...parts: string[]) => [tenantId, "fee-structure", ...parts].join(":");

/**
 * Fee structure (admin/fee-structure, API build; opened from Fees): the school's fee sheet as a grid, one row per fee under its heading and one
 * column per term of the academic year chosen. A fee is added, changed or archived here, and so are the headings. On the API build this is the one
 * place fees are edited; it replaces the per-term list of fee items. Reading needs the Finance read right and changing needs the write right;
 * the API decides, and its refusal is shown as it is said.
 */
export function FeeStructure() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();

  const yearsQ = useQuery(structureKey(tenant.id, "years"), () => listAcademicYears(tenant.id), { staleTime: 60_000 });
  const [pickedYearId, setPickedYearId] = useState<string | null>(null);
  const years = useMemo(() => [...(yearsQ.data ?? [])].sort((a, b) => b.starts_on.localeCompare(a.starts_on)), [yearsQ.data]);
  const year = years.find((y) => y.id === pickedYearId) ?? years.find((y) => y.is_current) ?? years[0] ?? null;

  const termsQ = useQuery(year ? structureKey(tenant.id, "terms", year.id) : null, () => listAcademicTerms(tenant.id, year!.id), { staleTime: 60_000 });
  const feesQ = useQuery(year ? structureKey(tenant.id, "fees", year.id) : null, () => apiListFees(year!.id, tenant.id), { staleTime: 0 });
  const categoriesQ = useQuery(structureKey(tenant.id, "headings"), () => apiListFeeCategories(tenant.id), { staleTime: 0 });
  const groupsQ = useQuery(structureKey(tenant.id, "year-groups"), () => fetchSchoolYearGroups(tenant.id), { staleTime: 10 * 60_000 });

  const terms: SheetTerm[] = useMemo(
    () => [...(termsQ.data ?? [])].sort((a, b) => a.index - b.index || a.starts_on.localeCompare(b.starts_on)).map((t) => ({ id: t.id, label: t.label })),
    [termsQ.data],
  );
  const sheet = useMemo(
    () => (feesQ.data && categoriesQ.data && termsQ.data ? buildSheet(feesQ.data, categoriesQ.data, terms, groupsQ.data ?? []) : null),
    [feesQ.data, categoriesQ.data, termsQ.data, terms, groupsQ.data],
  );

  const [editing, setEditing] = useState<{ fee: ApiFee | null; categoryId: string | null } | null>(null);
  const [headingsOpen, setHeadingsOpen] = useState(false);
  const [printOpen, setPrintOpen] = useState(false);

  /** After a change: this screen and the Fees page behind it read again. */
  function refresh() {
    invalidate(structureKey(tenant.id, ""));
    invalidate(`${tenant.id}:fees:`);
  }

  async function archive(fee: ApiFee) {
    const ok = await confirmDialog({
      title: `Archive ${fee.name}?`,
      body: "It will no longer be billed, in any term. Invoices already written are not touched.",
      confirmLabel: "Archive",
      danger: true,
    });
    if (!ok) return;
    try {
      await apiArchiveFee(fee.id, tenant.id);
      refresh();
      toast(`${fee.name} archived.`);
    } catch (err) {
      toast(`Could not archive ${fee.name}: ${userMessage(err)}`, "error");
    }
  }

  const error = yearsQ.error ?? termsQ.error ?? feesQ.error ?? categoriesQ.error;
  const loading = yearsQ.loading || (year !== null && (termsQ.loading || feesQ.loading)) || categoriesQ.loading;
  const money = (cents: number) => formatMoney(cents, tenant.country);
  const ready = sheet !== null && year !== null;

  return (
    <>
      <PageHead
        eyebrow={year ? `Fees · ${year.label}` : "Fees"}
        title="Fee structure"
        blurb="Your school's fee sheet: one row per fee, one column per term. Changing an amount only affects invoices written after the change."
        actions={
          <>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fees`)}>Back to Fees</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/optional-fees`)}>Optional fees</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/fee-structure-report`)}>Billed per fee</Button>
            <Button onClick={() => navigate(`/s/${tenant.slug}/admin/transport-prices`)}>Transport prices</Button>
            <Button onClick={() => setHeadingsOpen(true)} disabled={!categoriesQ.data}>Headings</Button>
            <Button onClick={() => setPrintOpen(true)} disabled={sheet === null || terms.length === 0 || sheet.feeCount === 0}>Print</Button>
            <Button variant="accent" onClick={() => setEditing({ fee: null, categoryId: null })} disabled={!ready || terms.length === 0}>Add a fee</Button>
          </>
        }
      />

      <div className="grid gap-4 px-7 py-6">
        {error && <SectionError boxed what="load the fee structure" error={error} onRetry={() => { yearsQ.retry(); termsQ.retry(); feesQ.retry(); categoriesQ.retry(); }} />}

        {years.length > 1 && (
          <label className="flex items-center gap-2 text-[12.5px]">
            <span className="font-semibold">Academic year</span>
            <select
              value={year?.id ?? ""}
              onChange={(e) => setPickedYearId(e.target.value)}
              className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]"
            >
              {years.map((y) => <option key={y.id} value={y.id}>{y.label}{y.is_current ? " (current)" : ""}</option>)}
            </select>
          </label>
        )}

        {!error && loading && <TableSkeleton rows={6} />}

        {!error && !loading && year === null && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            The school has no academic year yet, so there are no terms to put amounts in. Start a term under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link> first.
          </p>
        )}

        {!error && !loading && year !== null && terms.length === 0 && (
          <p role="note" className="rounded-lg border border-line bg-sunken px-4 py-3 text-[13px] leading-relaxed">
            {year.label} has no terms yet. Set them up under{" "}
            <Link to={`/s/${tenant.slug}/admin/settings`} className="font-semibold text-forest hover:underline">School settings</Link>, then come back to price the fees.
          </p>
        )}

        {!error && !loading && sheet && sheet.feeCount === 0 && terms.length > 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-sunken px-4 py-3">
            <p className="text-[13px] leading-relaxed">No fees yet for {year?.label}. Add the first one, then bill learners from Fees.</p>
            <Button variant="accent" onClick={() => setEditing({ fee: null, categoryId: null })}>Add a fee</Button>
          </div>
        )}

        {!error && !loading && sheet && (sheet.feeCount > 0 || sheet.sections.length > 0) && terms.length > 0 && (
          <FeeSheet
            sheet={sheet}
            money={money}
            onEdit={(fee) => setEditing({ fee, categoryId: null })}
            onArchive={(fee) => void archive(fee)}
            onAdd={(categoryId) => setEditing({ fee: null, categoryId })}
          />
        )}
      </div>

      {editing && year && categoriesQ.data && (
        <FeeFormModal
          key={editing.fee?.id ?? `new:${editing.categoryId ?? ""}`}
          tenantId={tenant.id}
          fee={editing.fee}
          presetCategoryId={editing.categoryId}
          terms={terms}
          yearName={year.label}
          categories={categoriesQ.data}
          groups={groupsQ.data ?? []}
          onClose={() => setEditing(null)}
          onSaved={(message) => { setEditing(null); refresh(); toast(message); }}
          onAdded={refresh}
        />
      )}

      {headingsOpen && categoriesQ.data && (
        <HeadingsModal tenantId={tenant.id} categories={categoriesQ.data} onChanged={refresh} onClose={() => setHeadingsOpen(false)} />
      )}

      {printOpen && year && feesQ.data && categoriesQ.data && (
        <PrintFeeStructureModal
          schoolName={tenant.name}
          yearName={year.label}
          terms={terms}
          fees={feesQ.data}
          categories={categoriesQ.data}
          groups={groupsQ.data ?? []}
          money={money}
          onClose={() => setPrintOpen(false)}
        />
      )}
    </>
  );
}
