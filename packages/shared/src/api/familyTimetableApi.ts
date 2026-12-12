import type { TimetableRow } from "../timetable";
import type { Weekday } from "../types";
import { apiClient } from "./client";
import { familyTenantId } from "./parentApi";
import { weekFromFamilyTimetable } from "./studentApi";

/**
 * A child's timetable as the parent's page reads it (`GET /v1/tenants/{tenantId}/me/children/{learnerId}/timetable`, `resource.family.read`).
 * It is the same read, and the same week, as the learner's own (`apiFetchOwnTimetable` in studentApi.ts), asked for one of the caller's
 * own children: the server answers 404 for any other learner, so nothing here checks who the child is.
 */
export interface ChildTimetableView {
  /** Monday to Friday, each day's periods in time order: `[start, subject, room, teacher]`, the shape the timetable grid draws. */
  week: Record<Weekday, TimetableRow[]>;
  /** The class the timetable is for (the child's class this academic year). */
  className: string;
  /** When the school published this version (an ISO time). */
  publishedAt: string;
  /** How many periods the grid has, Monday to Friday. A published timetable can hold none (Saturday and Sunday periods are left out). */
  periods: number;
}

/**
 * The newest PUBLISHED timetable of the child's class, or null when the school has none to show: the office never published one, or the
 * child has no class this academic year (the API answers `{ timetable: null }` for both, and never shows a draft).
 */
export async function apiFetchChildTimetable(learnerId: string): Promise<ChildTimetableView | null> {
  const tenantId = familyTenantId();
  const res = await apiClient().get("/v1/tenants/{tenantId}/me/children/{learnerId}/timetable", { path: { tenantId, learnerId }, tenantId });
  const t = res.timetable;
  if (!t) return null;
  const week = weekFromFamilyTimetable(t);
  return {
    week,
    className: t.class.name,
    publishedAt: t.published_at,
    periods: Object.values(week).reduce((sum, rows) => sum + rows.length, 0),
  };
}
