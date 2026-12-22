import { useEffect, useMemo, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import {
  apiAllocateBoarding,
  apiCarryForwardArrears,
  apiCreateBoardingHouse,
  apiCreateExeat,
  apiCreateLibraryBook,
  apiCreateReportExport,
  apiDownloadFullSchoolExport,
  apiFetchNemisExport,
  apiFetchRetentionPolicy,
  apiImportArrears,
  apiIssueLibraryLoan,
  apiListBoardingAllocations,
  apiListBoardingHouses,
  apiListExeats,
  apiListLibraryBooks,
  apiListLibraryLoans,
  apiListReportExports,
  apiReportExportDownloadUrl,
  apiReturnLibraryLoan,
  apiSaveRetentionPolicy,
  apiTransitionExeat,
  apiUpdateLearnerNemis,
  apiVacateBoardingAllocation,
  formatMoney,
  listAcademicTerms,
  listAcademicYears,
  parseArrearsImportCsv,
  termFromApi,
  today,
  userMessage,
  type BoardingAllocation,
  type BoardingHouse,
  type ExeatStatus,
  type ExeatTransitionRequest,
  type LearnerExeat,
  type LibraryBook,
  type LibraryLoan,
  type NemisLearnerRow,
  type ReportExportFormat,
  type ReportExportJob,
  type SchoolRetentionPolicy,
  type SchoolRetentionPolicyRequest,
  type Tenant,
  type Term,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge, type Tone } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { SelectField, TextField } from "../../components/ui/Field";
import { Modal } from "../../components/ui/Modal";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { useTenantSession } from "../../lib/sessionContext";

type OperationsTab = "exeats" | "library" | "boarding" | "nemis";

const TABS: { key: OperationsTab; label: string }[] = [
  { key: "exeats", label: "Exeats" },
  { key: "library", label: "Library" },
  { key: "boarding", label: "Boarding" },
  { key: "nemis", label: "NEMIS" },
];

const EXEAT_STATUS_TONE: Record<ExeatStatus, Tone> = {
  requested: "info",
  approved: "ok",
  out: "warn",
  returned: "muted",
  rejected: "warn",
  cancelled: "muted",
};

const EXEAT_TRANSITION_LABEL: Record<ExeatTransitionRequest["status"], string> = {
  approved: "Approve",
  rejected: "Reject",
  out: "Mark out",
  returned: "Mark returned",
  cancelled: "Cancel",
};

const LOAN_STATUS_TONE: Record<LibraryLoan["status"], Tone> = {
  borrowed: "info",
  returned: "ok",
  lost: "warn",
};

const RETENTION_FIELDS: { key: keyof Omit<SchoolRetentionPolicyRequest, "auto_archive_enabled">; label: string }[] = [
  { key: "audit_retention_days", label: "Audit log retention (days)" },
  { key: "attendance_retention_days", label: "Attendance register retention (days)" },
  { key: "finance_retention_days", label: "Finance & fee records (days)" },
  { key: "learner_records_retention_days", label: "Learner & academic records (days)" },
  { key: "visitor_log_retention_days", label: "Visitor log retention (days)" },
];

const DEFAULT_RETENTION_FORM: SchoolRetentionPolicyRequest = {
  audit_retention_days: 2555,
  attendance_retention_days: 1825,
  finance_retention_days: 2555,
  learner_records_retention_days: 3650,
  visitor_log_retention_days: 365,
  auto_archive_enabled: false,
};

function csvEscape(value: string | null | undefined): string {
  const s = value ?? "";
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

/** RFC-4180 CSV export of NEMIS learner identifiers and sync timestamps. */
export function nemisCsv(rows: readonly NemisLearnerRow[]): string {
  const header = "admission_no,full_name,gender,date_of_birth,upi_no,birth_cert_no,nemis_synced_at";
  const lines = rows.map((r) => [
    csvEscape(r.admission_no),
    csvEscape(r.full_name),
    csvEscape(r.gender ?? ""),
    csvEscape(r.date_of_birth ?? ""),
    csvEscape(r.upi_no ?? ""),
    csvEscape(r.birth_cert_no ?? ""),
    csvEscape(r.nemis_synced_at ?? ""),
  ].join(","));
  return [header, ...lines].join("\r\n");
}

/** Allowed next states for an exeat pass. */
export function allowedExeatTransitions(status: ExeatStatus): readonly ExeatTransitionRequest["status"][] {
  switch (status) {
    case "requested":
      return ["approved", "rejected", "cancelled"];
    case "approved":
      return ["out", "cancelled"];
    case "out":
      return ["returned"];
    case "rejected":
    case "returned":
    case "cancelled":
      return [];
  }
}

function downloadBlobFile(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement("a");
  anchor.href = url;
  anchor.download = filename;
  document.body.appendChild(anchor);
  anchor.click();
  anchor.remove();
  URL.revokeObjectURL(url);
}

function downloadCsvFile(text: string, filename: string): void {
  downloadBlobFile(new Blob([text], { type: "text/csv;charset=utf-8" }), filename);
}

function policyToForm(p: SchoolRetentionPolicy): SchoolRetentionPolicyRequest {
  return {
    audit_retention_days: p.audit_retention_days,
    attendance_retention_days: p.attendance_retention_days,
    finance_retention_days: p.finance_retention_days,
    learner_records_retention_days: p.learner_records_retention_days,
    visitor_log_retention_days: p.visitor_log_retention_days,
    auto_archive_enabled: p.auto_archive_enabled,
  };
}

function localDatetimeNow(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function toIsoDateTime(value: string): string {
  const parsed = new Date(value);
  return Number.isFinite(parsed.getTime()) ? parsed.toISOString() : new Date().toISOString();
}

function shortDateTime(iso: string | null | undefined): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return iso;
  return d.toLocaleString("en-GB", { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

function makeIdempotencyKey(): string {
  if (typeof crypto !== "undefined" && typeof crypto.randomUUID === "function") {
    return `arrears-import-${crypto.randomUUID()}`;
  }
  return `arrears-import-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 12)}`;
}

/** School data retention settings and full-school data export panel (`FIG-1883`). */
export function DataRetentionCard({ tenantId }: { tenantId: string }) {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data: policy, loading, error } = useAsync(() => apiFetchRetentionPolicy(tenantId), [tenantId, reloadKey]);
  const {
    data: exportJobs,
    loading: exportsLoading,
  } = useAsync(() => apiListReportExports(tenantId), [tenantId, reloadKey]);
  const [form, setForm] = useState<SchoolRetentionPolicyRequest>(DEFAULT_RETENTION_FORM);
  const [saving, setSaving] = useState(false);
  const [exportFormat, setExportFormat] = useState<"csv" | "json" | "xlsx">("csv");
  const [exporting, setExporting] = useState(false);
  const [downloadingJobId, setDownloadingJobId] = useState<string | null>(null);

  useEffect(() => {
    if (policy) setForm(policyToForm(policy));
  }, [policy]);

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    for (const f of RETENTION_FIELDS) {
      const val = Number(form[f.key]);
      if (!Number.isInteger(val) || val < 30 || val > 36500) {
        toast(`${f.label} must be between 30 and 36500 days.`, "error");
        return;
      }
    }
    setSaving(true);
    try {
      const saved = await apiSaveRetentionPolicy(tenantId, form);
      setForm(policyToForm(saved));
      toast("Data retention policy saved.");
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSaving(false);
    }
  }

  async function handleFullExportDownload() {
    setExporting(true);
    try {
      if (exportFormat === "xlsx") {
        await apiCreateReportExport(tenantId, { dataset: "full_school", format: "xlsx" as ReportExportFormat });
        toast("Queued full school XLSX export. Download from the list below when ready.");
        setReloadKey((k) => k + 1);
      } else {
        const blob = await apiDownloadFullSchoolExport(tenantId, exportFormat);
        downloadBlobFile(blob, `full-school-export-${today()}.${exportFormat}`);
        toast(`Full school ${exportFormat.toUpperCase()} export downloaded.`);
      }
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setExporting(false);
    }
  }

  async function handleQueueExportJob() {
    setExporting(true);
    try {
      await apiCreateReportExport(tenantId, { dataset: "full_school", format: exportFormat });
      toast(`Queued full school ${exportFormat.toUpperCase()} export.`);
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setExporting(false);
    }
  }

  async function handleDownloadJob(job: ReportExportJob) {
    setDownloadingJobId(job.id);
    try {
      const res = await apiReportExportDownloadUrl(tenantId, job.id);
      if (res.url) {
        window.open(res.url, "_blank", "noopener,noreferrer");
      } else {
        toast("Export file download is not available yet.", "error");
      }
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setDownloadingJobId(null);
    }
  }

  const fullSchoolJobs = (exportJobs ?? []).filter((j) => j.dataset === "full_school").slice(0, 5);

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-5" aria-label="Data retention policy">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[14px] font-semibold">Data retention policy</h2>
          <p className="mt-1 text-[12.5px] leading-relaxed text-ink-muted">
            Configure how long audit, attendance, finance, learner, and visitor records are retained on the API build.
            When automatic archiving is enabled, completed visitor logs are purged, departed learners past the learner
            retention window are anonymised in place, and old attendance registers are pruned. Bus GPS history expires
            automatically after 30 days; financial and audit ledgers are never auto-deleted.
          </p>
        </div>
        {policy && (
          <Badge tone={policy.is_default ? "muted" : "ok"}>
            {policy.is_default ? "Default policy" : "Custom policy"}
          </Badge>
        )}
      </div>

      {error ? (
        <p className="mt-3 text-[12.5px] text-warn-ink">Could not load retention policy: {userMessage(error)}</p>
      ) : loading && !policy ? (
        <div className="mt-3">
          <TableSkeleton rows={3} />
        </div>
      ) : (
        <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-4">
          <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-3">
            {RETENTION_FIELDS.map((field) => (
              <TextField
                key={field.key}
                id={`retention-${field.key}`}
                label={field.label}
                type="number"
                min={30}
                max={36500}
                mono
                value={String(form[field.key])}
                onChange={(e) => {
                  const n = Number(e.target.value);
                  setForm((prev) => ({ ...prev, [field.key]: Number.isFinite(n) ? n : prev[field.key] }));
                }}
              />
            ))}
          </div>

          <div className="flex flex-wrap items-center justify-between gap-3 border-t border-line-soft pt-3">
            <label className="flex items-center gap-2 text-[13px] font-medium text-ink">
              <input
                type="checkbox"
                checked={form.auto_archive_enabled}
                onChange={(e) => setForm((prev) => ({ ...prev, auto_archive_enabled: e.target.checked }))}
                style={{ accentColor: "#17402A" }}
              />
              Enable automatic archiving after retention window
            </label>
            <div className="flex items-center gap-3">
              {policy?.updated_at && (
                <span className="font-mono text-[11px] text-ink-faint">Updated {shortDateTime(policy.updated_at)}</span>
              )}
              <Button type="submit" variant="primary" disabled={saving}>
                {saving ? "Saving…" : "Save retention policy"}
              </Button>
            </div>
          </div>
        </form>
      )}

      <div className="mt-5 border-t border-line-soft pt-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h3 className="text-[13.5px] font-semibold">Full school data export</h3>
            <p className="mt-0.5 text-[12px] text-ink-muted">
              Download or queue a school-wide archive of structure, staff, learners, guardians, enrolments, marks,
              attendance, invoices, payments, boarding, exeats, library loans, and summaries. Excel (.xlsx) gives one
              sheet per area; JSON gives structured records.
            </p>
          </div>
          <div className="flex flex-wrap items-center gap-2">
            <select
              aria-label="Full school export format"
              value={exportFormat}
              onChange={(e) => setExportFormat(e.target.value as "csv" | "json" | "xlsx")}
              className="rounded-lg border border-line bg-white px-2.5 py-1.5 text-[12.5px] text-ink"
            >
              <option value="csv">CSV</option>
              <option value="json">JSON</option>
              <option value="xlsx">Excel (.xlsx)</option>
            </select>
            <Button onClick={() => void handleFullExportDownload()} disabled={exporting} variant="primary">
              {exporting ? "Working…" : exportFormat === "xlsx" ? "Queue XLSX export" : `Download ${exportFormat.toUpperCase()}`}
            </Button>
            {exportFormat !== "xlsx" && (
              <Button onClick={() => void handleQueueExportJob()} disabled={exporting}>
                Queue job
              </Button>
            )}
          </div>
        </div>

        {!exportsLoading && fullSchoolJobs.length > 0 && (
          <div className="mt-3 space-y-1.5">
            {fullSchoolJobs.map((job) => (
              <div key={job.id} className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-line-soft px-3 py-2 text-[12px]">
                <div className="flex items-center gap-2">
                  <Badge tone={job.status === "completed" ? "ok" : job.status === "failed" || job.status === "expired" ? "warn" : "info"}>
                    {job.status}
                  </Badge>
                  <span className="font-mono text-[11.5px] text-ink">{job.file_name ?? `full_school.${job.format}`}</span>
                  <span className="text-ink-faint">Requested {shortDateTime(job.created_at)}</span>
                </div>
                {job.status === "completed" && (
                  <Button disabled={downloadingJobId === job.id} onClick={() => void handleDownloadJob(job)}>
                    {downloadingJobId === job.id ? "Preparing…" : "Download"}
                  </Button>
                )}
              </div>
            ))}
          </div>
        )}
      </div>
    </section>
  );
}

/** Modal for carrying forward unpaid balances from an earlier term into a target term invoice. */
export function ArrearsCarryForwardModal({
  open,
  onClose,
  tenantId,
  currentTermId,
  country,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  tenantId: string;
  currentTermId: string;
  country: Tenant["country"];
  onDone: () => void;
}) {
  const toast = useToast();
  const { data: terms, loading, error } = useAsync(async () => {
    if (!open) return [] as Term[];
    const [years, rawTerms] = await Promise.all([listAcademicYears(tenantId), listAcademicTerms(tenantId)]);
    const yearById = new Map(years.map((y) => [y.id, y]));
    return rawTerms
      .map((t) => termFromApi(t, yearById.get(t.academic_year_id), tenantId))
      .sort((a, b) => b.starts_on.localeCompare(a.starts_on));
  }, [open, tenantId]);

  const [sourceTermId, setSourceTermId] = useState("");
  const [targetTermId, setTargetTermId] = useState(currentTermId);
  const [dueOn, setDueOn] = useState(() => today());
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    if (!open) return;
    setTargetTermId(currentTermId);
    setDueOn(today());
    setReason("");
  }, [open, currentTermId]);

  useEffect(() => {
    if (!open || !terms || terms.length === 0) return;
    const target = targetTermId || currentTermId;
    const candidate = terms.find((t) => t.id !== target);
    setSourceTermId((prev) => (prev && prev !== target ? prev : (candidate?.id ?? "")));
  }, [open, terms, targetTermId, currentTermId]);

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!sourceTermId || !targetTermId) {
      toast("Select both a source term and a target term.", "error");
      return;
    }
    if (sourceTermId === targetTermId) {
      toast("Source and target terms must be different.", "error");
      return;
    }
    if (!dueOn) {
      toast("Choose a due date for carried-forward balances.", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiCarryForwardArrears(tenantId, {
        source_term_id: sourceTermId,
        target_term_id: targetTermId,
        due_on: dueOn,
        reason: reason.trim() || undefined,
      });
      toast(`Carried forward ${res.created} arrears (${formatMoney(res.total_minor, country)}), skipped ${res.skipped}.`);
      onDone();
      onClose();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  }

  const termOptions = (terms ?? []).map((t) => ({
    value: t.id,
    label: `${t.name} (${t.starts_on})`,
  }));

  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Finance · Arrears"
      title="Carry forward arrears"
      blurb="Move unpaid balances from a prior term onto the selected term's learner invoices."
    >
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load academic terms: {userMessage(error)}</p>
      ) : loading ? (
        <TableSkeleton rows={3} />
      ) : termOptions.length < 2 ? (
        <p className="text-[13px] text-ink-muted">
          At least two academic terms are needed before arrears can be carried forward from one term to another.
        </p>
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <SelectField
            id="arrears-source-term"
            label="Source term (unpaid balances)"
            value={sourceTermId}
            onChange={(e) => setSourceTermId(e.target.value)}
            options={termOptions}
          />
          <SelectField
            id="arrears-target-term"
            label="Target term (receive arrears)"
            value={targetTermId}
            onChange={(e) => setTargetTermId(e.target.value)}
            options={termOptions}
          />
          <TextField
            id="arrears-due-on"
            label="Due date"
            type="date"
            value={dueOn}
            onChange={(e) => setDueOn(e.target.value)}
          />
          <TextField
            id="arrears-reason"
            label="Note (optional)"
            placeholder="e.g. Prior term fee balance"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={submitting}>
              {submitting ? "Carrying forward…" : "Carry forward arrears"}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/** Modal for bulk importing prior arrears from a CSV file or pasted CSV rows (`FIG-1883`). */
export function ArrearsImportModal({
  open,
  onClose,
  tenantId,
  currentTermId,
  country,
  onDone,
}: {
  open: boolean;
  onClose: () => void;
  tenantId: string;
  currentTermId: string;
  country: Tenant["country"];
  onDone: () => void;
}) {
  const toast = useToast();
  const { data: terms, loading, error } = useAsync(async () => {
    if (!open) return [] as Term[];
    const [years, rawTerms] = await Promise.all([listAcademicYears(tenantId), listAcademicTerms(tenantId)]);
    const yearById = new Map(years.map((y) => [y.id, y]));
    return rawTerms
      .map((t) => termFromApi(t, yearById.get(t.academic_year_id), tenantId))
      .sort((a, b) => b.starts_on.localeCompare(a.starts_on));
  }, [open, tenantId]);

  const [targetTermId, setTargetTermId] = useState(currentTermId);
  const [dueOn, setDueOn] = useState(() => today());
  const [reason, setReason] = useState("Opening arrears balance");
  const [csvText, setCsvText] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [idempotencyKey, setIdempotencyKey] = useState<string>(() => makeIdempotencyKey());
  const [skipSummary, setSkipSummary] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTargetTermId(currentTermId);
    setDueOn(today());
    setReason("Opening arrears balance");
    setCsvText("");
    setSkipSummary(null);
    setIdempotencyKey(makeIdempotencyKey());
  }, [open, currentTermId]);

  useEffect(() => {
    if (!open) return;
    setIdempotencyKey(makeIdempotencyKey());
    setSkipSummary(null);
  }, [open, targetTermId, dueOn, reason, csvText]);

  const parsed = useMemo(() => parseArrearsImportCsv(csvText), [csvText]);
  const totalMinor = useMemo(() => parsed.rows.reduce((sum, r) => sum + r.amount_minor, 0), [parsed.rows]);

  async function handleFileSelect(file: File | undefined) {
    if (!file) return;
    const text = await file.text();
    setCsvText(text);
  }

  async function handleSubmit(e: FormEvent) {
    e.preventDefault();
    if (!targetTermId) {
      toast("Select a target term for the imported arrears.", "error");
      return;
    }
    if (!dueOn) {
      toast("Choose a due date.", "error");
      return;
    }
    if (parsed.rows.length === 0) {
      toast("Add at least one valid CSV arrears row before importing.", "error");
      return;
    }
    if (parsed.errors.length > 0) {
      toast("Fix the highlighted CSV row errors before importing.", "error");
      return;
    }
    setSubmitting(true);
    try {
      const res = await apiImportArrears(
        tenantId,
        {
          term_id: targetTermId,
          due_on: dueOn,
          reason: reason.trim() || undefined,
          items: parsed.rows,
        },
        { idempotencyKey },
      );
      if (res.imported === 0 && res.skipped > 0) {
        const preview = res.skipped_items
          .slice(0, 3)
          .map((s) => `${s.reference}: ${s.reason}`)
          .join("; ");
        setSkipSummary(`No new charges added — ${res.skipped} skipped (${preview}).`);
        toast(`Skipped ${res.skipped} duplicate or unmatched rows.`, "error");
        return;
      }
      const skipNote = res.skipped > 0 ? `, skipped ${res.skipped}` : "";
      toast(`Imported ${res.imported} arrears (${formatMoney(res.total_minor, country)})${skipNote}.`);
      onDone();
      onClose();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  }

  const termOptions = (terms ?? []).map((t) => ({
    value: t.id,
    label: `${t.name} (${t.starts_on})`,
  }));

  return (
    <Modal
      open={open}
      onClose={onClose}
      eyebrow="Finance · Arrears"
      title="Import arrears (CSV)"
      blurb="Upload or paste learner arrears as admission_no,amount_kes[,reason] (up to 200 learners per batch). Duplicate rows for the same learner, term, amount, and reason are skipped automatically."
    >
      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load academic terms: {userMessage(error)}</p>
      ) : loading ? (
        <TableSkeleton rows={3} />
      ) : (
        <form onSubmit={(e) => void handleSubmit(e)} className="space-y-4">
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              id="arrears-import-term"
              label="Target term"
              value={targetTermId}
              onChange={(e) => setTargetTermId(e.target.value)}
              options={termOptions}
            />
            <TextField
              id="arrears-import-due-on"
              label="Due date"
              type="date"
              value={dueOn}
              onChange={(e) => setDueOn(e.target.value)}
            />
          </div>
          <TextField
            id="arrears-import-reason"
            label="Default reason"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
          />
          <div className="space-y-1.5">
            <label htmlFor="arrears-import-file" className="block text-[12px] font-medium text-ink-muted">
              CSV file (optional)
            </label>
            <input
              id="arrears-import-file"
              type="file"
              accept=".csv,text/csv"
              onChange={(e) => void handleFileSelect(e.target.files?.[0])}
              className="block w-full text-[12.5px] text-ink-muted"
            />
          </div>
          <div className="space-y-1.5">
            <label htmlFor="arrears-import-csv" className="block text-[12px] font-medium text-ink-muted">
              CSV rows (admission_no, amount_kes, reason)
            </label>
            <textarea
              id="arrears-import-csv"
              rows={5}
              value={csvText}
              onChange={(e) => setCsvText(e.target.value)}
              placeholder={"admission_no,amount_kes,reason\nADM-001,1500,Term 2 arrears"}
              className="w-full rounded-lg border border-line bg-white px-3 py-2 font-mono text-[12px] text-ink"
            />
          </div>
          {(parsed.rows.length > 0 || parsed.errors.length > 0) && (
            <div className="rounded-lg border border-line-soft bg-[#FAFBFA] p-3 text-[12px] space-y-1">
              <div className="font-medium text-ink">
                Ready: {parsed.rows.length} {parsed.rows.length === 1 ? "learner" : "learners"} · Total{" "}
                <span className="font-mono">{formatMoney(totalMinor, country)}</span>
              </div>
              {parsed.errors.length > 0 && (
                <ul className="list-disc pl-4 text-warn-ink">
                  {parsed.errors.slice(0, 5).map((msg, idx) => (
                    <li key={idx}>{msg}</li>
                  ))}
                </ul>
              )}
            </div>
          )}
          {skipSummary && (
            <div className="rounded-lg border border-line bg-[#FFFBEB] p-3 text-[12px] text-warn-ink">
              {skipSummary}
            </div>
          )}
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={onClose}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={submitting || parsed.rows.length === 0 || parsed.errors.length > 0}>
              {submitting ? "Importing…" : `Import ${parsed.rows.length || ""} arrears`}
            </Button>
          </div>
        </form>
      )}
    </Modal>
  );
}

