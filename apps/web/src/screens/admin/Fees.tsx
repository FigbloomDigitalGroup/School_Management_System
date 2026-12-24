import { useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
  COLLECTION_FILTERS, PAYMENT_SMS_FLAG_LABEL, REJECT_REASONS, apiInvoiceRights, apiListFees, apiMaySendInvoices, balanceStanding, feesCapabilities, fetchCollectionPage, fetchFeesExtras, fetchLargestBalances,
  fetchSchoolYearGroups, fetchTenantCurrentTerm, fetchTermAmounts, fetchTermFeeItems, formatMoney, formatShortDate, itemsForStudent,
  proofFlags, proofToConfirm, rejectPaymentProof, rejectionReason, termFigures, totalCents, yearLabel,
} from "@figbloom/shared";
import type { CollectionFilter, CollectionRow, FeeItem, OutstandingRow, OverpaidRow, PayableInvoice, PendingProof, YearGroup } from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton, TableSkeleton } from "../../components/ui/Skeleton";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { TextField } from "../../components/ui/Field";
import { Cell, DataTable, Mono } from "../../components/ui/DataTable";
import { Pagination } from "../../components/ui/Pagination";
import { usePaging } from "../../components/ui/usePaging";
import { useToast } from "../../components/ui/Toast";
import { invalidate, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { privateDocUrl } from "../../lib/uploads";
import { SignTermInvoices } from "../../components/signatures/InvoiceSignatures";
import { ClassPages, ClassStep } from "../../components/ClassPages";
import { LearnerName, feesHint } from "../../components/LearnerName";
import { NO_CLASS_KEY, classLabelOf, classPagesOf, pickedClass, type ClassPage } from "../../lib/classPages";
import { TermReceipts } from "../../components/signatures/ReceiptSignatures";
import { FeeItemsEditor } from "./FeeItemsEditor";
import { BillTermModal, RecordPaymentModal } from "./FeeCollection";
import { MissedFeesModal } from "./MissedFees";
import { FeeRemovalModal } from "./FeeRemoval";
import { FeePutBackModal } from "./FeePutBack";
import { SellUniformModal } from "./UniformSale";
import { InvoiceModal } from "./InvoiceActions";
import { PrintInvoiceModal } from "./InvoicePrint";
import { SendInvoicesModal } from "./SendInvoicesModal";
import { ArrearsCarryForwardModal, ArrearsImportModal } from "./SchoolOperations";
import { MpesaConnectionStrip } from "./MpesaConnectionStrip";
import { NO_REGULAR_FEES_NOTE, TOTALS_UNKNOWN_NOTE, audienceLine, cardBands, leftOutNote, splitTermItems, totalsHeading, type LeftOutGroup } from "./FeeItemsCardView";
import { MenuButton, type MenuItem } from "../../components/ui/MenuButton";
import { allReportEntries } from "../../components/report/allReportEntries";
import { SETUP_PAGES, balancesEmptyState, financeReports, invoiceMenuGroups, splitMoney, type FeesMenuEntry, type InvoiceActionKey } from "./FeesPageView";

const feesKey = (tenantId: string, ...parts: (string | number | null)[]) => [tenantId, "fees", ...parts].join(":");

/**
 * The term's fees: figures that open the matching list, fee items grouped by
 * band, the collection a class at a time or all together (search and status
 * filters too), the largest balances, overpayments and proofs to review. A
 * learner's name opens their invoice: each fee they were billed, what they
 * paid and what they owe. Each part loads on its own through the query cache,
 * so coming back is instant.
 */
export function Fees() {
  const caps = feesCapabilities();
  const toast = useToast();
  const { profile, tenant } = useTenantSession();
  const navigate = useNavigate();
  const [reloadKey, setReloadKey] = useState(0);
  const [params, setParams] = useSearchParams();
  const filter = (COLLECTION_FILTERS.find((f) => f.key === params.get("status"))?.key ?? "all") as CollectionFilter;
  /** A figure or "All owing" shows that whole list (every class); the status buttons over the list keep the class shown. */
  const setFilter = (f: CollectionFilter, keepClass = false) => {
    const next = new URLSearchParams(params);
    if (f === "all") next.delete("status"); else next.set("status", f);
    if (!keepClass) next.delete("class");
    setParams(next, { replace: true });
    document.getElementById("fee-collection")?.scrollIntoView({ behavior: "smooth", block: "start" });
  };
  const setClass = (key: string | null) => {
    const next = new URLSearchParams(params);
    if (key === null) next.delete("class"); else next.set("class", key);
    setParams(next, { replace: true });
  };
  const [query, setQuery] = useState("");

  const termQ = useQuery(feesKey(tenant.id, "term"), () => fetchTenantCurrentTerm(tenant.id), { staleTime: 5 * 60_000 });
  const term = termQ.data ?? null;
  const termId = term?.id ?? null;
  const items = useQuery(termId ? feesKey(tenant.id, "items", termId) : null, () => fetchTermFeeItems(termId!), { staleTime: 5 * 60_000 });
  // Which of the term's items are regular (a fixed amount, every term, to everyone aimed at) and which are optional, once a year, for new
  // comers, activity or transport, so the card adds up only what a learner pays every term.
  const yearId = term?.academic_year_id ?? null;
  const feeDetails = useQuery(yearId ? feesKey(tenant.id, "fee-details", yearId) : null, () => apiListFees(yearId!, tenant.id), { staleTime: 60_000 });
  const groups = useQuery(feesKey(tenant.id, "yeargroups"), () => fetchSchoolYearGroups(tenant.id), { staleTime: 10 * 60_000 });
  const amounts = useQuery(termId ? feesKey(tenant.id, "amounts", termId) : null, () => fetchTermAmounts(tenant.id, termId!));
  // "Send invoices to parents" shows only to a person the API will let send (Fees write permission)
  const maySend = useQuery(feesKey(tenant.id, "may-send"), () => apiMaySendInvoices(tenant.id), { staleTime: 60_000 });
  const largest = useQuery(amounts.data ? feesKey(tenant.id, "largest", termId, amounts.data.length, amounts.data.reduce((a, r) => a + r.paid_cents, 0)) : null,
    () => fetchLargestBalances(amounts.data!));
  const extras = useQuery(termQ.data !== undefined && !termQ.loading ? feesKey(tenant.id, "extras", termId) : null, () => fetchFeesExtras(tenant.id, termId));
  // Taking a fee off invoices lowers what families owe, so only a school administrator is offered it (as Change total on an invoice is).
  const rights = useQuery(feesKey(tenant.id, "invoice-rights"), () => apiInvoiceRights(tenant.id), { staleTime: 60_000 });

  const termPending = termQ.loading;
  const figures = amounts.data ? termFigures(amounts.data) : null;
  // The list a class at a time: a page per class the term's invoices are in. Until the invoices are read the class in the address is
  // trusted, so the list's first read is already the right one; a class the term does not have shows every class.
  const classOfAmount = (r: { api?: { cls: string } }) => r.api?.cls || NO_CLASS_KEY;
  const classPages = amounts.data ? classPagesOf(amounts.data, classOfAmount) : [];
  const classParam = params.get("class");
  const cls = amounts.data ? pickedClass(classPages, classParam) : classParam;
  const classFigures = cls !== null && amounts.data ? termFigures(amounts.data.filter((r) => classOfAmount(r) === cls)) : figures;

  const [reviewedIds, setReviewedIds] = useState<Set<string>>(new Set());
  const [editingItems, setEditingItems] = useState(false);
  const [billing, setBilling] = useState(false);
  const [addingMissed, setAddingMissed] = useState(false);
  const [removingFee, setRemovingFee] = useState(false);
  const [puttingBackFee, setPuttingBackFee] = useState(false);
  const [sendingInvoices, setSendingInvoices] = useState(false);
  const [carryForwardOpen, setCarryForwardOpen] = useState(false);
  const [importArrearsOpen, setImportArrearsOpen] = useState(false);
  const [recording, setRecording] = useState<{ invoice?: PayableInvoice; proof?: PendingProof } | null>(null);
  const [rejecting, setRejecting] = useState<PendingProof | null>(null);
  const [sellingUniform, setSellingUniform] = useState<{ id: string; studentName: string; cls: string } | null>(null);
  const [openInvoice, setOpenInvoice] = useState<{ id: string; studentName: string; cls: string; admissionNo?: string | null; termName?: string } | null>(null);
  const [printingInvoice, setPrintingInvoice] = useState<{ id: string; studentName: string; cls: string; admissionNo?: string | null } | null>(null);

  /** After billing, a payment, a proof or an item edit: everything fee-related refetches. */
  function refresh() {
    invalidate(`${tenant.id}:fees:`);
    setReloadKey((k) => k + 1);
  }

  function done(message: string) {
    setBilling(false);
    setAddingMissed(false);
    setRemovingFee(false);
    setPuttingBackFee(false);
    setRecording(null);
    refresh();
    toast(message);
  }

  async function rejectProof(id: string, reason: string): Promise<boolean> {
    try {
      await rejectPaymentProof({ proofId: id, reviewerId: profile.id, reason });
    } catch (err) {
      toast(`Could not update: ${err instanceof Error ? err.message : "try again."}`, "error");
      return false;
    }
    setReviewedIds((s) => new Set(s).add(id));
    setRejecting(null);
    toast("Payment proof rejected");
    return true;
  }

  async function openProof(path: string) {
    try {
      const url = await privateDocUrl(path);
      window.open(url, "_blank", "noopener");
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not open that file.", "error");
    }
  }

  const feeItems = items.data ?? [];
  // What the card adds up. Only the regular fees count; if the fee details cannot be read nothing is added up rather than
  // something wrong (the items are still listed).
  const split = feeDetails.data ? splitTermItems(feeItems, feeDetails.data) : null;
  const totalsUnknown = !feeDetails.loading && !feeDetails.data;
  const cardItems = split ? split.regular : feeItems;
  const leftOut: LeftOutGroup[] = split ? split.leftOut : [];
  const totalsByForm = items.data && groups.data && !totalsUnknown
    ? groups.data.map((g) => ({
        key: g.key,
        label: yearLabel(g.level, g.year),
        day: totalCents(itemsForStudent(cardItems, { boarding: false }, g.year, g.level)),
        boarder: totalCents(itemsForStudent(cardItems, { boarding: true }, g.year, g.level)),
      }))
    : [];
  const money = (c: number) => formatMoney(c, tenant.country);
  const error = termQ.error ?? amounts.error;

  // The header: three menus (set-up pages, the term's invoice actions, the finance reports) and the one thing done every day, Record a payment.
  const base = `/s/${tenant.slug}`;
  const asItem = <K extends string>(e: FeesMenuEntry<K>, onSelect: () => void): MenuItem => ({
    key: e.key, label: e.label, hint: e.disabledReason ?? e.hint, disabled: e.disabledReason !== undefined, onSelect,
  });
  const invoiceAction: Record<InvoiceActionKey, () => void> = {
    "bill": () => setBilling(true),
    "missed": () => setAddingMissed(true),
    "uniform-orders": () => navigate(`${base}/admin/uniform-orders`),
    "take-off": () => setRemovingFee(true),
    "put-back": () => setPuttingBackFee(true),
    "carry-forward": () => setCarryForwardOpen(true),
    "import-arrears": () => setImportArrearsOpen(true),
    "send": () => setSendingInvoices(true),
  };
  const invoiceGroups = invoiceMenuGroups({
    hasTerm: !!term, termLoading: termPending, termFailed: !!termQ.error, itemsReady: !!items.data, itemsFailed: !!items.error,
    invoices: figures ? figures.invoices : null, owing: figures ? figures.owing : null,
    administer: rights.data?.administer === true, maySend: maySend.data === true,
  });
  const pendingProofs = extras.data ? extras.data.pendingProofs.filter((r) => !reviewedIds.has(r.id)) : [];

  /** The proofs parents sent that still wait for a decision (shown first on the page while there are any). */
  const proofTable = () => (
    <DataTable
      title={`Payment proof awaiting review · ${pendingProofs.length.toLocaleString()}`}
      columns={[
        { key: "student", header: "Learner", width: "1.4fr", render: (r: PendingProof) => {
          const inv = r.invoice;
          return inv
            ? <LearnerName name={r.studentName} sub={r.cls} hint={feesHint(r.studentName)} onOpen={() => setOpenInvoice({ id: inv.id, studentName: inv.studentName, cls: inv.cls })} />
            : <Cell sub={r.cls}>{r.studentName}</Cell>;
        } },
        { key: "file", header: "Evidence", width: "1.6fr", render: (r: PendingProof) => {
          const flags = proofFlags(r, { paybill: tenant.payment_paybill, till: tenant.payment_till });
          const path = r.file_path;
          return (
            <div className="min-w-0">
              {r.txn_code && (
                <div className="truncate font-mono text-[12.5px]" title={r.sms_text ?? undefined}>
                  {r.txn_code}
                  {r.txn_amount_cents !== null && <span className="text-ink-faint"> · {formatMoney(r.txn_amount_cents, tenant.country)}</span>}
                </div>
              )}
              {path && caps.proofFiles ? (
                <button
                  type="button"
                  onClick={() => openProof(path)}
                  className="block min-w-0 max-w-full truncate text-left text-[12.5px] font-medium text-forest hover:underline"
                >
                  {r.file_name}
                </button>
              ) : r.file_name ? (
                <div className="truncate text-[12px] text-ink-muted">{r.file_name}</div>
              ) : null}
              {flags.length > 0 && (
                <div className="mt-1 flex flex-wrap gap-1">
                  {flags.map((f) => <Badge key={f} tone="warn">{PAYMENT_SMS_FLAG_LABEL[f]}</Badge>)}
                </div>
              )}
            </div>
          );
        } },
        { key: "note", header: "Note", render: (r: PendingProof) => <Cell>{r.note ?? "—"}</Cell> },
        { key: "when", header: "Uploaded", width: "0.8fr", render: (r: PendingProof) => (
          <Mono>{new Date(r.uploaded_at).toLocaleDateString("en-GB", { day: "numeric", month: "short" })}</Mono>
        ) },
        { key: "actions", header: "", align: "right", width: "1.2fr", render: (r: PendingProof) => (
          <div className="flex justify-end gap-2">
            <Button onClick={() => setRejecting(r)}>Reject</Button>
            <Button variant="accent" disabled={!r.invoice} onClick={() => r.invoice && setRecording({ invoice: r.invoice, proof: r })}>Confirm</Button>
          </div>
        ) },
      ]}
      rows={pendingProofs}
      rowKey={(r) => r.id}
      minWidth="820px"
      empty={{ title: "Nothing to review", body: "Bank slips, pasted M-Pesa messages and other payment evidence parents send will appear here for confirmation." }}
    />
  );

  return (
    <>
      <PageHead
        eyebrow={term ? `Fees · ${term.name.toLowerCase()}` : "Fees"}
        title="Fee structure and collection"
        blurb={"What this term billed, what has come in and who still owes. A learner's name opens their invoice."}
        actions={
          <>
            <MenuButton label="Set up" groups={[{ items: SETUP_PAGES.map((p) => asItem(p, () => navigate(`${base}/admin/${p.key}`))) }]} />
            <MenuButton label="Invoices" width={304} groups={invoiceGroups.map((g) => ({ items: g.map((e) => asItem(e, invoiceAction[e.key])) }))} />
            <MenuButton label="Reports" width={248} groups={[{ items: financeReports(allReportEntries).map((r) => ({ key: r.path, label: r.title, onSelect: () => navigate(`${base}/${r.path}`) })) }]} />
            {caps.invoiceSignatures && term && <SignTermInvoices key={`${term.id}:${reloadKey}`} termId={term.id} />}
            <Button variant="accent" onClick={() => setRecording({})} disabled={!term}>Record a payment</Button>
          </>
        }
      />

      {/* one column the width of the page: a wide part (the search box) used to widen it past a phone's screen */}
      <div className="grid grid-cols-[minmax(0,1fr)] gap-5 px-7 py-6">
        {error && (
          <p className="flex items-center gap-1.5 rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2.5 text-[12.5px] text-warn-ink">
            <span aria-hidden>✕</span>Could not load fees: {error.message}
          </p>
        )}

        {term && figures && figures.invoices === 0 && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-line bg-sunken px-4 py-3">
            <p className="text-[13px] leading-relaxed">
              No invoices yet for {term.name}. {feeItems.length > 0 ? "Parents see nothing owing until learners are billed." : "Add this term's fee items, then bill learners."}
            </p>
            {feeItems.length > 0 && <Button variant="accent" onClick={() => setBilling(true)}>Bill learners</Button>}
          </div>
        )}

        <MpesaConnectionStrip />

        <FeeWidgets figures={figures} loading={termPending || (!!termId && amounts.loading)} money={money} active={filter} onFilter={setFilter} />

        {/* Parents are waiting on these, so they come before everything else; with none waiting a line at the end says so. */}
        {pendingProofs.length > 0 && proofTable()}

        <div className="grid gap-4 xl:grid-cols-[minmax(0,1fr)_minmax(0,1.2fr)]">
          <FeeItemsCard
            title={`${term ? term.name : "Term"} fee items`}
            loading={termPending || (!!termId && (items.loading || (feeDetails.loading || groups.loading)))}
            items={cardItems}
            // A fee names its year by number only, so the card reads the school's year groups to say PP2 or Grade 3 and not "Form 2" or "Form 3",
            // and groups the years that pay the same.
            yearGroups={groups.data ?? []}
            leftOut={leftOut}
            totalsUnknown={totalsUnknown}
            totalsByForm={totalsByForm}
            money={money}
            editLabel={"Edit fee structure"}
            // The per-term list is replaced by the Fee structure sheet (one editor).
            onEdit={term ? () => (navigate(`/s/${tenant.slug}/admin/fee-structure`)) : undefined}
          />
          {largest.loading || amounts.loading || termPending ? <TableSkeleton rows={6} /> : (
            <DataTable
              title="Largest outstanding balances"
              filters={figures && figures.owing > 0 ? <Button onClick={() => setFilter("owing")}>All {figures.owing.toLocaleString()} owing →</Button> : undefined}
              // Three columns, so the button fits beside the card's figures at 1280 px (it was cut off below 1920): what was billed and
              // paid is in the learner's invoice, a click on the name away.
              columns={[
                { key: "name", header: "Learner", width: "1.5fr", render: (r: OutstandingRow) => (
                  <LearnerName name={r.name} sub={r.cls} hint={feesHint(r.name)} onOpen={() => setOpenInvoice({ id: r.id, studentName: r.name, cls: r.cls })} />
                ) },
                { key: "bal", header: "Balance", align: "right", width: "1.2fr", render: (r: OutstandingRow) => (
                  <div className="min-w-0 text-right">
                    <div className="truncate font-mono text-[12.5px] font-medium text-warn-ink">{money(r.billed - r.paid)}</div>
                    <div className="mt-0.5 truncate text-[11px] text-ink-faint">{r.paid === 0 ? balanceStanding(r) : `${money(r.paid)} paid`}</div>
                  </div>
                ) },
                { key: "pay", header: "", align: "right", width: "1.1fr", render: (r: OutstandingRow) => (
                  <Button className="whitespace-nowrap" onClick={() => setRecording({ invoice: { id: r.id, studentName: r.name, cls: r.cls, balanceCents: r.billed - r.paid } })}
                    aria-label={`Record payment for ${r.name}`}>Record payment</Button>
                ) },
              ]}
              rows={largest.data ?? []}
              rowKey={(r) => r.id}
              minWidth="420px"
              pageSize={10}
              empty={balancesEmptyState({ failed: !!(error ?? largest.error), hasTerm: !!term, invoices: figures ? figures.invoices : null })}
            />
          )}
        </div>

        {termId && (
          <CollectionTable
            tenantId={tenant.id}
            termId={termId}
            filter={filter}
            onFilter={(f) => setFilter(f, true)}
            cls={cls}
            classPages={classPages}
            onClass={setClass}
            allCount={figures?.invoices ?? null}
            query={query}
            onQuery={setQuery}
            figures={classFigures}
            money={money}
            onRecord={(r) => setRecording({ invoice: { id: r.id, studentName: r.studentName, cls: r.cls, balanceCents: Math.max(r.total - r.paid, 0) } })}
            onSellUniform={(r) => setSellingUniform({ id: r.id, studentName: r.studentName, cls: r.cls })}
            onOpenInvoice={(r) => setOpenInvoice({ id: r.id, studentName: r.studentName, cls: r.cls, admissionNo: r.admissionNo })}
            onPrintInvoice={(r) => setPrintingInvoice({ id: r.id, studentName: r.studentName, cls: r.cls, admissionNo: r.admissionNo })}
          />
        )}
        {extras.data && extras.data.overpaid.length > 0 && (
          <div className="">
            <DataTable
              title="Paid more than was owed"
              columns={[
                { key: "name", header: "Learner", width: "1.6fr", render: (r: OverpaidRow) => {
                  const name = r.students?.full_name ?? "Unknown learner";
                  const cls = r.students?.classes?.name ?? "—";
                  return <LearnerName name={name} sub={cls} hint={feesHint(name)} onOpen={() => setOpenInvoice({ id: r.id, studentName: name, cls, termName: r.terms?.name })} />;
                } },
                { key: "term", header: "Term", render: (r: OverpaidRow) => r.terms?.name ?? "—" },
                { key: "billed", header: "Billed", align: "right", render: (r: OverpaidRow) => <Mono>{formatMoney(r.total_cents, tenant.country)}</Mono> },
                { key: "paid", header: "Paid", align: "right", render: (r: OverpaidRow) => <Mono>{formatMoney(r.paid_cents, tenant.country)}</Mono> },
                { key: "over", header: "Owed back", align: "right", render: (r: OverpaidRow) => (
                  <span className="font-mono text-[12.5px] font-medium text-warn-ink">{formatMoney(r.overpaid_cents, tenant.country)}</span>
                ) },
              ]}
              rows={extras.data.overpaid}
              rowKey={(r) => r.id}
              minWidth="720px"
              empty={{ title: "No overpayments", body: "" }}
            />
            <p className="mt-2 text-[12px] leading-relaxed text-ink-faint">
              Two payments crossed (cash at the desk while an M-Pesa prompt was waiting), or a charge was cancelled after the
              invoice was paid. Refund the family or agree to carry it forward.
            </p>
          </div>
        )}

        {/* extras.data is null until it is read and when its read failed: the old table read extras.data!.pendingProofs
            regardless, which throws */}
        {extras.loading || termPending ? <TableSkeleton rows={3} />
          : extras.error ? <SectionError what="load the payment proofs and overpayments" error={extras.error} onRetry={extras.retry} />
          : extras.data && pendingProofs.length === 0 && (
            <p className="rounded-lg border border-line bg-white px-4 py-3 text-[12.5px] leading-relaxed text-ink-muted">
              <span className="font-semibold text-ink">No payment proof to review.</span>{" "}
              Bank slips, pasted M-Pesa messages and other payment evidence parents send appear at the top of this page for you to confirm.
            </p>
          )}

        {caps.invoiceSignatures && term && (
          <div className="">
            <TermReceipts termId={term.id} reloadKey={reloadKey} />
          </div>
        )}
      </div>

      {editingItems && term && (
        <FeeItemsEditor
          termId={term.id}
          termName={term.name}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => { setEditingItems(false); refresh(); }}
        />
      )}

      {billing && term && (
        <BillTermModal
          term={term}
          feeItems={feeItems}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => setBilling(false)}
          onBilled={done}
        />
      )}

      {addingMissed && term && (
        <MissedFeesModal
          term={term}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => setAddingMissed(false)}
          onDone={done}
        />
      )}

      {removingFee && term && (
        <FeeRemovalModal
          term={term}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => setRemovingFee(false)}
          onDone={done}
        />
      )}

      {puttingBackFee && term && (
        <FeePutBackModal
          term={term}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => setPuttingBackFee(false)}
          onDone={done}
        />
      )}

      {recording && term && (
        <RecordPaymentModal
          termId={term.id}
          country={tenant.country}
          invoice={recording.invoice}
          proof={recording.proof && proofToConfirm(recording.proof)}
          onClose={() => setRecording(null)}
          onRecorded={done}
        />
      )}

      {term && sellingUniform && (
        <SellUniformModal invoice={sellingUniform} tenantId={tenant.id} country={tenant.country} onClose={() => setSellingUniform(null)} onChanged={refresh} />
      )}

      {term && figures && sendingInvoices && (
        <SendInvoicesModal open onClose={() => setSendingInvoices(false)} termId={term.id} termName={term.name} invoiceCount={figures.owing} />
      )}

      {term && openInvoice && (
        <InvoiceModal
          invoice={openInvoice}
          termName={openInvoice.termName ?? term.name}
          tenantId={tenant.id}
          country={tenant.country}
          onClose={() => setOpenInvoice(null)}
          // the figures behind the window are read again, and the change is said in a toast as well as in the window
          onChanged={(message) => { refresh(); toast(message); }}
          onRecordPayment={(payable) => { setOpenInvoice(null); setRecording({ invoice: payable }); }}
        />
      )}

      {term && printingInvoice && (
        <PrintInvoiceModal
          invoice={printingInvoice}
          termName={term.name}
          onClose={() => setPrintingInvoice(null)}
        />
      )}

      {rejecting && (
        <RejectProofModal proof={rejecting} onClose={() => setRejecting(null)} onReject={(reason) => rejectProof(rejecting.id, reason)} />
      )}

      {term && (
        <>
          <ArrearsCarryForwardModal
            open={carryForwardOpen}
            onClose={() => setCarryForwardOpen(false)}
            tenantId={tenant.id}
            currentTermId={term.id}
            country={tenant.country}
            onDone={refresh}
          />
          <ArrearsImportModal
            open={importArrearsOpen}
            onClose={() => setImportArrearsOpen(false)}
            tenantId={tenant.id}
            currentTermId={term.id}
            country={tenant.country}
            onDone={refresh}
          />
        </>
      )}
    </>
  );
}

