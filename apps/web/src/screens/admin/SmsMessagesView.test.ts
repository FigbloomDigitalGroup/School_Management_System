import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SmsMessage, SmsStatus } from "@figbloom/shared";
import { SmsMessagesView, type SmsMessagesViewProps } from "./SmsMessagesView";

const status = (o: Partial<SmsStatus> = {}): SmsStatus => ({ configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, ...o });
const msg = (o: Partial<SmsMessage> = {}): SmsMessage => ({
  id: "88888888-8888-4888-8888-888888888888", purpose: "announcement", source_id: null, guardian_id: null, phone_masked: "07******123", body: "Hello",
  segments: 1, status: "sent", error_code: null, created_at: "2026-12-23T08:05:00.000Z", sent_at: "2026-12-23T08:05:02.000Z", ...o,
});

const html = (p: Partial<SmsMessagesViewProps> = {}) =>
  renderToStaticMarkup(createElement(SmsMessagesView, {
    status: status(), messages: [msg()], filter: "", logLoading: false, logError: null, loadingMore: false, hasMore: false,
    onFilter: () => {}, onLoadMore: () => {}, onRetry: () => {}, ...p,
  }));

const buttonLabels = (markup: string) => [...markup.matchAll(/<button[^>]*>([^<]*)<\/button>/g)].map((m) => m[1]);

describe("the status card", () => {
  it("shows the use against the limit, the texts left and the plain note about long messages and who sets the limit", () => {
    const out = html();
    expect(out).toContain("412 of 1,000 texts used this month");
    expect(out).toContain("588 texts left this month");
    expect(out).toContain(">On<");
    expect(out).toContain("2 or 3 texts");
    expect(out).toContain("Figbloom sets your school&#x27;s limit");
    // counts, never prices
    expect(out).not.toMatch(/KSh|KES|price|cost/i);
  });

  it("says when no texts are left, with a warning badge", () => {
    const out = html({ status: status({ used_this_month: 1000, remaining: 0 }) });
    expect(out).toContain("No texts left this month");
    expect(out).toContain("Limit reached");
  });

  it("says texts are not set up, and shows no counts that would read as real", () => {
    const out = html({ status: status({ configured: false, used_this_month: 0, remaining: 1000 }) });
    expect(out).toContain("Not set up");
    expect(out).toContain("not set up yet");
    expect(out).not.toContain("texts used this month");
  });
});

describe("the log", () => {
  it("shows when, what it was for, the masked number as given, the status and the error", () => {
    const out = html({
      messages: [
        msg(),
        msg({ id: "a", purpose: "invoice", phone_masked: "07******456", status: "refused_limit", error_code: "monthly_limit", segments: 2 }),
        msg({ id: "b", purpose: "invitation", status: "failed", error_code: "low_credit" }),
      ],
    });
    expect(out).toMatch(/23 Dec.*11:05/);
    expect(out).toContain("Announcement");
    expect(out).toContain("Fee invoice");
    expect(out).toContain("Sign-in invitation");
    expect(out).toContain("07******123");
    expect(out).toContain("07******456");
    expect(out).toContain("Sent");
    expect(out).toContain("Over the limit");
    expect(out).toContain("Over this month&#x27;s limit.");
    expect(out).toContain("text credit has run out");
  });

  it("has a filter by what the text was for, set to the chosen one", () => {
    const out = html({ filter: "invoice" });
    expect(out).toContain('id="sms-purpose"');
    for (const label of ["All texts", "Announcements", "Fee invoices", "Sign-in invitations"]) expect(out).toContain(label);
    expect(out).toMatch(/<option value="invoice" selected/);
  });

  it("says so when nothing has been sent, and when nothing of the chosen kind has", () => {
    expect(html({ messages: [] })).toContain("No texts sent yet");
    const filtered = html({ messages: [], filter: "invitation" });
    expect(filtered).toContain("No texts of this kind");
    expect(filtered).not.toContain("No texts sent yet");
  });

  it("offers Load more only when there is another page, and disables it while it loads", () => {
    expect(buttonLabels(html())).not.toContain("Load more");
    expect(buttonLabels(html({ hasMore: true }))).toContain("Load more");
    const loading = html({ hasMore: true, loadingMore: true });
    expect(buttonLabels(loading)).toContain("Loading…");
    expect(loading).toMatch(/<button[^>]*disabled[^>]*>Loading…/);
  });

  it("shows an alert with Try again when the first page could not be read, and keeps what was read when a later page fails", () => {
    const failed = html({ messages: [], logError: "The server is busy." });
    expect(failed).toContain('role="alert"');
    expect(failed).toContain("The server is busy.");
    expect(buttonLabels(failed)).toContain("Try again");
    expect(failed).not.toContain("No texts sent yet");

    const later = html({ messages: [msg()], logError: "The server is busy.", hasMore: true });
    expect(later).toContain("07******123");
    expect(later).toContain("The server is busy.");
    expect(buttonLabels(later)).not.toContain("Load more");
  });
});

describe("the payment receipts switch (migration 207)", () => {
  it("is not shown while the school's choice is read or could not be read", () => {
    expect(html()).not.toContain('aria-label="Payment receipts"');
    // the log's filter still offers the receipts
    expect(html()).toContain(">Payment receipts</option>");
    expect(html({ receipts: null })).not.toContain("Text parents a receipt");
  });

  it("shows the school's choice, what a receipt is and that it uses the school's texts, and never a price", () => {
    const on = html({ receipts: { on: true, saving: false, error: null } });
    expect(on).toContain('aria-label="Payment receipts"');
    expect(on).toContain("Text parents a receipt for each payment");
    expect(on).toMatch(/<input type="checkbox"[^>]*checked=""/);
    expect(on).toContain("uses 1 of your school&#x27;s texts");
    expect(on).not.toMatch(/KSh|KES|price|cost/i);
    const off = html({ receipts: { on: false, saving: false, error: null } });
    expect(off).not.toMatch(/<input type="checkbox"[^>]*checked=""/);
  });

  it("is disabled while a change is saved, and says why a change failed", () => {
    expect(html({ receipts: { on: true, saving: true, error: null } })).toMatch(/<input type="checkbox"[^>]*disabled=""/);
    const failed = html({ receipts: { on: true, saving: false, error: "Could not change it: You do not have access." } });
    expect(failed).toContain("Could not change it: You do not have access.");
    expect(failed).toContain('role="alert"');
  });
});
