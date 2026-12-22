import { csvLines, splitCsvLine } from "../csv";
import { apiClient } from "./client";
import type { components } from "./schema";

export type ArrearsCarryForwardRequest = components["schemas"]["ArrearsCarryForwardRequest"];
export type ArrearsCarryForwardResponse = components["schemas"]["ArrearsCarryForwardResponse"];
export type ArrearsImportRequest = components["schemas"]["FinanceArrearsImportRequest"];
export type ArrearsImportResponse = components["schemas"]["FinanceArrearsImportResponse"];
export type NemisLearnerRow = components["schemas"]["NemisLearnerRow"];
export type NemisLearnerPatchRequest = components["schemas"]["NemisLearnerPatchRequest"];
export type LearnerExeat = components["schemas"]["LearnerExeat"];
export type ExeatCreateRequest = components["schemas"]["ExeatCreateRequest"];
export type ExeatTransitionRequest = components["schemas"]["ExeatTransitionRequest"];
export type ExeatStatus = LearnerExeat["status"];
export type LibraryBook = components["schemas"]["LibraryBook"];
export type LibraryBookCreateRequest = components["schemas"]["LibraryBookCreateRequest"];
export type LibraryLoan = components["schemas"]["LibraryLoan"];
export type LibraryLoanCreateRequest = components["schemas"]["LibraryLoanCreateRequest"];
export type LibraryLoanReturnRequest = components["schemas"]["LibraryLoanReturnRequest"];
export type BoardingHouse = components["schemas"]["BoardingHouse"];
export type BoardingHouseCreateRequest = components["schemas"]["BoardingHouseCreateRequest"];
export type BoardingAllocation = components["schemas"]["BoardingAllocation"];
export type BoardingAllocationCreateRequest = components["schemas"]["BoardingAllocationCreateRequest"];
export type SchoolRetentionPolicy = components["schemas"]["SchoolRetentionPolicy"];
export type SchoolRetentionPolicyRequest = components["schemas"]["SchoolRetentionPolicyRequest"];

// ---------------------------------------------------------------- finance: arrears carry-forward

export async function apiCarryForwardArrears(
  tenantId: string,
  body: ArrearsCarryForwardRequest,
): Promise<ArrearsCarryForwardResponse> {
  return apiClient().post("/v1/tenants/{tenantId}/finance/arrears/carry-forward", {
    path: { tenantId },
    body,
    tenantId,
  });
}

export async function apiImportArrears(
  tenantId: string,
  body: ArrearsImportRequest,
  opts?: { idempotencyKey?: string },
): Promise<ArrearsImportResponse> {
  return apiClient().post("/v1/tenants/{tenantId}/finance/arrears/import", {
    path: { tenantId },
    body,
    tenantId,
    ...(opts?.idempotencyKey ? { idempotencyKey: opts.idempotencyKey } : {}),
  });
}

// ---------------------------------------------------------------- learners: NEMIS

export async function apiFetchNemisExport(tenantId: string): Promise<NemisLearnerRow[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/learners/nemis-export", {
    path: { tenantId },
    tenantId,
  });
  return res.items;
}

export async function apiUpdateLearnerNemis(
  tenantId: string,
  learnerId: string,
  body: NemisLearnerPatchRequest,
): Promise<NemisLearnerRow> {
  const res = await apiClient().patch("/v1/tenants/{tenantId}/learners/{learnerId}/nemis", {
    path: { tenantId, learnerId },
    body,
    tenantId,
  });
  return res.learner;
}

// ---------------------------------------------------------------- exeats

export async function apiListExeats(tenantId: string, status?: ExeatStatus): Promise<LearnerExeat[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/exeats", {
    path: { tenantId },
    query: status ? { status } : {},
    tenantId,
  });
  return res.items;
}

export async function apiCreateExeat(tenantId: string, body: ExeatCreateRequest): Promise<LearnerExeat> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/exeats", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.exeat;
}

export async function apiTransitionExeat(
  tenantId: string,
  exeatId: string,
  body: ExeatTransitionRequest,
): Promise<LearnerExeat> {
  const res = await apiClient().patch("/v1/tenants/{tenantId}/exeats/{exeatId}", {
    path: { tenantId, exeatId },
    body,
    tenantId,
  });
  return res.exeat;
}

// ---------------------------------------------------------------- library

export async function apiListLibraryBooks(tenantId: string): Promise<LibraryBook[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/library/books", {
    path: { tenantId },
    tenantId,
  });
  return res.items;
}