function RejectProofModal({ proof, onClose, onReject }: {
  proof: PendingProof;
  onClose: () => void;
  onReject: (reason: string) => Promise<boolean>;
}) {
  const [reason, setReason] = useState("");
  const [saving, setSaving] = useState(false);
  const ready = rejectionReason(reason) !== null && !saving;

  async function submit() {
    if (!ready) return;
    setSaving(true);
    if (!(await onReject(reason))) setSaving(false);
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Fees"
      title={`Reject ${proof.txn_code ?? proof.file_name ?? "this proof"}`}
      blurb={`${proof.studentName}'s family will see this reason, and can send the proof again if it was a mistake.`}
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" disabled={!ready} onClick={() => void submit()}>{saving ? "Rejecting…" : "Reject proof"}</Button>
        </>
      }
      width={520}
    >
      <div className="grid gap-3">
        {proof.sms_text && <pre className="whitespace-pre-wrap rounded-md bg-sunken px-3 py-2 font-mono text-[12px] text-ink-muted">{proof.sms_text}</pre>}
        <div className="flex flex-wrap gap-1.5">
          {REJECT_REASONS.map((r) => (
            <button key={r} type="button" onClick={() => setReason(r)}
              className="rounded-full border border-line px-2.5 py-1 text-left text-[12px] hover:bg-page">
              {r}
            </button>
          ))}
        </div>
        <TextField id="reject-reason" label="Reason" maxLength={300} value={reason} onChange={(e) => setReason(e.target.value)} />
      </div>
    </Modal>
  );
}

