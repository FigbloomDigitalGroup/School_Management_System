import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { SmsMessage, SmsStatus } from "@figbloom/shared";
import { SmsMessagesView, type SmsMessagesViewProps } from "./SmsMessagesView";

const status = (o: Partial<SmsStatus> = {}): SmsStatus =>
  ({ configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true, ...o });
/** The school's own SMS account: `remaining` is the API's "no limit" number, `used_this_month` the texts sent on that account. */
const ownStatus = (o: Partial<SmsStatus> = {}): SmsStatus =>
  status({ account: "school", provider: "onfon", sender_id: "KIJANI", limit_applies: false, remaining: 10_000_000, used_this_month: 37, ...o });
const msg = (o: Partial<SmsMessage> = {}): SmsMessage => ({
  id: "88888888-8888-4888-8888-888888888888", purpose: "announcement", source_id: null, guardian_id: null, phone_masked: "07******123", body: "Hello",
  segments: 1, status: "sent", error_code: null, account: "figbloom", provider: "celcom", created_at: "2026-12-23T08:05:00.000Z", sent_at: "2026-12-23T08:05:02.000Z", ...o,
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

describe("the status card on the school's own SMS account", () => {
  it("says the texts go through its own account, the sender name and that Figbloom's limit does not apply, with this month's count", () => {
    const out = html({ status: ownStatus() });
    expect(out).toContain("Your school&#x27;s texts go through its own Onfon account (sender name KIJANI). Figbloom&#x27;s monthly limit doesn&#x27;t apply.");
    expect(out).toContain("37 texts this month");
    expect(out).toContain(">On<");
    expect(out).not.toContain('role="alert"');
  });

  it("shows no limit bar and no 'texts left', and never the huge no-limit number", () => {
    const out = html({ status: ownStatus() });
    expect(out).not.toContain('role="progressbar"');
    expect(out).not.toContain("texts used this month");
    expect(out).not.toMatch(/texts? left/);
    expect(out).not.toContain("10,000,000");
    expect(out).not.toContain("Figbloom sets your school");
    expect(out).toContain("own SMS provider charges for these texts");
  });

  it("names Celcom for a school on its own Celcom account, and does not name a missing sender", () => {
    const out = html({ status: ownStatus({ provider: "celcom", sender_id: null }) });
    expect(out).toContain("its own Celcom account.");
    expect(out).not.toContain("sender name");
  });

  it("warns clearly that texts are NOT being sent, and to contact Figbloom, when the own account is not working yet", () => {
    const out = html({ status: ownStatus({ configured: false, used_this_month: 0 }) });
    expect(out).toContain('data-testid="own-account-not-sending"');
    expect(out).toContain('role="alert"');
    expect(out).toContain("Not sending");
    expect(out).toContain("NOT being sent");
    expect(out).toContain("contact Figbloom");
    // not the wording of Figbloom's account
    expect(out).not.toContain("Not set up");
    expect(out).not.toContain("Limit reached");
    expect(out).not.toContain('role="progressbar"');
  });

  it("ignores the stored limit: a school whose own account works is On even with a limit of 0, and a huge use is not 'Limit reached'", () => {
    expect(html({ status: ownStatus({ monthly_limit: 0 }) })).toContain(">On<");
    expect(html({ status: ownStatus({ monthly_limit: 10, used_this_month: 50 }) })).not.toContain("Limit reached");
  });

  it("leaves Figbloom's account as it was: the limit bar, the texts left and the note about Figbloom's limit", () => {
    const out = html({ status: status() });
    expect(out).toContain('role="progressbar"');
    expect(out).toContain("588 texts left this month");
    expect(out).not.toContain("own SMS provider");
    expect(out).not.toContain("Own Onfon account");
  });
});

describe("the log", () => {
  it("says which of the texts went through the school's own account, and gives the own-account reasons", () => {
    const out = html({
      messages: [
        msg({ id: "o1", account: "school", provider: "onfon" }),
        msg({ id: "o2", account: "school", provider: "celcom", status: "not_configured" }),
        msg({ id: "o3", account: "school", provider: "onfon", status: "failed", error_code: "low_credit" }),
        msg({ id: "f1", status: "failed", error_code: "low_credit" }),
      ],
    });
    expect(out).toContain("Own Onfon account");
    expect(out).toContain("Own Celcom account");
    expect(out).toContain("The school&#x27;s own text account is not working yet");
    expect(out).toContain("The school&#x27;s own text credit has run out. Top it up with your SMS provider.");
    // a Figbloom text keeps the Figbloom wording, and is not labelled as an own account
    expect(out).toContain("Figbloom&#x27;s text credit has run out");
    expect(out.match(/Own (Onfon|Celcom) account/g)).toHaveLength(3);
  });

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
