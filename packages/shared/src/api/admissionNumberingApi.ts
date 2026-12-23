import { apiClient } from "./client";
import type { components } from "./schema";

/**
 * Automatic admission numbers (API migration 208): the school gives its last admission number as the example of its format ("KR-1042")
 * and each learner added without a number gets the next free one ("KR-1043"). Read by whoever adds learners; changed only by the
 * school administrator (School settings).
 */
export type AdmissionNumbering = components["schemas"]["AdmissionNumbering"];

export async function apiFetchAdmissionNumbering(tenantId: string): Promise<AdmissionNumbering> {
  const res = await apiClient().get("/v1/tenants/{tenantId}/admission-numbering", { path: { tenantId }, tenantId });
  return res.numbering;
}

/** `lastAdmissionNo` left out (or blank): the saved format and counter are kept, only on/off changes. */
export async function apiSaveAdmissionNumbering(
  tenantId: string,
  change: { enabled: boolean; lastAdmissionNo?: string | null },
): Promise<AdmissionNumbering> {
  const last = change.lastAdmissionNo?.trim();
  const res = await apiClient().put("/v1/tenants/{tenantId}/admission-numbering", {
    path: { tenantId },
    tenantId,
    body: { enabled: change.enabled, ...(last ? { last_admission_no: last } : {}) },
  });
  return res.numbering;
}

/**
 * What the screen shows while the administrator types the example: the next number it gives, or why it cannot carry on from it. The
 * API decides on save (the same rules: the trailing digits are the number and their count the padding; the part before them, at most
 * 16 characters, is the prefix); this is only the preview.
 */
export function nextAdmissionNoFrom(lastAdmissionNo: string): { next: string; prefix: string; digits: number } | { error: string } {
  const text = lastAdmissionNo.trim();
  if (!text) return { error: "Type the last admission number your school gave, for example KR-1042." };
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f]/.test(text)) return { error: "That has a character an admission number cannot have." };
  if ([...text].length > 32) return { error: "An admission number has at most 32 characters." };
  if (/^[=+\-@]/.test(text)) return { error: "An admission number cannot start with =, +, - or @." };
  const m = /^(.*?)(\d+)$/.exec(text);
  if (!m) return { error: "It must end in its number, for example KR-1042." };
  const prefix = m[1]!;
  const digitsText = m[2]!;
  if (prefix !== prefix.trimEnd()) return { error: "Put no space just before the number (KR-1042, not KR- 1042)." };
  if ([...prefix].length > 16) return { error: "The part before the number has at most 16 characters." };
  if (digitsText.length > 12) return { error: "The number has at most 12 digits." };
  if (Number(digitsText) + 1 > 999_999_999_999) return { error: "That number is too large to carry on from." };
  const next = String(Number(digitsText) + 1);
  return { next: `${prefix}${next.length >= digitsText.length ? next : next.padStart(digitsText.length, "0")}`, prefix, digits: digitsText.length };
}