// ---------------------------------------------------------------- widgets

function FeeWidgets({ figures, loading, money, active, onFilter }: {
  figures: ReturnType<typeof termFigures> | null; loading: boolean; money: (c: number) => string;
  active: CollectionFilter; onFilter: (f: CollectionFilter) => void;
}) {
  const card = (label: string, value: string, sub: string, filter: CollectionFilter | null, alarming = false) => {
    const parts = splitMoney(value);
    const body = (
      <>
        <div className="flex items-center justify-between gap-2">
          <span className="font-mono text-micro tracking-[0.1em] text-ink-faint">{label.toUpperCase()}</span>
          {filter && <span aria-hidden className="text-[13px] text-ink-faint">→</span>}
        </div>
        {loading || !figures ? (
          <><Skeleton className="mt-2.5 h-6 w-20" /><Skeleton className="mt-2 h-2.5 w-28" /></>
        ) : (
          <>
            {/* the currency small and the figure on one line: "KSh" and "5,090,000" used to land on two lines */}
            <div className="mt-1.5 flex min-w-0 items-baseline gap-1 whitespace-nowrap font-mono tracking-tight" style={{ color: alarming ? "#D9550C" : undefined }}>
              {parts.unit && <span className="text-[13px]">{parts.unit}</span>}
              <span className="truncate text-[22px] leading-tight 2xl:text-2xl">{parts.figure}</span>
            </div>
            <div className="mt-0.5 text-[11.5px] text-ink-faint">{sub}</div>
          </>
        )}
      </>
    );
    const cls = "min-w-0 rounded-lg border bg-white px-4 py-3.5 text-left";
    return filter ? (
      <button key={label} type="button" aria-pressed={active === filter} onClick={() => onFilter(filter)}
        aria-label={figures ? `${label}: ${value}. Show the ${filter === "all" ? "whole" : filter.replace("_", " ")} list` : label}
        className={`${cls} transition-colors hover:border-[#9DB5A6] hover:bg-page ${active === filter ? "border-[#17402A] ring-1 ring-[#17402A]" : "border-line"}`}>
        {body}
      </button>
    ) : <div key={label} className={`${cls} border-line`}>{body}</div>;
  };
  const f = figures;
  return (
    <div className="grid gap-2">
      {/* The bar sits under the grid, not in it: spanning every column, it kept an empty column at the end of the row of cards. */}
      <div className="grid gap-3" style={{ gridTemplateColumns: "repeat(auto-fit, minmax(176px, 1fr))" }}>
        {card("Billed this term", f ? money(f.billed) : "", f ? `${f.invoices.toLocaleString()} learners` : "", "all")}
        {card("Collected", f ? money(f.collected) : "", f ? `${f.paid.toLocaleString()} fully paid` : "", "paid")}
        {card("Outstanding", f ? money(f.outstanding) : "", f ? `${f.owing.toLocaleString()} owe · ${f.partPaid.toLocaleString()} part paid` : "", "owing", true)}
        {card("% collected", f ? `${f.collectedPct}%` : "", f ? `${f.nothingPaid.toLocaleString()} have paid nothing` : "", null)}
        {card("Overdue", f ? f.overdue.toLocaleString() : "", "past the due date, not cleared", "overdue", (f?.overdue ?? 0) > 0)}
      </div>
      {f && !loading && (
        <div className="h-2 overflow-hidden rounded-full bg-line-soft" role="img" aria-label={`${f.collectedPct}% of the term's fees collected`}>
          <div className="h-full rounded-full bg-[#1BAF7A]" style={{ width: `${Math.min(100, f.collectedPct)}%` }} />
        </div>
      )}
    </div>
  );
}

