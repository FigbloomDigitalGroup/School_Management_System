import { apiClient } from "./client";
import { activeTenantId } from "./peopleApi";

/**
 * A person's own in-app notifications, from `GET /v1/tenants/{tenantId}/notifications` (the notification engine's in-app channel):
 * what the phone and web "Alerts" screens list. Today the engine writes them for parents only (a child marked absent, a fee invoice,
 * a bus update, a medication notice, a safety update): its recipients are guardian accounts, so nobody else has any to read.
 *
 * Not the transport-only list the Bus page reads (`parentBusApi.ts`, `GET .../me/transport/notifications`): that is a separate table.
 * A bus update reaches both, because the engine writes its in-app copy from the same event.
 *
 * The OpenAPI file leaves each item untyped (`type: object`), so a row is read defensively here, as in `parentBusApi.ts`. The rows
 * are the engine's own: `{ id, category, event_type, title, body, metadata, read_at, created_at }`, newest first, only ever read
 * (`read_at` is set once, by the person) and never edited or deleted.
 */

export type AlertCategory = "transport" | "medication" | "finance" | "attendance" | "academics" | "announcement" | "general";

export interface InAppAlert {
  id: string;
  category: AlertCategory;
  eventType: string;
  title: string;
  body: string;
  /** The child it is about, when the engine named one (`metadata.learner_id`). */
  learnerId: string | null;
  /** When the person opened it, or null while it is unread. */
  readAt: string | null;
  createdAt: string;
}

export interface AlertsPage {
  alerts: InAppAlert[];
  /** The cursor for the next (older) page, or null at the end of the list. */
  nextCursor: string | null;
}

/** How many a page holds. The API's own default; its largest is 200. */
export const ALERTS_PAGE_SIZE = 50;

const CATEGORIES: readonly AlertCategory[] = ["transport", "medication", "finance", "attendance", "academics", "announcement", "general"];

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const str = (v: unknown): string | null => (typeof v === "string" && v ? v : null);

/** The short word shown beside an alert: what it is about. */
export function alertCategoryLabel(category: AlertCategory): string {
  switch (category) {
    case "transport": return "Bus";
    case "medication": return "Health";
    case "finance": return "Fees";
    case "attendance": return "Attendance";
    case "academics": return "Results";
    case "announcement": return "Notice";
    default: return "Update";
  }
}

/** Reads the `notifications` array of the list answer. A row without an id is dropped; every other missing field gets a plain stand-in. */
export function alertsFromApi(value: unknown): InAppAlert[] {
  const rows = Array.isArray(value) ? value : [];
  return rows.flatMap((row): InAppAlert[] => {
    if (!isRecord(row) || !str(row.id)) return [];
    const category = (CATEGORIES as readonly string[]).includes(str(row.category) ?? "") ? (row.category as AlertCategory) : "general";
    const metadata = isRecord(row.metadata) ? row.metadata : {};
    return [{
      id: str(row.id)!,
      category,
      eventType: str(row.event_type) ?? "",
      title: str(row.title) ?? "Message from the school",
      body: str(row.body) ?? "",
      learnerId: str(metadata.learner_id),
      readAt: str(row.read_at),
      createdAt: str(row.created_at) ?? "",
    }];
  });
}

export const alertUnread = (a: Pick<InAppAlert, "readAt">): boolean => a.readAt === null;

/**
 * One page of the signed-in person's alerts, newest first. Pass the previous page's `nextCursor` to read the next, older page;
 * `unreadOnly` keeps the ones not yet opened.
 */
export async function apiFetchAlertsPage(
  input: { tenantId?: string; cursor?: string | null; limit?: number; unreadOnly?: boolean } = {},
): Promise<AlertsPage> {
  const tenantId = input.tenantId ?? activeTenantId();
  const body: unknown = await apiClient().get("/v1/tenants/{tenantId}/notifications", {
    path: { tenantId },
    query: { limit: input.limit ?? ALERTS_PAGE_SIZE, cursor: input.cursor ?? undefined, unread_only: input.unreadOnly ? true : undefined },
    tenantId,
  });
  const value = isRecord(body) ? body : {};
  const page = isRecord(value.page) ? value.page : {};
  return { alerts: alertsFromApi(value.notifications), nextCursor: str(page.next_cursor) };
}

/**
 * How many alerts the person has not opened: the badge on the menu and on the phone's Home card. 0 when the answer is not a count.
 * A timer-driven badge refresh passes `poll: true`, so the API does not count it as the person being active (client.ts).
 */
export async function apiCountUnreadAlerts(tenantId: string = activeTenantId(), opts: { signal?: AbortSignal; poll?: boolean } = {}): Promise<number> {
  const body: unknown = await apiClient().get("/v1/tenants/{tenantId}/notifications/unread-count", { path: { tenantId }, tenantId, signal: opts.signal, poll: opts.poll });
  const n = isRecord(body) ? body.unread_count : undefined;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/** Marks one of the person's own alerts as read (the API refuses another person's). Marking a read one again changes nothing. */
export async function apiMarkAlertRead(notificationId: string, tenantId: string = activeTenantId()): Promise<void> {
  await apiClient().post("/v1/tenants/{tenantId}/notifications/{notificationId}/read", { path: { tenantId, notificationId }, tenantId });
}

/** Marks every alert of the person's as read. Answers how many it changed. */
export async function apiMarkAllAlertsRead(tenantId: string = activeTenantId()): Promise<number> {
  const body: unknown = await apiClient().post("/v1/tenants/{tenantId}/notifications/read-all", { path: { tenantId }, body: {}, tenantId });
  const n = isRecord(body) ? body.marked_count : undefined;
  return typeof n === "number" && Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
}

/**
 * When an alert arrived, in words for a list: "Today, 08:15", "Yesterday, 08:15", "Tue 23 Dec, 08:15", and with the year once it is
 * from another year. The device's own clock and time zone; `now` is a parameter so a test does not depend on the day it runs.
 */
export function alertWhen(iso: string, now: Date = new Date()): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  const time = d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit", hour12: false });
  if (d.toDateString() === now.toDateString()) return `Today, ${time}`;
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return `Yesterday, ${time}`;
  const date = d.toLocaleDateString("en-GB", {
    weekday: "short", day: "numeric", month: "short", ...(d.getFullYear() === now.getFullYear() ? {} : { year: "numeric" }),
  }).replace(",", "");
  return `${date}, ${time}`;
}

/** What the unread count reads as in a label: "3 unread", or "" when there is nothing new. */
export function alertsUnreadText(count: number): string {
  return count > 0 ? `${count} unread` : "";
}
