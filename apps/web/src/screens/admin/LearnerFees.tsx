import { useState } from "react";
import { useNavigate } from "react-router-dom";
import { fetchTenantCurrentTerm, formatMoney } from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import { Modal } from "../../components/ui/Modal";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { fetchLearnerTermInvoices } from "./financeReportData";
import type { FeeStatementLink } from "./FeeStatementReport";
import { InvoiceModal } from "./InvoiceActions";

/**
 * A learner's fees this term, opened from a list that names the learner but holds no invoice (the People page): their invoice window, each fee
 * they were billed with what they paid and owe, as the Fees page opens it. When the term has no invoice for them yet it says so, and the fee
 * statement (every term) is one button away. Reading needs the Finance read right; the API decides, and its refusal is shown as said.
 */
export function LearnerFeesModal({ learner, onClose, onChanged }: {
  learner: { id: string; name: string; cls: string | null; admissionNo: string | null };
  onClose: () => void;
  /** After a change made in the invoice window (the window stays open). */
  onChanged?: (message: string) => void;
}) {
  const { tenant } = useTenantSession();
  const navigate = useNavigate();
  // the Fees page's own key: a term read there is not read again here
  const termQ = useQuery(`${tenant.id}:fees:term`, () => fetchTenantCurrentTerm(tenant.id), { staleTime: 5 * 60_000 });
  const term = termQ.data ?? null;
  // under the fees prefix, so a change made in the invoice window (the Fees page's refresh) reads it again
  const invoicesQ = useQuery(term ? `${tenant.id}:fees:learner-invoices:${learner.id}:${term.id}` : null,
    () => fetchLearnerTermInvoices(tenant.id, learner.id, term!.id), { staleTime: 0 });
  const [chosen, setChosen] = useState<string | null>(null);

  const cls = learner.cls ?? "";
  const invoices = invoicesQ.data ?? [];
  const openId = chosen ?? (invoices.length === 1 ? invoices[0]!.id : null);
  if (term && openId) {
    return (
      <InvoiceModal
        invoice={{ id: openId, studentName: learner.name, cls, admissionNo: learner.admissionNo }}
        termName={term.name}
        tenantId={tenant.id}
        country={tenant.country}
        onClose={onClose}
        onChanged={(message) => onChanged?.(message)}
      />
    );
  }

  const error = termQ.error ?? invoicesQ.error;
  const loading = !error && (termQ.loading || (term !== null && invoicesQ.loading));
  const money = (c: number) => formatMoney(c, tenant.country);
  const statement = () => {
    const state: FeeStatementLink = { learner: { id: learner.id, name: learner.name, admissionNo: learner.admissionNo } };
    navigate(`/s/${tenant.slug}/admin/fee-statement`, { state });
  };

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={learner.name}
      blurb={[cls, term?.name].filter(Boolean).join(" · ") || undefined}
      width={560}
      actions={
        <>
          {!loading && !error && <Button onClick={statement}>Fee statement, every term</Button>}
          <Button onClick={onClose}>Close</Button>
        </>
      }
    >
      {error ? (
        <SectionError what={`load ${learner.name}'s fees`} error={error} onRetry={() => { termQ.retry(); invoicesQ.retry(); }} />
      ) : loading ? (
        <Skeleton className="h-24 w-full" />
      ) : term === null ? (
        <p className="text-[13px] leading-relaxed">The school has no current term, so there is no invoice to show. The fee statement lists every earlier term.</p>
      ) : invoices.length === 0 ? (
        <p className="text-[13px] leading-relaxed">
          {learner.name} has no invoice for {term.name} yet. Bill learners from the Fees page; the fee statement lists every earlier term.
        </p>
      ) : (
        <div className="grid gap-2">
          <p className="text-[13px] leading-relaxed">{learner.name} has {invoices.length.toLocaleString("en-US")} invoices for {term.name}. Open one to see its fees.</p>
          <ul className="overflow-hidden rounded-lg border border-line">
            {invoices.map((inv) => (
              <li key={inv.id} className="flex items-center justify-between gap-3 border-b border-line-soft px-3 py-2 text-[13px] last:border-0">
                <span>Billed <Mono>{money(inv.total)}</Mono> · paid <Mono>{money(inv.paid)}</Mono></span>
                <Button onClick={() => setChosen(inv.id)}>Open</Button>
              </li>
            ))}
          </ul>
        </div>
      )}
    </Modal>
  );
}
