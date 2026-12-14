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
): Promise<ArrearsImportResponse> {
  return apiClient().post("/v1/tenants/{tenantId}/finance/arrears/import", {
    path: { tenantId },
    body,
    tenantId,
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
