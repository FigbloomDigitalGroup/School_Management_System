import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import {
  apiCreateTeacherReport, apiInterpretHandwriting, apiListTeacherReports, apiUpdateTeacherReport, reportInputMode,
  type TeacherReportDraft, type TeacherReportScan,
} from "./teacherReportsApi";
import { createMemoryTokenStore } from "./tokenStore";

const T = "11111111-1111-4111-8111-111111111111";
const U = "55555555-5555-4555-8555-555555555555";
const R1 = "22222222-2222-4222-8222-222222222222";
const TR = `/v1/tenants/${T}/teacher-reports`;

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>, signedIn = true) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore(signedIn ? { token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: U } : undefined));
  setApiActiveTenant(T);
  return api;
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
  resetApiClient();
  initBackend({ kind: "supabase" });
});

const draft: TeacherReportDraft = { reportType: "daily", reportDate: "2026-12-14", title: "  Grade 5 summary ", body: " Good day. ", submit: false };
const typed: TeacherReportScan = { inputMode: "typed", rawOcrText: null, ocrConfidence: null, ocrProvider: null, sourceImageMime: null };

describe("a teacher's reports on the API", () => {
  it("lists the reports with the signed-in session's token and school (the screen used to send none, so the list was a 401)", async () => {
    boot({ [`GET ${TR}`]: { body: { reports: [{ id: R1, title: "A" }] } } });
    const list = await apiListTeacherReports(T);
    expect(list).toHaveLength(1);
    const call = api.callsTo(`GET ${TR}`)[0]!;
    expect(call.headers.authorization).toBe("Bearer tok");
    expect(call.headers["x-tenant-id"]).toBe(T);
  });

  it("makes no request when nobody is signed in, and throws the server's refusal when it refuses", async () => {
    boot({ [`GET ${TR}`]: { body: { reports: [] } } }, false);
    await expect(apiListTeacherReports(T)).rejects.toMatchObject({ status: 401 });
    expect(api.calls).toHaveLength(0);

    boot({ [`GET ${TR}`]: { status: 403, body: { error: { code: "forbidden", message: "Teachers only." } } } });
    await expect(apiListTeacherReports(T)).rejects.toMatchObject({ status: 403, message: "Teachers only." });
  });

  it("reads a handwritten page and returns the transcription", async () => {
    const interpretation = { transcribed_text: "Hello", suggested_title: "Day 1", confidence: 0.9, provider: "vision" };
    boot({ [`POST ${TR}/interpret-handwriting`]: { body: { interpretation } } });
    const out = await apiInterpretHandwriting(T, { imageDataUrl: "data:image/png;base64,AAA", mimeType: "image/png", reportType: "weekly" });
    expect(out).toEqual(interpretation);
    expect(api.callsTo(`POST ${TR}/interpret-handwriting`)[0]!.body).toEqual({
      image_base64: "data:image/png;base64,AAA", mime_type: "image/png", report_type: "weekly",
    });
  });

  it("does not claim a reading when the answer holds none", async () => {
    boot({ [`POST ${TR}/interpret-handwriting`]: { body: {} } });
    await expect(apiInterpretHandwriting(T, { imageDataUrl: "x", mimeType: "image/png", reportType: "daily" })).rejects.toThrow("did not return");
  });

  it("creates a typed report with the text trimmed and no scan details", async () => {
    boot({ [`POST ${TR}`]: { status: 201, body: {} } });
    await apiCreateTeacherReport(T, draft, typed);
    expect(api.callsTo(`POST ${TR}`)[0]!.body).toEqual({
      report_type: "daily", report_date: "2026-12-14", title: "Grade 5 summary", body: "Good day.", input_mode: "typed",
      raw_ocr_text: null, ocr_confidence: null, ocr_provider: null, source_image_mime: null, submit: false,
    });
  });

  it("creates a report made from a scanned page with what is known about the scan", async () => {
    boot({ [`POST ${TR}`]: { status: 201, body: {} } });
    await apiCreateTeacherReport(T, { ...draft, submit: true }, {
      inputMode: "hybrid", rawOcrText: "Gud day", ocrConfidence: 0.8, ocrProvider: "vision", sourceImageMime: "image/jpeg",
    });
    expect(api.callsTo(`POST ${TR}`)[0]!.body).toMatchObject({ input_mode: "hybrid", raw_ocr_text: "Gud day", ocr_confidence: 0.8, source_image_mime: "image/jpeg", submit: true });
  });

  it("edits or submits an existing report without touching its scan details", async () => {
    boot({ [`PATCH ${TR}/${R1}`]: { body: {} } });
    await apiUpdateTeacherReport(T, R1, { ...draft, submit: true });
    expect(api.callsTo(`PATCH ${TR}/${R1}`)[0]!.body).toEqual({
      report_type: "daily", report_date: "2026-12-14", title: "Grade 5 summary", body: "Good day.", submit: true,
    });
  });

  it("says how a report was made: typed, read as it was, or read and then edited", () => {
    expect(reportInputMode("anything", null)).toBe("typed");
    expect(reportInputMode(" Same text ", "Same text")).toBe("handwritten_ocr");
    expect(reportInputMode("Edited text", "Same text")).toBe("hybrid");
  });
});