export async function apiCreateLibraryBook(tenantId: string, body: LibraryBookCreateRequest): Promise<LibraryBook> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/library/books", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.book;
}

export async function apiListLibraryLoans(tenantId: string): Promise<LibraryLoan[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/library/loans", {
    path: { tenantId },
    tenantId,
  });
  return res.items;
}

export async function apiIssueLibraryLoan(tenantId: string, body: LibraryLoanCreateRequest): Promise<LibraryLoan> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/library/loans", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.loan;
}

export async function apiReturnLibraryLoan(
  tenantId: string,
  loanId: string,
  body: LibraryLoanReturnRequest = { outcome: "returned" },
): Promise<LibraryLoan> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/library/loans/{loanId}/return", {
    path: { tenantId, loanId },
    body,
    tenantId,
  });
  return res.loan;
}

// ---------------------------------------------------------------- boarding

export async function apiListBoardingHouses(tenantId: string): Promise<BoardingHouse[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/boarding/houses", {
    path: { tenantId },
    tenantId,
  });
  return res.items;
}

export async function apiCreateBoardingHouse(
  tenantId: string,
  body: BoardingHouseCreateRequest,
): Promise<BoardingHouse> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/boarding/houses", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.house;
}

export async function apiListBoardingAllocations(
  tenantId: string,
  houseId?: string,
): Promise<BoardingAllocation[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/boarding/allocations", {
    path: { tenantId },
    query: houseId ? { house_id: houseId } : {},
    tenantId,
  });
  return res.items;
}

export async function apiAllocateBoarding(
  tenantId: string,
  body: BoardingAllocationCreateRequest,
): Promise<BoardingAllocation> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/boarding/allocations", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.allocation;
}

export async function apiVacateBoardingAllocation(
  tenantId: string,
  allocationId: string,
  notes?: string | null,
): Promise<BoardingAllocation> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/boarding/allocations/{allocationId}/vacate", {
    path: { tenantId, allocationId },
    body: notes !== undefined ? { notes } : {},
    tenantId,
  });
  return res.allocation;
}

// ---------------------------------------------------------------- retention policy

export async function apiFetchRetentionPolicy(tenantId: string): Promise<SchoolRetentionPolicy> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/retention-policy", {
    path: { tenantId },
    tenantId,
  });
  return res.policy;
}

export async function apiSaveRetentionPolicy(
  tenantId: string,
  body: SchoolRetentionPolicyRequest,
): Promise<SchoolRetentionPolicy> {
  const res = await apiClient().put("/v1/tenants/{tenantId}/retention-policy", {
    path: { tenantId },
    body,
    tenantId,
  });
  return res.policy;
}

// ---------------------------------------------------------------- arrears CSV import helper (FIG-1883)

export const MAX_ARREARS_IMPORT_ROWS = 200;
const MINOR_MAX = 100_000_000_000;

export interface ArrearsCsvRow {
  admission_no: string;
  amount_minor: number;
  reason?: string;
}

export interface ArrearsCsvParseResult {
  rows: ArrearsCsvRow[];
  errors: string[];
}

/**
 * Parses CSV text (`admission_no,amount_kes[,reason]` or `admission_no,amount_minor[,reason]`)
 * for `POST /v1/tenants/{tenantId}/finance/arrears/import` (max 200 rows per request).
 */
