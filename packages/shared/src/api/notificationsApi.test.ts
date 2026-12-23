import { afterEach, describe, expect, it, vi } from "vitest";
import { initBackend, resetBackend } from "../backend";
import { BASE, createFakeApi, type FakeApi, type FakeRoute } from "../testing/fakeApi";
import { resetApiClient, setApiActiveTenant, setApiTokenStore } from "./client";
import { createMemoryTokenStore } from "./tokenStore";
import {
  alertCategoryLabel, alertUnread, alertWhen, alertsFromApi, alertsUnreadText, apiCountUnreadAlerts, apiFetchAlertsPage, apiMarkAlertRead, apiMarkAllAlertsRead,
} from "./notificationsApi";

const T = "11111111-1111-4111-8111-111111111111";
const KID = "a1111111-1111-4111-8111-111111111111";
const N1 = "b1111111-1111-4111-8111-111111111111";
const N2 = "b2222222-2222-4222-8222-222222222222";
const P = `/v1/tenants/${T}/notifications`;

let api: FakeApi;

function boot(routes: Record<string, FakeRoute>) {
  api = createFakeApi(routes);
  vi.stubGlobal("fetch", api.fetch);
  initBackend({ kind: "api", apiUrl: BASE });
  resetApiClient();
  setApiTokenStore(createMemoryTokenStore({ token: "tok", expiresAt: "2099-01-01T00:00:00Z", userId: "u1" }));
  setApiActiveTenant(T);
}

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  resetApiClient();
  resetBackend();
});

const row = (o: Record<string, unknown> = {}) => ({
  id: N1, tenant_id: T, outbox_id: "o1", recipient_user_id: "u1", category: "attendance", event_type: "attendance.absence_notice",
  title: "Absent today", body: "Amina was marked absent today (Tue 23 Dec). If this is unexpected, please contact the school.",
  metadata: { learner_id: KID, taken_on: "2026-12-23" }, read_at: null, created_at: "2026-12-23T08:15:00Z", ...o,
});

describe("alertsFromApi", () => {
  it("reads the engine's row: category, words, the child it names, whether it was opened, and when it came", () => {
    expect(alertsFromApi([row()])).toEqual([{
      id: N1, category: "attendance", eventType: "attendance.absence_notice", title: "Absent today",
      body: "Amina was marked absent today (Tue 23 Dec). If this is unexpected, please contact the school.",
      learnerId: KID, readAt: null, createdAt: "2026-12-23T08:15:00Z",
    }]);
  });

  it("drops a row with no id, and gives plain stand-ins for what is missing instead of guessing", () => {
    const out = alertsFromApi([{ title: "no id" }, null, "x", { id: N2 }, row({ id: N1, category: "something_new", metadata: null, read_at: "2026-12-23T09:00:00Z" })]);
    expect(out.map((a) => a.id)).toEqual([N2, N1]);
    expect(out[0]).toMatchObject({ category: "general", title: "Message from the school", body: "", learnerId: null, readAt: null, createdAt: "" });
    expect(out[1]).toMatchObject({ category: "general", learnerId: null, readAt: "2026-12-23T09:00:00Z" });
  });

  it("is empty for anything that is not a list", () => {
    expect(alertsFromApi(undefined)).toEqual([]);
    expect(alertsFromApi({ notifications: [] })).toEqual([]);
  });

  it("calls an alert unread until it has a read time", () => {
    expect(alertUnread({ readAt: null })).toBe(true);
    expect(alertUnread({ readAt: "2026-12-23T09:00:00Z" })).toBe(false);
  });
});

