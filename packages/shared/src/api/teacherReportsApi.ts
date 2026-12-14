import { apiClient } from "./client";

/**
 * A teacher's reports on apps/api: list them, save a draft or submit one, and turn a photo of a handwritten page into text. Every call
 * goes through the app's one client (`./client`): the signed-in token, the school, sign-out on a 401 and the password prompt come
 * with it. The screen used to make these requests itself with a token it read from a place nothing writes, so they all went out
 * signed out.
 */

export type TeacherReportType = "daily" | "weekly" | "incident" | "progress" | "observation";
export type TeacherReportStatus = "draft" | "submitted" | "reviewed";
export type TeacherReportInputMode = "typed" | "handwritten_ocr" | "hybrid";
export type HandwritingMime = "image/jpeg" | "image/png" | "image/webp";

export interface TeacherReportRecord {
  id: string;
  report_type: TeacherReportType;
  report_date: string;
  title: string;
  input_mode: TeacherReportInputMode;
  raw_ocr_text: string | null;
  body: string;
  ocr_confidence: number | null;
  ocr_provider: string | null;
  status: TeacherReportStatus;
  review_note: string | null;
  created_at: string;
  updated_at: string;
}

export interface HandwritingInterpretation {
  transcribed_text: string;
  suggested_title: string | null;
  confidence: number | null;
  provider: string;
}

export interface TeacherReportDraft {
  reportType: TeacherReportType;
  /** YYYY-MM-DD. */
  reportDate: string;
  title: string;
  body: string;
  /** True submits it for the school's review; false keeps it a draft. */
  submit: boolean;
}

/** What a new report remembers about a scanned page; all of it is left out for a report that was only typed. */
export interface TeacherReportScan {
  inputMode: TeacherReportInputMode;
  rawOcrText: string | null;
  ocrConfidence: number | null;
  ocrProvider: string | null;
  sourceImageMime: HandwritingMime | null;
}

const LIST = "/v1/tenants/{tenantId}/teacher-reports" as const;
const ONE = "/v1/tenants/{tenantId}/teacher-reports/{reportId}" as const;
const INTERPRET = "/v1/tenants/{tenantId}/teacher-reports/interpret-handwriting" as const;

interface CallOptions {
  signal?: AbortSignal;
}

/** The signed-in teacher's reports, newest first (the server's own first page). */
export async function apiListTeacherReports(tenantId: string, opts: CallOptions = {}): Promise<TeacherReportRecord[]> {
  const res = (await apiClient().get(LIST, { path: { tenantId }, signal: opts.signal })) as { reports?: TeacherReportRecord[] };
  return res.reports ?? [];
}

/** Reads a handwritten page (a data URL of the photo). Throws the API's own error, e.g. when the reading service is off. */
export async function apiInterpretHandwriting(
  tenantId: string,
  input: { imageDataUrl: string; mimeType: HandwritingMime; reportType: TeacherReportType },
): Promise<HandwritingInterpretation> {
  const res = (await apiClient().post(INTERPRET, {
    path: { tenantId },
    body: { image_base64: input.imageDataUrl, mime_type: input.mimeType, report_type: input.reportType },
  })) as { interpretation?: HandwritingInterpretation };
  if (!res.interpretation) throw new Error("The server did not return the text it read.");
  return res.interpretation;
}

/** Saves a new report (a draft, or submitted), with what is known about a scanned page. */
export async function apiCreateTeacherReport(tenantId: string, draft: TeacherReportDraft, scan: TeacherReportScan): Promise<void> {
  await apiClient().post(LIST, {
    path: { tenantId },
    body: {
      report_type: draft.reportType,
      report_date: draft.reportDate,
      title: draft.title.trim(),
      body: draft.body.trim(),
      input_mode: scan.inputMode,
      raw_ocr_text: scan.rawOcrText,
      ocr_confidence: scan.ocrConfidence,
      ocr_provider: scan.ocrProvider,
      source_image_mime: scan.sourceImageMime,
      submit: draft.submit,
    },
  });
}

/** Edits a report that is still a draft, or submits it. */
export async function apiUpdateTeacherReport(tenantId: string, reportId: string, draft: TeacherReportDraft): Promise<void> {
  await apiClient().patch(ONE, {
    path: { tenantId, reportId },
    body: {
      report_type: draft.reportType,
      report_date: draft.reportDate,
      title: draft.title.trim(),
      body: draft.body.trim(),
      submit: draft.submit,
    },
  });
}

/** How a new report says it was made: typed, read from handwriting as it was, or read and then edited. */
export function reportInputMode(body: string, rawOcrText: string | null): TeacherReportInputMode {
  if (!rawOcrText) return "typed";
  return body.trim() === rawOcrText.trim() ? "handwritten_ocr" : "hybrid";
}