// ---------------------------------------------------------------- fee items by band

function FeeItemsCard({ title, loading, items, yearGroups, leftOut, totalsUnknown, totalsByForm, money, onEdit, editLabel }: {
  title: string; loading: boolean; items: FeeItem[]; money: (c: number) => string; onEdit?: () => void; editLabel: string;
  /** The school's year groups (empty if they could not be read). */
  yearGroups: readonly YearGroup[];
  /** What the totals leave out (optional, once a year, new comers, activity, transport), named under the list. */
  leftOut: LeftOutGroup[];
  /** The fees' details could not be read, so no total is shown (the items are still listed). */
  totalsUnknown: boolean;
  totalsByForm: { key: string; label: string; day: number; boarder: number }[];
}) {
  const bands = cardBands(items, yearGroups);
  const [open, setOpen] = useState<Set<string>>(new Set());
  const [showTotals, setShowTotals] = useState(false);
  const toggle = (k: string) => setOpen((s) => { const n = new Set(s); if (n.has(k)) n.delete(k); else n.add(k); return n; });
  return (
    <section className="overflow-hidden rounded-lg border border-line bg-white self-start">
      <header className="flex flex-wrap items-center justify-between gap-2 border-b border-line px-4 py-3">
        <div>
          <h2 className="text-body font-semibold">{title}</h2>
          {!loading && <p className="mt-0.5 text-[12px] text-ink-faint">{items.length.toLocaleString()} items in {bands.length} group{bands.length === 1 ? "" : "s"}</p>}
        </div>
        <div className="flex gap-2">
          {bands.length > 1 && <Button onClick={() => setOpen(open.size === bands.length ? new Set() : new Set(bands.map((b) => b.key)))}>{open.size === bands.length ? "Collapse all" : "Expand all"}</Button>}
          <Button onClick={onEdit} disabled={!onEdit}>{editLabel}</Button>
        </div>
      </header>
      {loading ? (
        Array.from({ length: 5 }).map((_, i) => (
          <div key={i} className="flex items-center justify-between gap-3 border-b border-line-soft px-4 py-2.5 last:border-0">
            <Skeleton className="h-3 w-40" /><Skeleton className="h-3 w-16" />
          </div>
        ))
      ) : bands.length === 0 ? (
        <p className="px-4 py-6 text-center text-[13px] text-ink-muted">
          {leftOut.length > 0 ? NO_REGULAR_FEES_NOTE : "No fee items for this term yet. Use Edit to add tuition, boarding and activities."}
        </p>
      ) : (
        <ul>
          {bands.map((b) => {
            const isOpen = open.has(b.key);
            const names = [...new Set(b.items.map((i) => i.name))];
            return (
              <li key={b.key} className="border-b border-line-soft last:border-0">
                <button type="button" aria-expanded={isOpen} onClick={() => toggle(b.key)}
                  className="flex w-full items-center gap-3 px-4 py-2.5 text-left hover:bg-page">
                  <span aria-hidden className={`text-[11px] text-ink-faint transition-transform ${isOpen ? "rotate-90" : ""}`}>▶</span>
                  <span className="min-w-0 flex-1">
                    <span className="block text-[13px] font-semibold">{b.label}</span>
                    <span className="block truncate text-[11.5px] text-ink-faint">{b.items.length} item{b.items.length === 1 ? "" : "s"} · {names.slice(0, 4).join(", ")}{names.length > 4 ? `, +${names.length - 4} more` : ""}</span>
                  </span>
                  {!totalsUnknown && (b.byBoarding ? (
                    <span className="shrink-0 text-right text-[12px] leading-snug">
                      <span className="block"><span className="text-ink-faint">Day </span><Mono>{money(b.byBoarding.day)}</Mono></span>
                      <span className="block"><span className="text-ink-faint">Boarder </span><Mono>{money(b.byBoarding.boarder)}</Mono></span>
                    </span>
                  ) : <Mono>{money(b.totalCents)}</Mono>)}
                </button>
                {isOpen && (
                  <ul className="bg-page/60 pb-1">
                    {b.items.map((i) => (
                      <li key={i.id} className="flex items-center justify-between gap-3 px-4 py-2 pl-10">
                        <div className="min-w-0">
                          <div className="truncate text-[13px] font-medium">{i.name}</div>
                          <div className="mt-0.5 text-[11.5px] text-ink-faint">{audienceLine(i, b, yearGroups)}</div>
                        </div>
                        <Mono>{money(i.amount_cents)}</Mono>
                      </li>
                    ))}
                  </ul>
                )}
              </li>
            );
          })}
        </ul>
      )}
      {!loading && (leftOut.length > 0 || totalsUnknown) && (
        <p className="border-t border-line px-4 py-3 text-[12px] leading-relaxed text-ink-muted">{totalsUnknown ? TOTALS_UNKNOWN_NOTE : leftOutNote(leftOut)}</p>
      )}
      {!loading && totalsByForm.length > 0 && (
        <div className="border-t border-line bg-sunken px-4 py-3">
          <button type="button" aria-expanded={showTotals} onClick={() => setShowTotals((v) => !v)} className="flex w-full items-center justify-between text-left text-[12px] font-semibold">
            <span>{totalsHeading(leftOut.length > 0)}</span>
            <span className="font-normal text-ink-muted">{showTotals ? "Hide" : `Show ${totalsByForm.length}`}</span>
          </button>
          {showTotals && (
            <div className="mt-2 grid gap-1.5">
              <div className="grid gap-2 text-[11px] font-semibold text-ink-faint" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                <span>Year</span><span className="text-right">Day</span><span className="text-right">Boarder</span>
              </div>
              {totalsByForm.map((t) => (
                <div key={t.key} className="grid gap-2 text-[13px]" style={{ gridTemplateColumns: "1fr 1fr 1fr" }}>
                  <span className="font-medium">{t.label}</span>
                  <div className="text-right"><Mono>{money(t.day)}</Mono></div>
                  <div className="text-right"><Mono>{money(t.boarder)}</Mono></div>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------- collection, server-paged

const STATUS_BADGE = (r: CollectionRow) =>
  r.status === "paid" ? <Badge tone="ok">✓ Paid</Badge>
  : r.status === "overdue" ? <Badge tone="warn">{r.paid > 0 ? "Overdue · part paid" : "Overdue"}</Badge>
  : r.paid > 0 ? <Badge tone="info">Part paid</Badge>
  : <Badge>Nothing paid</Badge>;

function CollectionTable({ tenantId, termId, filter, onFilter, cls, classPages, onClass, allCount, query, onQuery, figures, money, onRecord, onSellUniform, onOpenInvoice, onPrintInvoice }: {
  tenantId: string; termId: string; filter: CollectionFilter; onFilter: (f: CollectionFilter) => void;
  /** The class shown (its name as the invoices hold it, "—" for none), or null for every class. */
  cls: string | null;
  /** A page per class the term's invoices are in (empty until they are read). */
  classPages: readonly ClassPage[];
  onClass: (key: string | null) => void;
  /** Every invoice of the term, beside "All classes". */
  allCount: number | null;
  query: string; onQuery: (q: string) => void;
  /** The status counts and the line over the list: the class shown's figures, or the whole term's. */
  figures: ReturnType<typeof termFigures> | null;
  money: (c: number) => string; onRecord: (r: CollectionRow) => void;
  /** Sell uniform onto this learner's invoice. Absent where the button is not shown. */
  onSellUniform?: (r: CollectionRow) => void;
  /** Open this learner's invoice to change its due date, add or cancel a charge, change its total or void it. Absent where the button is not shown. */
  onOpenInvoice?: (r: CollectionRow) => void;
  /** Print this learner's invoice. Absent where the button is not shown. */
  onPrintInvoice?: (r: CollectionRow) => void;
}) {
  const [typed, setTyped] = useState(query);
  const q = query.trim();
  const [total, setTotal] = useState(0);
  // the last page's error (a 416 when a filter left fewer pages) sends the list back to page 1
  const [pageError, setPageError] = useState<Error | null>(null);
  const paging = usePaging(total, `${filter}|${q}|${cls ?? ""}`, 25, pageError);
  const page = useQuery(feesKey(tenantId, "collection", termId, filter, q, cls ?? "", paging.offset, paging.size),
    () => fetchCollectionPage(tenantId, termId, { filter, query: q, cls, offset: paging.offset, limit: paging.size }), { staleTime: 30_000 });
  if (page.data && page.data.total !== total) setTotal(page.data.total);
  if (page.error !== pageError) setPageError(page.error);
  const count = (f: CollectionFilter) => !figures ? null
    : f === "all" ? figures.invoices : f === "paid" ? figures.paid : f === "owing" ? figures.owing : f === "overdue" ? figures.overdue
    : f === "part_paid" ? figures.partPaid : figures.nothingPaid;
  const className = cls !== null ? classLabelOf(classPages, cls) : null;

  return (
    <section id="fee-collection" className="grid scroll-mt-4 gap-2">
      <div className="flex flex-wrap items-center gap-3">
        <h2 className="mr-auto text-body font-semibold">Learners and invoices{className ? ` · ${className}` : ""}</h2>
        <div role="group" aria-label="Status" className="flex flex-wrap rounded-md border border-[#D3DAD5] bg-white p-0.5">
          {COLLECTION_FILTERS.map((f) => (
            <button key={f.key} type="button" aria-pressed={filter === f.key} onClick={() => onFilter(f.key)} className="rounded px-3 py-1.5 text-small"
              style={filter === f.key ? { background: "#17402A", color: "#fff", fontWeight: 600 } : {}}>
              {f.label}{count(f.key) != null ? ` · ${count(f.key)!.toLocaleString()}` : ""}
            </button>
          ))}
        </div>
        <form onSubmit={(e) => { e.preventDefault(); onQuery(typed); }} className="flex w-full min-w-0 gap-2 sm:w-auto">
          <input value={typed} onChange={(e) => setTyped(e.target.value)} placeholder={className ? `Learner in ${className}` : "Learner, admission no. or class"} aria-label="Search learners"
            className="min-w-0 flex-1 rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small outline-none sm:w-56 sm:flex-none" />
          <Button type="submit">Search</Button>
          {q && <Button onClick={() => { setTyped(""); onQuery(""); }}>Clear</Button>}
        </form>
      </div>
      {classPages.length > 1 && (
        <ClassPages pages={classPages} value={cls} onChange={onClass} total={allCount ?? undefined} label="Classes on this list" />
      )}
      {className && figures && figures.invoices > 0 && (
        <p className="text-[12.5px] text-ink-muted">
          {className}: {figures.invoices.toLocaleString()} learner{figures.invoices === 1 ? "" : "s"} billed {money(figures.billed)}, {money(figures.collected)} paid, {money(figures.outstanding)} still owed.
        </p>
      )}
      {page.error ? <SectionError what="load the invoices" error={page.error} onRetry={page.retry} />
        : page.loading ? <TableSkeleton rows={8} /> : (
          <DataTable
            columns={[
              { key: "name", header: "Learner", width: "1.6fr", render: (r: CollectionRow) => {
                // on a class's page the class goes without saying
                const sub = [r.admissionNo ? `ADM ${r.admissionNo}` : null, cls === null ? r.cls : null].filter(Boolean).join(" · ");
                return onOpenInvoice
                  ? <LearnerName name={r.studentName} sub={sub} hint={feesHint(r.studentName)} onOpen={() => onOpenInvoice(r)} />
                  : <Cell sub={sub}>{r.studentName}</Cell>;
              } },
              { key: "billed", header: "Billed", align: "right", render: (r: CollectionRow) => <Cell sub={r.charges > 0 ? `incl. ${money(r.charges)} charges` : undefined}><Mono>{money(r.total)}</Mono></Cell> },
              { key: "paid", header: "Paid", align: "right", render: (r: CollectionRow) => <Mono>{money(r.paid)}</Mono> },
              { key: "bal", header: "Balance", align: "right", render: (r: CollectionRow) => r.total > r.paid ? <span className="font-mono text-[12.5px] font-medium text-warn-ink">{money(r.total - r.paid)}</span> : <span className="text-ink-faint">—</span> },
              { key: "due", header: "Due", align: "right", width: "0.8fr", render: (r: CollectionRow) => <span className="whitespace-nowrap text-[13px]">{r.dueOn ? formatShortDate(r.dueOn) : "—"}</span> },
              { key: "st", header: "Status", width: "1.15fr", render: STATUS_BADGE },
              // One line per learner: Record payment while something is owed, and the invoice's other actions in a menu (the name opens the
              // invoice too). Four buttons used to wrap onto two lines on every unpaid row.
              { key: "pay", header: "", align: "right", width: "1.6fr", render: (r: CollectionRow) => {
                const more: MenuItem[] = [
                  ...(onOpenInvoice ? [{ key: "open", label: "Open invoice", hint: "Fees, charges, payments and changes", onSelect: () => onOpenInvoice(r) }] : []),
                  ...(onPrintInvoice ? [{ key: "print", label: "Print invoice", onSelect: () => onPrintInvoice(r) }] : []),
                  ...(onSellUniform ? [{ key: "uniform", label: "Sell uniform", hint: "Added to this invoice", onSelect: () => onSellUniform(r) }] : []),
                ];
                return (
                  <span className="flex flex-nowrap items-center justify-end gap-2">
                    {r.status !== "paid" && <Button className="whitespace-nowrap" onClick={() => onRecord(r)} aria-label={`Record payment for ${r.studentName}`}>Record payment</Button>}
                    {more.length > 0 && <MenuButton small label="More" ariaLabel={`More for ${r.studentName}`} width={232} groups={[{ items: more }]} />}
                  </span>
                );
              } },
            ]}
            rows={page.data?.rows ?? []}
            rowKey={(r) => r.id}
            minWidth="900px"
            pageSize={0}
            empty={q ? (className
              ? { title: `Nobody in ${className} matches`, body: "Try a learner's name or admission number, or look in every class.", action: <Button onClick={() => onClass(null)}>Search every class</Button> }
              : { title: "Nobody matches", body: "Try a learner's name, admission number or class." })
              : { title: filter === "all" ? "No invoices yet" : "No one in this list", body: filter === "all" ? "Bill learners to create this term's invoices." : className ? `Nobody in ${className} is in this list. Try another status or another class.` : "Try another status." }}
          />
        )}
      {total > 0 && <Pagination {...paging.props} total={total} />}
      <ClassStep pages={classPages} value={cls} onChange={onClass} />
    </section>
  );
}
