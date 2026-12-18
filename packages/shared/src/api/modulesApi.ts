import { apiClient } from "./client";
import { activeTenantId } from "./peopleApi";

/**
 * Shared API clients for remaining school modules (migration 160):
 *  - Subject -> KICD/CBE learning area link (W2.16a)
 *  - Higher-ed section assessments/marks and learner self-read (W2.16b/c)
 *  - Saved Bloom chats, monthly study-helper usage & school AI toggle (W2.19)
 *  - Stopping a medication schedule (W2.2b)
 *  - Fleet stop editor & riders detail (W2.5b/c, W2.6)
 *  - Period-level timetable coverage (W2.21)
 *  - Activity events & parent child activity-events read (W2.22)
 */

// ---- W2.16a
export async function apiSetSubjectLearningArea(subjectId: string, learningAreaId: string | null, tenantId = activeTenantId()) {
  return apiClient().put("/v1/tenants/{tenantId}/subjects/{subjectId}/learning-area", {
    path: { tenantId, subjectId },
    tenantId,
    body: { learning_area_id: learningAreaId },
  });
}

// ---- W2.16b/c
export async function apiListHeSectionAssessments(sectionId: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/he-sections/{sectionId}/assessments", {
    path: { tenantId, sectionId },
    tenantId,
  });
}

export async function apiCreateHeSectionAssessment(
  sectionId: string,
  input: { title: string; kind?: "cat" | "assignment" | "exam" | "lab" | "other"; weight?: number; max_score?: number },
  tenantId = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/he-sections/{sectionId}/assessments", {
    path: { tenantId, sectionId },
    tenantId,
    body: input,
  });
}

export async function apiListHeSectionMarks(assessmentId: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/he-section-assessments/{assessmentId}/marks", {
    path: { tenantId, assessmentId },
    tenantId,
  });
}

export async function apiUpsertHeSectionMarks(
  assessmentId: string,
  marks: { learner_id: string; score: number }[],
  tenantId = activeTenantId(),
) {
  return apiClient().put("/v1/tenants/{tenantId}/he-section-assessments/{assessmentId}/marks", {
    path: { tenantId, assessmentId },
    tenantId,
    body: { marks },
  });
}

export async function apiListMyHeSections(tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/me/learner/he-sections", {
    path: { tenantId },
    tenantId,
  });
}

// ---- W2.19
export async function apiListAiChats(tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/ai/chats", { path: { tenantId }, tenantId });
}

export async function apiCreateAiChat(
  title: string,
  messages: { role: "user" | "assistant"; content: string }[],
  tenantId = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/ai/chats", {
    path: { tenantId },
    tenantId,
    body: { title, messages },
  });
}

export async function apiUpdateAiChat(
  chatId: string,
  patch: { title?: string; messages?: { role: "user" | "assistant"; content: string }[] },
  tenantId = activeTenantId(),
) {
  return apiClient().patch("/v1/tenants/{tenantId}/ai/chats/{chatId}", {
    path: { tenantId, chatId },
    tenantId,
    body: patch,
  });
}

export async function apiArchiveAiChat(chatId: string, tenantId = activeTenantId()) {
  return apiClient().post("/v1/tenants/{tenantId}/ai/chats/{chatId}/archive", {
    path: { tenantId, chatId },
    tenantId,
  });
}

export async function apiListAiUsage(month?: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/ai/usage", {
    path: { tenantId },
    query: month ? { month } : undefined,
    tenantId,
  });
}

export async function apiSaveAiSchoolSettings(
  tenantId: string,
  aiEnabled: boolean,
  accessMode?: "all" | "opt_in",
) {
  return apiClient().put("/v1/tenants/{tenantId}/ai/settings", {
    path: { tenantId },
    tenantId,
    body: { ai_enabled: aiEnabled, ...(accessMode ? { access_mode: accessMode } : {}) },
  });
}

// ---- W2.2b
export async function apiStopMedicationSchedule(scheduleId: string, reason?: string | null, tenantId = activeTenantId()) {
  return apiClient().post("/v1/tenants/{tenantId}/health/medications/schedules/{scheduleId}/stop", {
    path: { tenantId, scheduleId },
    tenantId,
    body: reason !== undefined ? { reason } : {},
  });
}

// ---- W2.5b/c & W2.6
export async function apiReplaceRouteStops(
  routeId: string,
  stops: { id?: string; name: string; lat?: number | null; lng?: number | null; fare_band_id?: string | null }[],
  speedLimitKph?: number | null,
  tenantId = activeTenantId(),
) {
  return apiClient().put("/v1/tenants/{tenantId}/transport-routes/{routeId}/stops", {
    path: { tenantId, routeId },
    tenantId,
    body: { stops, ...(speedLimitKph !== undefined ? { speed_limit_kph: speedLimitKph } : {}) },
  });
}

export async function apiListRouteRidersDetail(routeId: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/transport-routes/{routeId}/riders-detail", {
    path: { tenantId, routeId },
    tenantId,
  });
}

// ---- W2.21
export async function apiListTimetableCoverage(from?: string, to?: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/timetable-coverage", {
    path: { tenantId },
    query: { ...(from ? { from } : {}), ...(to ? { to } : {}) },
    tenantId,
  });
}

export async function apiCreateTimetableCoverage(
  input: { slot_id: string; cover_date: string; absent_staff_id?: string | null; cover_staff_id?: string | null; note?: string | null },
  tenantId = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/timetable-coverage", {
    path: { tenantId },
    tenantId,
    body: input,
  });
}

export async function apiCancelTimetableCoverage(coverageId: string, tenantId = activeTenantId()) {
  return apiClient().post("/v1/tenants/{tenantId}/timetable-coverage/{coverageId}/cancel", {
    path: { tenantId, coverageId },
    tenantId,
  });
}

// ---- W2.22
export async function apiListActivityEvents(activityId: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/activities/{activityId}/events", {
    path: { tenantId, activityId },
    tenantId,
  });
}

export async function apiCreateActivityEvent(
  activityId: string,
  input: { title: string; kind?: "fixture" | "competition" | "trip" | "performance" | "award" | "other"; event_date: string; location?: string | null; description?: string; results_summary?: string | null },
  tenantId = activeTenantId(),
) {
  return apiClient().post("/v1/tenants/{tenantId}/activities/{activityId}/events", {
    path: { tenantId, activityId },
    tenantId,
    body: input,
  });
}

export async function apiListChildActivityEvents(learnerId: string, tenantId = activeTenantId()) {
  return apiClient().get("/v1/tenants/{tenantId}/me/children/{learnerId}/activity-events", {
    path: { tenantId, learnerId },
    tenantId,
  });
}
