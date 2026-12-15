import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiTokenStore } from "./client";
import {
  apiAllocateBoarding,
  apiCarryForwardArrears,
  apiImportArrears,
  apiCreateBoardingHouse,
  apiCreateExeat,
  apiCreateLibraryBook,
  apiFetchNemisExport,
  apiFetchRetentionPolicy,
  apiIssueLibraryLoan,
  apiListBoardingAllocations,
  apiListBoardingHouses,
  apiListExeats,
  apiListLibraryBooks,
  apiListLibraryLoans,
  apiReturnLibraryLoan,
  apiSaveRetentionPolicy,
  apiTransitionExeat,
  apiUpdateLearnerNemis,
  apiVacateBoardingAllocation,
} from "./schoolOperationsApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "9f4659ad-93e8-4599-b636-bda735b85149";

function boot(routes: Record<string, FakeRoute>) {
  const api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

describe("schoolOperationsApi (FIG-1883)", () => {
  it("carries forward arrears into target term", async () => {
    const api = boot({
      [`POST /v1/tenants/${T}/finance/arrears/carry-forward`]: {
        status: 201,
        body: { created: 2, skipped: 1, total_minor: 50000, items: [] },
      },
    });
    const res = await apiCarryForwardArrears(T, {
      source_term_id: "term-src",
      target_term_id: "term-tgt",
      due_on: "2027-02-01",
    });
    expect(res).toEqual({ created: 2, skipped: 1, total_minor: 50000, items: [] });
    expect(api.calls[0]?.body).toEqual({
      source_term_id: "term-src",
      target_term_id: "term-tgt",
      due_on: "2027-02-01",
    });
  });

  it("bulk imports opening arrears balances for a term", async () => {
    const api = boot({
      [`POST /v1/tenants/${T}/finance/arrears/import`]: {
        status: 201,
        body: { imported: 1, skipped: 0, total_minor: 250000, items: [], skipped_items: [] },
      },
    });
    const res = await apiImportArrears(T, {
      term_id: "term-1",
      due_on: "2027-02-01",
      items: [{ admission_no: "ADM-001", amount_minor: 250000 }],
    });
    expect(res.imported).toBe(1);
    expect(api.calls[0]?.body).toEqual({
      term_id: "term-1",
      due_on: "2027-02-01",
      items: [{ admission_no: "ADM-001", amount_minor: 250000 }],
    });
  });

  it("exports and updates learner NEMIS fields", async () => {
    const row = {
      id: "l-1",
      admission_no: "ADM-1",
      full_name: "Amina Otieno",
      gender: "female",
      date_of_birth: "2012-03-04",
      upi_no: "UPI-101",
      birth_cert_no: "BC-900",
      nemis_synced_at: null,
    };
    const api = boot({
      [`GET /v1/tenants/${T}/learners/nemis-export`]: { status: 200, body: { items: [row] } },
      [`PATCH /v1/tenants/${T}/learners/l-1/nemis`]: {
        status: 200,
        body: { learner: { ...row, nemis_synced_at: "2026-12-11T10:00:00.000Z" } },
      },
    });
    expect(await apiFetchNemisExport(T)).toEqual([row]);
    const updated = await apiUpdateLearnerNemis(T, "l-1", { upi_no: "UPI-101", mark_synced: true });
    expect(updated.nemis_synced_at).toBe("2026-12-11T10:00:00.000Z");
    expect(api.calls[1]?.body).toEqual({ upi_no: "UPI-101", mark_synced: true });
  });

  it("lists, creates and transitions learner exeats", async () => {
    const exeat = {
      id: "ex-1",
      learner_id: "l-1",
      learner_name: "Amina Otieno",
      reason: "Medical clinic",
      destination: "Nairobi",
      guardian_contact: "0712000111",
      departure_at: "2026-12-12T08:00:00.000Z",
      expected_return_at: "2026-12-12T17:00:00.000Z",
      returned_at: null,
      status: "requested" as const,
      decision_note: null,
      created_at: "2026-12-11T10:00:00.000Z",
    };
    const api = boot({
      [`GET /v1/tenants/${T}/exeats`]: { status: 200, body: { items: [exeat] } },
      [`POST /v1/tenants/${T}/exeats`]: { status: 201, body: { exeat } },
      [`PATCH /v1/tenants/${T}/exeats/ex-1`]: { status: 200, body: { exeat: { ...exeat, status: "approved" } } },
    });
    expect(await apiListExeats(T, "requested")).toEqual([exeat]);
    expect(api.calls[0]?.url).toContain("status=requested");
    expect((await apiCreateExeat(T, {
      learner_id: "l-1",
      reason: "Medical clinic",
      destination: "Nairobi",
      departure_at: exeat.departure_at,
      expected_return_at: exeat.expected_return_at,
    })).id).toBe("ex-1");
    expect((await apiTransitionExeat(T, "ex-1", { status: "approved", decision_note: "Parent confirmed" })).status).toBe("approved");
  });

  it("manages library books and loans", async () => {
    const book = {
      id: "bk-1",
      isbn: "978-0-14",
      title: "Things Fall Apart",
      author: "Chinua Achebe",
      category: "Literature",
      accession_code: "LIB-001",
      copies_total: 4,
      copies_available: 4,
      shelf_location: "A1",
      created_at: "2026-12-11T10:00:00.000Z",
    };
    const loan = {
      id: "ln-1",
      book_id: "bk-1",
      book_title: "Things Fall Apart",
      accession_code: "LIB-001",
      learner_id: "l-1",
      staff_user_id: null,
      borrowed_at: "2026-12-11T10:00:00.000Z",
      due_at: "2026-12-18T10:00:00.000Z",
      returned_at: null,
      status: "borrowed" as const,
      condition_note: null,
    };
    boot({
      [`GET /v1/tenants/${T}/library/books`]: { status: 200, body: { items: [book] } },
      [`POST /v1/tenants/${T}/library/books`]: { status: 201, body: { book } },
      [`GET /v1/tenants/${T}/library/loans`]: { status: 200, body: { items: [loan] } },
      [`POST /v1/tenants/${T}/library/loans`]: { status: 201, body: { loan } },
      [`POST /v1/tenants/${T}/library/loans/ln-1/return`]: { status: 200, body: { loan: { ...loan, status: "returned" } } },
    });
    expect(await apiListLibraryBooks(T)).toEqual([book]);
    expect((await apiCreateLibraryBook(T, { title: book.title, accession_code: book.accession_code, copies_total: 4 })).id).toBe("bk-1");
    expect(await apiListLibraryLoans(T)).toEqual([loan]);
    expect((await apiIssueLibraryLoan(T, { book_id: "bk-1", learner_id: "l-1", due_at: loan.due_at })).status).toBe("borrowed");
    expect((await apiReturnLibraryLoan(T, "ln-1", { outcome: "returned" })).status).toBe("returned");
  });

  it("manages boarding houses and bed allocations", async () => {
    const house = {
      id: "hs-1",
      name: "Kilimanjaro",
      gender: "boys" as const,
      capacity: 60,
      occupied: 1,
      patron_user_id: null,
      active: true,
      created_at: "2026-12-11T10:00:00.000Z",
    };
    const allocation = {
      id: "al-1",
      house_id: "hs-1",
      house_name: "Kilimanjaro",
      learner_id: "l-1",
      learner_name: "Brian Kamau",
      academic_year_id: null,
      bed_label: "B-12",
      allocated_at: "2026-12-11T10:00:00.000Z",
      vacated_at: null,
      status: "active" as const,
      notes: null,
    };
    const api = boot({
      [`GET /v1/tenants/${T}/boarding/houses`]: { status: 200, body: { items: [house] } },
      [`POST /v1/tenants/${T}/boarding/houses`]: { status: 201, body: { house } },
      [`GET /v1/tenants/${T}/boarding/allocations`]: { status: 200, body: { items: [allocation] } },
      [`POST /v1/tenants/${T}/boarding/allocations`]: { status: 201, body: { allocation } },
      [`POST /v1/tenants/${T}/boarding/allocations/al-1/vacate`]: { status: 200, body: { allocation: { ...allocation, status: "vacated" } } },
    });
    expect(await apiListBoardingHouses(T)).toEqual([house]);
    expect((await apiCreateBoardingHouse(T, { name: "Kilimanjaro", gender: "boys", capacity: 60 })).id).toBe("hs-1");
    expect(await apiListBoardingAllocations(T, "hs-1")).toEqual([allocation]);
    expect(api.calls[2]?.url).toContain("house_id=hs-1");
    expect((await apiAllocateBoarding(T, { house_id: "hs-1", learner_id: "l-1", bed_label: "B-12" })).bed_label).toBe("B-12");
    expect((await apiVacateBoardingAllocation(T, "al-1", "Term end")).status).toBe("vacated");
  });

  it("reads and updates the school data retention policy", async () => {
    const policy = {
      audit_retention_days: 2555,
      attendance_retention_days: 2555,
      finance_retention_days: 2555,
      learner_records_retention_days: 3650,
      visitor_log_retention_days: 365,
      auto_archive_enabled: false,
      is_default: true,
      updated_at: null,
    };
    boot({
      [`GET /v1/tenants/${T}/retention-policy`]: { status: 200, body: { policy } },
      [`PUT /v1/tenants/${T}/retention-policy`]: {
        status: 200,
        body: { policy: { ...policy, auto_archive_enabled: true, is_default: false, updated_at: "2026-12-11T12:00:00.000Z" } },
      },
    });
    expect(await apiFetchRetentionPolicy(T)).toEqual(policy);
    const saved = await apiSaveRetentionPolicy(T, {
      audit_retention_days: 2555,
      attendance_retention_days: 2555,
      finance_retention_days: 2555,
      learner_records_retention_days: 3650,
      visitor_log_retention_days: 365,
      auto_archive_enabled: true,
    });
    expect(saved.auto_archive_enabled).toBe(true);
    expect(saved.is_default).toBe(false);
  });
});