/**
 * School operations workbench for FIG-1883 API modules:
 * Exeats, Library books/loans, Boarding houses/allocations, and NEMIS export/edit.
 */
export function SchoolOperations() {
  const toast = useToast();
  const { tenant } = useTenantSession();
  const [params, setParams] = useSearchParams();
  const tab = (TABS.find((t) => t.key === params.get("tab"))?.key ?? "exeats") as OperationsTab;
  const setTab = (nextTab: OperationsTab) => {
    const next = new URLSearchParams(params);
    next.set("tab", nextTab);
    setParams(next, { replace: true });
  };

  const [reloadKey, setReloadKey] = useState(0);
  const [exeatFilter, setExeatFilter] = useState<string>("all");

  const { data: learners, loading: learnersLoading } = useAsync(
    () => apiFetchNemisExport(tenant.id),
    [tenant.id, reloadKey],
  );
  const { data: exeats, loading: exeatsLoading, error: exeatsError } = useAsync(
    () => (tab === "exeats" ? apiListExeats(tenant.id, exeatFilter === "all" ? undefined : exeatFilter as ExeatStatus) : Promise.resolve([] as LearnerExeat[])),
    [tenant.id, tab, exeatFilter, reloadKey],
  );
  const { data: books, loading: booksLoading, error: booksError } = useAsync(
    () => (tab === "library" ? apiListLibraryBooks(tenant.id) : Promise.resolve([] as LibraryBook[])),
    [tenant.id, tab, reloadKey],
  );
  const { data: loans, loading: loansLoading, error: loansError } = useAsync(
    () => (tab === "library" ? apiListLibraryLoans(tenant.id) : Promise.resolve([] as LibraryLoan[])),
    [tenant.id, tab, reloadKey],
  );
  const { data: houses, loading: housesLoading, error: housesError } = useAsync(
    () => (tab === "boarding" ? apiListBoardingHouses(tenant.id) : Promise.resolve([] as BoardingHouse[])),
    [tenant.id, tab, reloadKey],
  );
  const { data: allocations, loading: allocationsLoading, error: allocationsError } = useAsync(
    () => (tab === "boarding" ? apiListBoardingAllocations(tenant.id) : Promise.resolve([] as BoardingAllocation[])),
    [tenant.id, tab, reloadKey],
  );

  const reload = () => setReloadKey((k) => k + 1);
  const learnerOptions = useMemo(
    () => (learners ?? []).map((l) => ({ value: l.id, label: `${l.full_name} (${l.admission_no})` })),
    [learners],
  );

  return (
    <>
      <PageHead
        eyebrow="School · operations"
        title="School operations"
        blurb="Exeat passes, library catalogue & loans, boarding houses & beds, and NEMIS learner export."
      />

      <div className="border-b border-line bg-white px-7">
        <div role="tablist" aria-label="Operations sections" className="flex gap-1">
          {TABS.map((t) => (
            <button
              key={t.key}
              type="button"
              role="tab"
              aria-selected={tab === t.key}
              onClick={() => setTab(t.key)}
              className="-mb-px border-b-2 px-3 py-3 text-[13px] font-medium"
              style={{ borderColor: tab === t.key ? "#F26A1B" : "transparent", color: tab === t.key ? "#17402A" : "#5F6B62" }}
            >
              {t.label}
            </button>
          ))}
        </div>
      </div>

      <div className="space-y-6 px-7 py-6">
        {tab === "exeats" && (
          <ExeatsSection
            tenantId={tenant.id}
            exeats={exeats ?? []}
            loading={exeatsLoading}
            error={exeatsError}
            filter={exeatFilter}
            onFilter={setExeatFilter}
            learnerOptions={learnerOptions}
            onChanged={reload}
            toast={toast}
          />
        )}

        {tab === "library" && (
          <LibrarySection
            tenantId={tenant.id}
            books={books ?? []}
            loans={loans ?? []}
            loading={booksLoading || loansLoading}
            error={booksError ?? loansError}
            learnerOptions={learnerOptions}
            onChanged={reload}
            toast={toast}
          />
        )}

        {tab === "boarding" && (
          <BoardingSection
            tenantId={tenant.id}
            houses={houses ?? []}
            allocations={allocations ?? []}
            loading={housesLoading || allocationsLoading}
            error={housesError ?? allocationsError}
            learnerOptions={learnerOptions}
            onChanged={reload}
            toast={toast}
          />
        )}

        {tab === "nemis" && (
          <NemisSection
            tenantId={tenant.id}
            schoolSlug={tenant.slug}
            rows={learners ?? []}
            loading={learnersLoading}
            onChanged={reload}
            toast={toast}
          />
        )}
      </div>
    </>
  );
}

