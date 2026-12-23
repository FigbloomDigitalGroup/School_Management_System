import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import { NAV, type InAppAlert } from "@figbloom/shared";
import { AlertsView, type AlertsViewProps } from "./AlertsView";

// Thu 24 Dec 2026, midday, the device's own time zone.
const NOW = new Date(2026, 11, 24, 12, 0, 0);
const at = (d: number, h: number, m: number) => new Date(2026, 11, d, h, m).toISOString();

const alert = (o: Partial<InAppAlert> = {}): InAppAlert => ({
  id: "b1111111-1111-4111-8111-111111111111", category: "attendance", eventType: "attendance.absence_notice", title: "Absent today",
  body: "Amina was marked absent today (Wed 23 Dec). If this is unexpected, please contact the school.", learnerId: null, readAt: null, createdAt: at(24, 8, 15), ...o,
});

const html = (p: Partial<AlertsViewProps> = {}) =>
  renderToStaticMarkup(createElement(AlertsView, {
    alerts: [alert()], loading: false, error: null, loadingMore: false, hasMore: false, unread: 1, marking: false, markError: null, now: NOW,
    onOpen: () => {}, onMarkAll: () => {}, onLoadMore: () => {}, onRetry: () => {}, ...p,
  }));
const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const buttonLabels = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe("the parent's Alerts page", () => {
  it("lists an alert with what it is about, when it came, its title and its words", () => {
    const out = text(html());
    expect(out).toContain("Attendance");
    expect(out).toContain("Today, 08:15");
    expect(out).toContain("Absent today");
    expect(out).toContain("Amina was marked absent today (Wed 23 Dec). If this is unexpected, please contact the school.");
  });

  it("marks an unread alert (New, bold, and the whole row is the button that marks it read) and says how many are unread", () => {
    const out = html();
    expect(text(out)).toContain("New");
    expect(text(out)).toContain("1 unread");
    expect(out).toMatch(/<button[^>]*title="Mark as read"/);
    expect(out).toContain("font-bold");
  });

  it("shows an alert already read plainly: no New, no button on the row", () => {
    const out = html({ alerts: [alert({ readAt: at(24, 9, 0) })], unread: 0 });
    expect(text(out)).not.toContain("New");
    expect(out).not.toContain('title="Mark as read"');
    expect(text(out)).toContain("You're up to date.");
  });

  it("lists newest first, as handed over, with Yesterday and older days in words", () => {
    const out = text(html({
      alerts: [alert({ id: "a", title: "First", createdAt: at(24, 8, 15) }), alert({ id: "b", title: "Second", createdAt: at(23, 16, 40) }), alert({ id: "c", title: "Third", createdAt: at(19, 7, 0) })],
      unread: 3,
    }));
    expect(out.indexOf("First")).toBeLessThan(out.indexOf("Second"));
    expect(out.indexOf("Second")).toBeLessThan(out.indexOf("Third"));
    expect(out).toContain("Yesterday, 16:40");
    expect(out).toContain("Sat 19 Dec, 07:00");
  });

  it("offers Mark all as read while anything is unread, shows it sending, and drops it when there is nothing unread", () => {
    expect(buttonLabels(html())).toContain("Mark all as read");
    expect(buttonLabels(html({ marking: true }))).toContain("Marking…");
    expect(html({ marking: true })).toMatch(/<button[^>]*disabled[^>]*>Marking…/);
    expect(buttonLabels(html({ alerts: [alert({ readAt: at(24, 9, 0) })], unread: 0 }))).not.toContain("Mark all as read");
  });

  it("counts the API's unread, which can be more than the alerts shown", () => {
    expect(text(html({ unread: 7 }))).toContain("7 unread");
  });

  it("says plainly that there are no alerts yet, and what will appear here", () => {
    const out = text(html({ alerts: [], unread: 0 }));
    expect(out).toContain("No alerts yet");
    expect(out).toContain("You'll see absence notices from the school here.");
    expect(out).not.toContain("Mark all as read");
  });

  it("shows a loading state, not the empty message, while the first page is on its way", () => {
    const out = text(html({ alerts: [], loading: true, unread: 0 }));
    expect(out).not.toContain("No alerts yet");
  });

  it("offers a retry when the first page fails, and never the empty message", () => {
    const markup = html({ alerts: [], error: "The server is not reachable", unread: 0 });
    const out = text(markup);
    expect(out).toContain("Could not load your alerts: The server is not reachable.");
    expect(out).not.toContain("No alerts yet");
    expect(buttonLabels(markup)).toContain("Try again");
  });

  it("pages: Load more while there is more, a busy label while it loads, and a retry (not the end of the list) when a later page fails", () => {
    expect(buttonLabels(html({ hasMore: true }))).toContain("Load more");
    expect(buttonLabels(html({ hasMore: true, loadingMore: true }))).toContain("Loading…");
    expect(buttonLabels(html({ hasMore: false }))).not.toContain("Load more");
    const failed = html({ hasMore: true, error: "Timed out" });
    expect(text(failed)).toContain("Could not load more alerts: Timed out.");
    expect(buttonLabels(failed)).toContain("Try again");
    expect(buttonLabels(failed)).not.toContain("Load more");
    // the alerts already read stay on screen
    expect(text(failed)).toContain("Absent today");
  });

  it("says why marking them all read failed, and keeps the list", () => {
    const out = text(html({ markError: "Check your connection" }));
    expect(out).toContain("Could not mark them as read: Check your connection.");
    expect(out).toContain("Absent today");
  });
});

describe("the parent menu's Alerts entry", () => {
  it("sits under Communication, with a bell, ahead of the Inbox", () => {
    const entries = NAV.parent.filter((i) => i.group === "Communication").map((i) => i.to);
    expect(entries).toEqual(["parent/alerts", "parent/inbox", "parent/chats"]);
    expect(NAV.parent.find((i) => i.to === "parent/alerts")).toMatchObject({ label: "Alerts", icon: "bell" });
  });

  it("is a parent-only page: no other role's menu has it", () => {
    for (const role of ["school_admin", "teacher", "student", "staff", "driver", "org_admin"] as const) {
      expect(NAV[role].some((i) => i.to.endsWith("/alerts")), role).toBe(false);
    }
  });
});