export function parseArrearsImportCsv(csvText: string): ArrearsCsvParseResult {
  const lines = csvLines(csvText);
  if (lines.length === 0) return { rows: [], errors: [] };

  let startIdx = 0;
  let amountInMinor = false;
  let hasReasonColumn = true;
  let admCol = 0;
  let amountCol = 1;
  let reasonCol = 2;

  const firstCells = splitCsvLine(lines[0]!).map((c) => c.toLowerCase().replace(/\s+/g, "_"));
  const admHeaderIdx = firstCells.findIndex((h) => h === "admission_no" || h === "admission" || h === "adm_no");
  const amtMinorIdx = firstCells.findIndex((h) => h === "amount_minor" || h === "minor");
  const amtKesIdx = firstCells.findIndex((h) => h === "amount_kes" || h === "amount" || h === "arrears" || h === "balance");
  if (admHeaderIdx !== -1 && (amtMinorIdx !== -1 || amtKesIdx !== -1)) {
    startIdx = 1;
    admCol = admHeaderIdx;
    if (amtMinorIdx !== -1) {
      amountCol = amtMinorIdx;
      amountInMinor = true;
    } else {
      amountCol = amtKesIdx;
    }
    const rIdx = firstCells.findIndex((h) => h === "reason" || h === "note");
    hasReasonColumn = rIdx !== -1;
    reasonCol = rIdx;
  }

  const rows: ArrearsCsvRow[] = [];
  const errors: string[] = [];

  for (let i = startIdx; i < lines.length; i++) {
    const lineNo = i + 1;
    if (rows.length >= MAX_ARREARS_IMPORT_ROWS) {
      errors.push(`Row ${lineNo}: Exceeded maximum of ${MAX_ARREARS_IMPORT_ROWS} rows per import batch.`);
      break;
    }
    const cells = splitCsvLine(lines[i]!);
    const admissionNo = (cells[admCol] ?? "").trim();
    const rawAmount = (cells[amountCol] ?? "").replace(/,/g, "").trim();
    const rawReason = hasReasonColumn && reasonCol >= 0 ? (cells[reasonCol] ?? "").trim() : "";

    if (!admissionNo) {
      errors.push(`Row ${lineNo}: Missing admission number.`);
      continue;
    }
    if (admissionNo.length > 64) {
      errors.push(`Row ${lineNo} (${admissionNo}): Admission number exceeds 64 characters.`);
      continue;
    }
    const parsedNum = Number(rawAmount);
    if (!rawAmount || !Number.isFinite(parsedNum) || parsedNum <= 0) {
      errors.push(`Row ${lineNo} (${admissionNo}): Invalid positive amount "${rawAmount}".`);
      continue;
    }

    const amountMinor = amountInMinor ? Math.round(parsedNum) : Math.round(parsedNum * 100);
    if (amountInMinor && !Number.isInteger(parsedNum)) {
      errors.push(`Row ${lineNo} (${admissionNo}): amount_minor must be a whole integer.`);
      continue;
    }
    if (amountMinor < 100 || amountMinor > MINOR_MAX) {
      errors.push(`Row ${lineNo} (${admissionNo}): Amount must be at least KES 1.00.`);
      continue;
    }

    rows.push({
      admission_no: admissionNo,
      amount_minor: amountMinor,
      ...(rawReason ? { reason: rawReason.slice(0, 200) } : {}),
    });
  }

  return { rows, errors };
}

// ---------------------------------------------------------------- reporting exports (FIG-1883)

export type ReportExportDataset = "overview" | "attendance" | "finance" | "academics" | "learners" | "full_school";
export type ReportExportFormat = "xlsx" | "docx" | "csv" | "json";

export interface ReportExportJob {
  id: string;
  tenant_id?: string;
  dataset: ReportExportDataset;
  format: ReportExportFormat;
  status: "queued" | "processing" | "completed" | "failed" | "expired";
  file_name: string | null;
  content_type: string | null;
  byte_size: number | null;
  row_count: number | null;
  error_code: string | null;
  expires_at: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface ReportExportDownloadResult {
  status: string;
  url?: string;
  expires_at?: string;
}

export async function apiCreateReportExport(
  tenantId: string,
  body: { dataset: ReportExportDataset; format: ReportExportFormat; filters?: Record<string, unknown> },
): Promise<ReportExportJob> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/reports/exports", {
    path: { tenantId },
    body,
    tenantId,
  });
  return (res as unknown as { export_job: ReportExportJob }).export_job;
}

export async function apiListReportExports(tenantId: string): Promise<ReportExportJob[]> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/reports/exports", {
    path: { tenantId },
    query: { limit: 20 },
    tenantId,
  });
  return ((res as unknown as { exports?: ReportExportJob[] }).exports ?? []);
}

export async function apiReportExportDownloadUrl(
  tenantId: string,
  exportId: string,
): Promise<ReportExportDownloadResult> {
  const res = await apiClient().post("/v1/tenants/{tenantId}/reports/exports/{exportId}/download-url", {
    path: { tenantId, exportId },
    tenantId,
  });
  return res as unknown as ReportExportDownloadResult;
}

export async function apiDownloadFullSchoolExport(
  tenantId: string,
  format: "csv" | "json",
): Promise<Blob> {
  return apiClient().getBlob("/v1/tenants/{tenantId}/reports/export", {
    path: { tenantId },
    query: { kind: "full_school", format },
    tenantId,
  });
}