describe("apiFetchAlertsPage", () => {
  it("asks for the signed-in person's page and answers the alerts and the cursor of the next, older page", async () => {
    boot({ [`GET ${P}`]: { body: { notifications: [row(), row({ id: N2, read_at: "2026-12-23T09:00:00Z" })], page: { limit: 50, next_cursor: "c2" } } } });
    const page = await apiFetchAlertsPage();
    expect(page.alerts.map((a) => a.id)).toEqual([N1, N2]);
    expect(page.nextCursor).toBe("c2");
    const call = api.callsTo(`GET ${P}`)[0]!;
    expect(call.query.get("limit")).toBe("50");
    expect(call.query.has("cursor")).toBe(false);
    expect(call.query.has("unread_only")).toBe(false);
  });

  it("sends the cursor to read the next page, and unread_only when only the new ones are wanted", async () => {
    boot({ [`GET ${P}`]: { body: { notifications: [], page: { limit: 20, next_cursor: null } } } });
    const page = await apiFetchAlertsPage({ cursor: "c2", limit: 20, unreadOnly: true });
    expect(page).toEqual({ alerts: [], nextCursor: null });
    const call = api.callsTo(`GET ${P}`)[0]!;
    expect(call.query.get("cursor")).toBe("c2");
    expect(call.query.get("limit")).toBe("20");
    expect(call.query.get("unread_only")).toBe("true");
  });

  it("reads another school when told which, and a reply with no list as an empty one", async () => {
    const OTHER = "22222222-2222-4222-8222-222222222222";
    boot({ [`GET /v1/tenants/${OTHER}/notifications`]: { body: {} } });
    expect(await apiFetchAlertsPage({ tenantId: OTHER })).toEqual({ alerts: [], nextCursor: null });
  });
});

describe("apiCountUnreadAlerts", () => {
  it("answers the API's unread count", async () => {
    boot({ [`GET ${P}/unread-count`]: { body: { unread_count: 3 } } });
    expect(await apiCountUnreadAlerts()).toBe(3);
    expect(api.callsTo(`GET ${P}/unread-count`)[0]!.headers["x-figbloom-poll"]).toBeUndefined();
  });

  it("is 0 for a reply that is not a count, and says it is a background poll when asked to", async () => {
    boot({ [`GET ${P}/unread-count`]: { body: { unread_count: "many" } } });
    expect(await apiCountUnreadAlerts(T, { poll: true })).toBe(0);
    expect(api.callsTo(`GET ${P}/unread-count`)[0]!.headers["x-figbloom-poll"]).toBe("1");
  });
});

describe("marking read", () => {
  it("marks one alert read by its id", async () => {
    boot({ [`POST ${P}/${N1}/read`]: { body: { notification: row({ read_at: "2026-12-23T09:00:00Z" }) } } });
    await apiMarkAlertRead(N1);
    expect(api.callsTo(`POST ${P}/${N1}/read`)).toHaveLength(1);
  });

  it("marks every alert read and answers how many it changed", async () => {
    boot({ [`POST ${P}/read-all`]: { body: { marked_count: 4 } } });
    expect(await apiMarkAllAlertsRead()).toBe(4);
    expect(api.callsTo(`POST ${P}/read-all`)[0]!.body).toEqual({});
  });

  it("answers 0 when the reply has no count", async () => {
    boot({ [`POST ${P}/read-all`]: { body: {} } });
    expect(await apiMarkAllAlertsRead(T)).toBe(0);
  });
});

describe("the words around an alert", () => {
  // Thu 24 Dec 2026, midday, the device's own time zone.
  const now = new Date(2026, 11, 24, 12, 0, 0);
  const at = (y: number, m: number, d: number, h: number, min: number) => new Date(y, m, d, h, min).toISOString();

  it("says Today and Yesterday, then the day, and adds the year only for another year", () => {
    expect(alertWhen(at(2026, 11, 24, 8, 5), now)).toBe("Today, 08:05");
    expect(alertWhen(at(2026, 11, 23, 16, 40), now)).toBe("Yesterday, 16:40");
    expect(alertWhen(at(2026, 11, 19, 7, 0), now)).toBe("Sat 19 Dec, 07:00");
    expect(alertWhen(at(2025, 11, 19, 7, 0), now)).toBe("Fri 19 Dec 2025, 07:00");
  });

  it("says nothing for a time it cannot read", () => {
    expect(alertWhen("", now)).toBe("");
    expect(alertWhen("not a time", now)).toBe("");
  });

  it("names each category in a word a parent knows", () => {
    expect(alertCategoryLabel("attendance")).toBe("Attendance");
    expect(alertCategoryLabel("transport")).toBe("Bus");
    expect(alertCategoryLabel("finance")).toBe("Fees");
    expect(alertCategoryLabel("medication")).toBe("Health");
    expect(alertCategoryLabel("general")).toBe("Update");
  });

  it("words the unread count, and leaves it out at zero", () => {
    expect(alertsUnreadText(3)).toBe("3 unread");
    expect(alertsUnreadText(0)).toBe("");
  });
});