function ExeatsSection({
  tenantId,
  exeats,
  loading,
  error,
  filter,
  onFilter,
  learnerOptions,
  onChanged,
  toast,
}: {
  tenantId: string;
  exeats: LearnerExeat[];
  loading: boolean;
  error: Error | null;
  filter: string;
  onFilter: (next: string) => void;
  learnerOptions: { value: string; label: string }[];
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
}) {
  const [open, setOpen] = useState(false);
  const [learnerId, setLearnerId] = useState("");
  const [reason, setReason] = useState("");
  const [destination, setDestination] = useState("");
  const [guardianContact, setGuardianContact] = useState("");
  const [departureAt, setDepartureAt] = useState(() => localDatetimeNow());
  const [expectedReturnAt, setExpectedReturnAt] = useState(() => localDatetimeNow());
  const [submitting, setSubmitting] = useState(false);
  const [busyId, setBusyId] = useState<string | null>(null);

  useEffect(() => {
    if (!learnerId && learnerOptions.length > 0) setLearnerId(learnerOptions[0]!.value);
  }, [learnerId, learnerOptions]);

  async function handleCreate(e: FormEvent) {
    e.preventDefault();
    if (!learnerId || !reason.trim() || !destination.trim()) {
      toast("Choose a learner, reason, and destination.", "error");
      return;
    }
    setSubmitting(true);
    try {
      await apiCreateExeat(tenantId, {
        learner_id: learnerId,
        reason: reason.trim(),
        destination: destination.trim(),
        guardian_contact: guardianContact.trim() || null,
        departure_at: toIsoDateTime(departureAt),
        expected_return_at: toIsoDateTime(expectedReturnAt),
      });
      toast("Exeat request recorded.");
      setOpen(false);
      setReason("");
      setDestination("");
      setGuardianContact("");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSubmitting(false);
    }
  }

  async function transition(exeatId: string, status: ExeatTransitionRequest["status"]) {
    setBusyId(exeatId);
    try {
      await apiTransitionExeat(tenantId, exeatId, { status });
      toast(`Exeat updated to ${status}.`);
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setBusyId(null);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <label htmlFor="exeat-status-filter" className="text-[12.5px] font-medium text-ink-muted">Status</label>
          <select
            id="exeat-status-filter"
            value={filter}
            onChange={(e) => onFilter(e.target.value)}
            className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-small"
          >
            <option value="all">All</option>
            <option value="requested">Requested</option>
            <option value="approved">Approved</option>
            <option value="out">Out</option>
            <option value="returned">Returned</option>
            <option value="rejected">Rejected</option>
            <option value="cancelled">Cancelled</option>
          </select>
        </div>
        <Button variant="primary" onClick={() => setOpen(true)} disabled={learnerOptions.length === 0}>
          + New exeat
        </Button>
      </div>

      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load exeats: {userMessage(error)}</p>
      ) : loading ? (
        <TableSkeleton rows={4} />
      ) : exeats.length === 0 ? (
        <p className="rounded-xl border border-line bg-white p-6 text-[13px] text-ink-muted">No exeat requests match this filter.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-white">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-line bg-[#FAFBFA] text-[11.5px] uppercase tracking-wider text-ink-faint">
              <tr>
                <th className="px-4 py-3">Learner</th>
                <th className="px-4 py-3">Destination & reason</th>
                <th className="px-4 py-3">Window</th>
                <th className="px-4 py-3">Status</th>
                <th className="px-4 py-3 text-right">Actions</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-soft">
              {exeats.map((x) => {
                const nextStates = allowedExeatTransitions(x.status);
                return (
                  <tr key={x.id}>
                    <td className="px-4 py-3 font-medium">{x.learner_name ?? x.learner_id}</td>
                    <td className="px-4 py-3">
                      <div>{x.destination}</div>
                      <div className="text-[12px] text-ink-muted">{x.reason}</div>
                    </td>
                    <td className="px-4 py-3 font-mono text-[11.5px] text-ink-muted">
                      {shortDateTime(x.departure_at)} → {shortDateTime(x.expected_return_at)}
                    </td>
                    <td className="px-4 py-3">
                      <Badge tone={EXEAT_STATUS_TONE[x.status]}>{x.status}</Badge>
                    </td>
                    <td className="px-4 py-3 text-right">
                      <div className="flex flex-wrap justify-end gap-1.5">
                        {nextStates.map((st) => (
                          <Button
                            key={st}
                            disabled={busyId === x.id}
                            onClick={() => void transition(x.id, st)}
                          >
                            {EXEAT_TRANSITION_LABEL[st]}
                          </Button>
                        ))}
                      </div>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}

      <Modal open={open} onClose={() => setOpen(false)} eyebrow="Exeats" title="Record exeat request">
        <form onSubmit={(e) => void handleCreate(e)} className="space-y-3.5">
          <SelectField
            id="exeat-learner"
            label="Learner"
            value={learnerId}
            onChange={(e) => setLearnerId(e.target.value)}
            options={learnerOptions}
          />
          <TextField id="exeat-destination" label="Destination" value={destination} onChange={(e) => setDestination(e.target.value)} />
          <TextField id="exeat-reason" label="Reason" value={reason} onChange={(e) => setReason(e.target.value)} />
          <TextField id="exeat-contact" label="Guardian contact (optional)" value={guardianContact} onChange={(e) => setGuardianContact(e.target.value)} />
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField id="exeat-departure" label="Departure" type="datetime-local" value={departureAt} onChange={(e) => setDepartureAt(e.target.value)} />
            <TextField id="exeat-return" label="Expected return" type="datetime-local" value={expectedReturnAt} onChange={(e) => setExpectedReturnAt(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={submitting}>{submitting ? "Saving…" : "Create exeat"}</Button>
          </div>
        </form>
      </Modal>
    </section>
  );
}

function LibrarySection({
  tenantId,
  books,
  loans,
  loading,
  error,
  learnerOptions,
  onChanged,
  toast,
}: {
  tenantId: string;
  books: LibraryBook[];
  loans: LibraryLoan[];
  loading: boolean;
  error: Error | null;
  learnerOptions: { value: string; label: string }[];
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
}) {
  const [bookOpen, setBookOpen] = useState(false);
  const [loanOpen, setLoanOpen] = useState(false);

  const [title, setTitle] = useState("");
  const [accessionCode, setAccessionCode] = useState("");
  const [author, setAuthor] = useState("");
  const [isbn, setIsbn] = useState("");
  const [category, setCategory] = useState("");
  const [shelfLocation, setShelfLocation] = useState("");
  const [copiesTotal, setCopiesTotal] = useState("1");
  const [savingBook, setSavingBook] = useState(false);

  const [loanBookId, setLoanBookId] = useState("");
  const [loanLearnerId, setLoanLearnerId] = useState("");
  const [loanDueAt, setLoanDueAt] = useState(() => today());
  const [savingLoan, setSavingLoan] = useState(false);
  const [returningId, setReturningId] = useState<string | null>(null);

  useEffect(() => {
    const avail = books.find((b) => b.copies_available > 0);
    if (!loanBookId && avail) setLoanBookId(avail.id);
    if (!loanLearnerId && learnerOptions.length > 0) setLoanLearnerId(learnerOptions[0]!.value);
  }, [books, loanBookId, loanLearnerId, learnerOptions]);

  async function handleAddBook(e: FormEvent) {
    e.preventDefault();
    const copies = Number(copiesTotal);
    if (!title.trim() || !accessionCode.trim() || !Number.isInteger(copies) || copies < 1) {
      toast("Provide a title, accession code, and valid copy count.", "error");
      return;
    }
    setSavingBook(true);
    try {
      await apiCreateLibraryBook(tenantId, {
        title: title.trim(),
        accession_code: accessionCode.trim(),
        author: author.trim() || null,
        isbn: isbn.trim() || null,
        category: category.trim() || null,
        shelf_location: shelfLocation.trim() || null,
        copies_total: copies,
      });
      toast("Library book added.");
      setBookOpen(false);
      setTitle("");
      setAccessionCode("");
      setAuthor("");
      setIsbn("");
      setCategory("");
      setShelfLocation("");
      setCopiesTotal("1");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSavingBook(false);
    }
  }

  async function handleIssueLoan(e: FormEvent) {
    e.preventDefault();
    if (!loanBookId || !loanLearnerId || !loanDueAt) {
      toast("Choose a book, borrower, and due date.", "error");
      return;
    }
    setSavingLoan(true);
    try {
      await apiIssueLibraryLoan(tenantId, {
        book_id: loanBookId,
        learner_id: loanLearnerId,
        due_at: new Date(`${loanDueAt}T17:00:00Z`).toISOString(),
      });
      toast("Library book issued.");
      setLoanOpen(false);
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSavingLoan(false);
    }
  }

  async function handleReturnLoan(loanId: string, outcome: "returned" | "lost") {
    setReturningId(loanId);
    try {
      await apiReturnLibraryLoan(tenantId, loanId, { outcome });
      toast(outcome === "lost" ? "Loan marked as lost." : "Book returned.");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setReturningId(null);
    }
  }

  const availableBooks = books.filter((b) => b.copies_available > 0).map((b) => ({
    value: b.id,
    label: `${b.title} (${b.accession_code} · ${b.copies_available} avail)`,
  }));

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold">Library catalogue & loans</h2>
        <div className="flex gap-2">
          <Button onClick={() => setBookOpen(true)}>+ Add book</Button>
          <Button variant="primary" onClick={() => setLoanOpen(true)} disabled={availableBooks.length === 0 || learnerOptions.length === 0}>
            Issue loan
          </Button>
        </div>
      </div>

      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load library data: {userMessage(error)}</p>
      ) : loading ? (
        <TableSkeleton rows={5} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="overflow-x-auto rounded-xl border border-line bg-white">
            <div className="border-b border-line px-4 py-3 text-[13px] font-semibold">Catalogue ({books.length})</div>
            {books.length === 0 ? (
              <p className="p-4 text-[13px] text-ink-muted">No library books catalogued yet.</p>
            ) : (
              <table className="w-full text-left text-[13px]">
                <thead className="border-b border-line bg-[#FAFBFA] text-[11px] uppercase tracking-wider text-ink-faint">
                  <tr>
                    <th className="px-4 py-2.5">Title</th>
                    <th className="px-4 py-2.5">Code</th>
                    <th className="px-4 py-2.5 text-right">Copies</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {books.map((b) => (
                    <tr key={b.id}>
                      <td className="px-4 py-2.5">
                        <div className="font-medium">{b.title}</div>
                        <div className="text-[11.5px] text-ink-muted">{b.author ?? "Unknown author"}</div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11.5px] text-ink-muted">{b.accession_code}</td>
                      <td className="px-4 py-2.5 text-right font-mono text-[12px]">
                        {b.copies_available}/{b.copies_total}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="overflow-x-auto rounded-xl border border-line bg-white">
            <div className="border-b border-line px-4 py-3 text-[13px] font-semibold">Loans ({loans.length})</div>
            {loans.length === 0 ? (
              <p className="p-4 text-[13px] text-ink-muted">No library loans recorded yet.</p>
            ) : (
              <table className="w-full text-left text-[13px]">
                <thead className="border-b border-line bg-[#FAFBFA] text-[11px] uppercase tracking-wider text-ink-faint">
                  <tr>
                    <th className="px-4 py-2.5">Book</th>
                    <th className="px-4 py-2.5">Due</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Actions</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {loans.map((l) => (
                    <tr key={l.id}>
                      <td className="px-4 py-2.5">
                        <div className="font-medium">{l.book_title ?? l.book_id}</div>
                        <div className="font-mono text-[11px] text-ink-muted">{l.accession_code ?? ""}</div>
                      </td>
                      <td className="px-4 py-2.5 font-mono text-[11.5px] text-ink-muted">{shortDateTime(l.due_at)}</td>
                      <td className="px-4 py-2.5">
                        <Badge tone={LOAN_STATUS_TONE[l.status]}>{l.status}</Badge>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {l.status === "borrowed" && (
                          <div className="flex justify-end gap-1.5">
                            <Button disabled={returningId === l.id} onClick={() => void handleReturnLoan(l.id, "returned")}>
                              Return
                            </Button>
                            <Button disabled={returningId === l.id} onClick={() => void handleReturnLoan(l.id, "lost")}>
                              Lost
                            </Button>
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      <Modal open={bookOpen} onClose={() => setBookOpen(false)} eyebrow="Library" title="Add catalogue book">
        <form onSubmit={(e) => void handleAddBook(e)} className="space-y-3.5">
          <TextField id="book-title" label="Title" value={title} onChange={(e) => setTitle(e.target.value)} />
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField id="book-accession" label="Accession code" mono value={accessionCode} onChange={(e) => setAccessionCode(e.target.value)} />
            <TextField id="book-copies" label="Copies" type="number" min={1} value={copiesTotal} onChange={(e) => setCopiesTotal(e.target.value)} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField id="book-author" label="Author (optional)" value={author} onChange={(e) => setAuthor(e.target.value)} />
            <TextField id="book-isbn" label="ISBN (optional)" mono value={isbn} onChange={(e) => setIsbn(e.target.value)} />
          </div>
          <div className="grid gap-3 sm:grid-cols-2">
            <TextField id="book-category" label="Category (optional)" value={category} onChange={(e) => setCategory(e.target.value)} />
            <TextField id="book-shelf" label="Shelf location (optional)" value={shelfLocation} onChange={(e) => setShelfLocation(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setBookOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={savingBook}>{savingBook ? "Adding…" : "Add book"}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={loanOpen} onClose={() => setLoanOpen(false)} eyebrow="Library" title="Issue library loan">
        <form onSubmit={(e) => void handleIssueLoan(e)} className="space-y-3.5">
          <SelectField id="loan-book" label="Book" value={loanBookId} onChange={(e) => setLoanBookId(e.target.value)} options={availableBooks} />
          <SelectField id="loan-learner" label="Learner" value={loanLearnerId} onChange={(e) => setLoanLearnerId(e.target.value)} options={learnerOptions} />
          <TextField id="loan-due" label="Due date" type="date" value={loanDueAt} onChange={(e) => setLoanDueAt(e.target.value)} />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setLoanOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={savingLoan}>{savingLoan ? "Issuing…" : "Issue loan"}</Button>
          </div>
        </form>
      </Modal>
    </section>
  );
}

function BoardingSection({
  tenantId,
  houses,
  allocations,
  loading,
  error,
  learnerOptions,
  onChanged,
  toast,
}: {
  tenantId: string;
  houses: BoardingHouse[];
  allocations: BoardingAllocation[];
  loading: boolean;
  error: Error | null;
  learnerOptions: { value: string; label: string }[];
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
}) {
  const [houseOpen, setHouseOpen] = useState(false);
  const [allocOpen, setAllocOpen] = useState(false);

  const [houseName, setHouseName] = useState("");
  const [houseGender, setHouseGender] = useState<"mixed" | "boys" | "girls">("mixed");
  const [houseCapacity, setHouseCapacity] = useState("40");
  const [savingHouse, setSavingHouse] = useState(false);

  const [allocHouseId, setAllocHouseId] = useState("");
  const [allocLearnerId, setAllocLearnerId] = useState("");
  const [bedLabel, setBedLabel] = useState("");
  const [notes, setNotes] = useState("");
  const [savingAlloc, setSavingAlloc] = useState(false);
  const [vacatingId, setVacatingId] = useState<string | null>(null);

  useEffect(() => {
    if (!allocHouseId && houses.length > 0) setAllocHouseId(houses[0]!.id);
    if (!allocLearnerId && learnerOptions.length > 0) setAllocLearnerId(learnerOptions[0]!.value);
  }, [houses, allocHouseId, allocLearnerId, learnerOptions]);

  async function handleCreateHouse(e: FormEvent) {
    e.preventDefault();
    const cap = Number(houseCapacity);
    if (!houseName.trim() || !Number.isInteger(cap) || cap < 1) {
      toast("Provide a house name and valid bed capacity.", "error");
      return;
    }
    setSavingHouse(true);
    try {
      await apiCreateBoardingHouse(tenantId, {
        name: houseName.trim(),
        gender: houseGender,
        capacity: cap,
      });
      toast("Boarding house added.");
      setHouseOpen(false);
      setHouseName("");
      setHouseCapacity("40");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSavingHouse(false);
    }
  }

  async function handleAllocate(e: FormEvent) {
    e.preventDefault();
    if (!allocHouseId || !allocLearnerId || !bedLabel.trim()) {
      toast("Choose a house, learner, and bed label.", "error");
      return;
    }
    setSavingAlloc(true);
    try {
      await apiAllocateBoarding(tenantId, {
        house_id: allocHouseId,
        learner_id: allocLearnerId,
        bed_label: bedLabel.trim(),
        notes: notes.trim() || null,
      });
      toast("Bed allocated.");
      setAllocOpen(false);
      setBedLabel("");
      setNotes("");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSavingAlloc(false);
    }
  }

  async function handleVacate(allocationId: string) {
    setVacatingId(allocationId);
    try {
      await apiVacateBoardingAllocation(tenantId, allocationId);
      toast("Boarding bed vacated.");
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setVacatingId(null);
    }
  }

  const houseOptions = houses.map((h) => ({ value: h.id, label: `${h.name} (${h.occupied}/${h.capacity})` }));

  return (
    <section className="space-y-6">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h2 className="text-[15px] font-semibold">Boarding houses & bed allocations</h2>
        <div className="flex gap-2">
          <Button onClick={() => setHouseOpen(true)}>+ Add house</Button>
          <Button variant="primary" onClick={() => setAllocOpen(true)} disabled={houseOptions.length === 0 || learnerOptions.length === 0}>
            Allocate bed
          </Button>
        </div>
      </div>

      {error ? (
        <p className="text-[12.5px] text-warn-ink">Could not load boarding data: {userMessage(error)}</p>
      ) : loading ? (
        <TableSkeleton rows={5} />
      ) : (
        <div className="grid gap-6 lg:grid-cols-2">
          <div className="overflow-x-auto rounded-xl border border-line bg-white">
            <div className="border-b border-line px-4 py-3 text-[13px] font-semibold">Houses ({houses.length})</div>
            {houses.length === 0 ? (
              <p className="p-4 text-[13px] text-ink-muted">No boarding houses configured yet.</p>
            ) : (
              <table className="w-full text-left text-[13px]">
                <thead className="border-b border-line bg-[#FAFBFA] text-[11px] uppercase tracking-wider text-ink-faint">
                  <tr>
                    <th className="px-4 py-2.5">House</th>
                    <th className="px-4 py-2.5">Type</th>
                    <th className="px-4 py-2.5 text-right">Occupancy</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {houses.map((h) => (
                    <tr key={h.id}>
                      <td className="px-4 py-2.5 font-medium">{h.name}</td>
                      <td className="px-4 py-2.5 capitalize text-ink-muted">{h.gender}</td>
                      <td className="px-4 py-2.5 text-right font-mono text-[12px]">{h.occupied}/{h.capacity}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>

          <div className="overflow-x-auto rounded-xl border border-line bg-white">
            <div className="border-b border-line px-4 py-3 text-[13px] font-semibold">Allocations ({allocations.length})</div>
            {allocations.length === 0 ? (
              <p className="p-4 text-[13px] text-ink-muted">No boarding allocations recorded yet.</p>
            ) : (
              <table className="w-full text-left text-[13px]">
                <thead className="border-b border-line bg-[#FAFBFA] text-[11px] uppercase tracking-wider text-ink-faint">
                  <tr>
                    <th className="px-4 py-2.5">Learner</th>
                    <th className="px-4 py-2.5">House / Bed</th>
                    <th className="px-4 py-2.5">Status</th>
                    <th className="px-4 py-2.5 text-right">Action</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-line-soft">
                  {allocations.map((a) => (
                    <tr key={a.id}>
                      <td className="px-4 py-2.5 font-medium">{a.learner_name ?? a.learner_id}</td>
                      <td className="px-4 py-2.5 text-ink-muted">
                        {a.house_name ?? a.house_id} · <span className="font-mono text-[11.5px]">{a.bed_label}</span>
                      </td>
                      <td className="px-4 py-2.5">
                        <Badge tone={a.status === "active" ? "ok" : "muted"}>{a.status}</Badge>
                      </td>
                      <td className="px-4 py-2.5 text-right">
                        {a.status === "active" && (
                          <Button disabled={vacatingId === a.id} onClick={() => void handleVacate(a.id)}>
                            Vacate
                          </Button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </div>
        </div>
      )}

      <Modal open={houseOpen} onClose={() => setHouseOpen(false)} eyebrow="Boarding" title="Add boarding house">
        <form onSubmit={(e) => void handleCreateHouse(e)} className="space-y-3.5">
          <TextField id="house-name" label="House name" value={houseName} onChange={(e) => setHouseName(e.target.value)} />
          <div className="grid gap-3 sm:grid-cols-2">
            <SelectField
              id="house-gender"
              label="Type"
              value={houseGender}
              onChange={(e) => setHouseGender(e.target.value as "mixed" | "boys" | "girls")}
              options={[
                { value: "mixed", label: "Mixed" },
                { value: "boys", label: "Boys" },
                { value: "girls", label: "Girls" },
              ]}
            />
            <TextField id="house-capacity" label="Capacity" type="number" min={1} value={houseCapacity} onChange={(e) => setHouseCapacity(e.target.value)} />
          </div>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setHouseOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={savingHouse}>{savingHouse ? "Adding…" : "Add house"}</Button>
          </div>
        </form>
      </Modal>

      <Modal open={allocOpen} onClose={() => setAllocOpen(false)} eyebrow="Boarding" title="Allocate boarding bed">
        <form onSubmit={(e) => void handleAllocate(e)} className="space-y-3.5">
          <SelectField id="alloc-house" label="House" value={allocHouseId} onChange={(e) => setAllocHouseId(e.target.value)} options={houseOptions} />
          <SelectField id="alloc-learner" label="Learner" value={allocLearnerId} onChange={(e) => setAllocLearnerId(e.target.value)} options={learnerOptions} />
          <TextField id="alloc-bed" label="Bed label" mono value={bedLabel} onChange={(e) => setBedLabel(e.target.value)} placeholder="e.g. D1-B04" />
          <TextField id="alloc-notes" label="Notes (optional)" value={notes} onChange={(e) => setNotes(e.target.value)} />
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setAllocOpen(false)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={savingAlloc}>{savingAlloc ? "Saving…" : "Allocate bed"}</Button>
          </div>
        </form>
      </Modal>
    </section>
  );
}

function NemisSection({
  tenantId,
  schoolSlug,
  rows,
  loading,
  onChanged,
  toast,
}: {
  tenantId: string;
  schoolSlug: string;
  rows: NemisLearnerRow[];
  loading: boolean;
  onChanged: () => void;
  toast: ReturnType<typeof useToast>;
}) {
  const [editing, setEditing] = useState<NemisLearnerRow | null>(null);
  const [upiNo, setUpiNo] = useState("");
  const [birthCertNo, setBirthCertNo] = useState("");
  const [markSynced, setMarkSynced] = useState(true);
  const [saving, setSaving] = useState(false);

  function openEdit(row: NemisLearnerRow) {
    setEditing(row);
    setUpiNo(row.upi_no ?? "");
    setBirthCertNo(row.birth_cert_no ?? "");
    setMarkSynced(true);
  }

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!editing) return;
    setSaving(true);
    try {
      await apiUpdateLearnerNemis(tenantId, editing.id, {
        upi_no: upiNo.trim() || null,
        birth_cert_no: birthCertNo.trim() || null,
        mark_synced: markSynced,
      });
      toast(`NEMIS fields updated for ${editing.full_name}.`);
      setEditing(null);
      onChanged();
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-[13px] text-ink-muted">
          View UPI numbers and birth certificate references for active learners, or export a NEMIS CSV.
        </p>
        <Button
          variant="primary"
          disabled={rows.length === 0}
          onClick={() => downloadCsvFile(nemisCsv(rows), `${schoolSlug}-nemis-export.csv`)}
        >
          Export NEMIS CSV
        </Button>
      </div>

      {loading ? (
        <TableSkeleton rows={5} />
      ) : rows.length === 0 ? (
        <p className="rounded-xl border border-line bg-white p-6 text-[13px] text-ink-muted">No active learners found.</p>
      ) : (
        <div className="overflow-x-auto rounded-xl border border-line bg-white">
          <table className="w-full text-left text-[13px]">
            <thead className="border-b border-line bg-[#FAFBFA] text-[11px] uppercase tracking-wider text-ink-faint">
              <tr>
                <th className="px-4 py-2.5">Adm no</th>
                <th className="px-4 py-2.5">Learner</th>
                <th className="px-4 py-2.5">UPI no</th>
                <th className="px-4 py-2.5">Birth cert no</th>
                <th className="px-4 py-2.5">Synced</th>
                <th className="px-4 py-2.5 text-right">Edit</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-line-soft">
              {rows.map((r) => (
                <tr key={r.id}>
                  <td className="px-4 py-2.5 font-mono text-[12px]">{r.admission_no}</td>
                  <td className="px-4 py-2.5 font-medium">{r.full_name}</td>
                  <td className="px-4 py-2.5 font-mono text-[12px]">{r.upi_no ?? "—"}</td>
                  <td className="px-4 py-2.5 font-mono text-[12px]">{r.birth_cert_no ?? "—"}</td>
                  <td className="px-4 py-2.5 font-mono text-[11.5px] text-ink-muted">{shortDateTime(r.nemis_synced_at)}</td>
                  <td className="px-4 py-2.5 text-right">
                    <Button onClick={() => openEdit(r)}>Edit NEMIS</Button>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}

      <Modal
        open={!!editing}
        onClose={() => setEditing(null)}
        eyebrow="NEMIS"
        title={editing ? editing.full_name : "Edit NEMIS"}
      >
        <form onSubmit={(e) => void handleSave(e)} className="space-y-3.5">
          <TextField id="nemis-upi" label="UPI number" mono value={upiNo} onChange={(e) => setUpiNo(e.target.value)} />
          <TextField id="nemis-birth-cert" label="Birth certificate number" mono value={birthCertNo} onChange={(e) => setBirthCertNo(e.target.value)} />
          <label className="flex items-center gap-2 text-[13px] font-medium text-ink">
            <input
              type="checkbox"
              checked={markSynced}
              onChange={(e) => setMarkSynced(e.target.checked)}
              style={{ accentColor: "#17402A" }}
            />
            Mark NEMIS synced now
          </label>
          <div className="flex justify-end gap-2 pt-2">
            <Button type="button" onClick={() => setEditing(null)}>Cancel</Button>
            <Button type="submit" variant="primary" disabled={saving}>{saving ? "Saving…" : "Save NEMIS"}</Button>
          </div>
        </form>
      </Modal>
    </section>
  );
}
