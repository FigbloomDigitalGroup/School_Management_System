import { describe, expect, it } from "vitest";
import { ADMIN_PAGE_AREA, mayOpenAdminPage } from "./adminAreas";
import type { InvoiceSendResult } from "./api/invoiceDeliveryApi";
import { NAV } from "./auth";
import { platformCapabilities, smsCapabilities } from "./capabilities";
import { PAGE_ABOUT } from "./guide";
import type { PaymentReceipt } from "./api/smsApi";
import {
  PAYMENT_RECEIPTS_SWITCH, SMS_PURPOSE_FILTERS, filterSmsSchools, formatSmsTime, invoiceSendSummary, parseSmsLimit, paymentReceiptSummary, smsBalanceText,
  smsCount, smsErrorText, smsInvoiceOffer, smsLeftLine, smsMessageStatus, smsPurposeLabel, smsStatusCard, smsUsageLine, textsPhrase,
} from "./smsPages";

const status = (o: Partial<{ configured: boolean; monthly_limit: number; used_this_month: number; remaining: number }> = {}) =>
  ({ configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, ...o });
const none = { sent: 0, failed: 0, notConfigured: 0, refusedLimit: 0, invalidNumber: 0 };
const one = (o: Partial<InvoiceSendResult> = {}): InvoiceSendResult => ({ scope: "invoice", invoices: 1, recipients: 3, inAppQueued: 0, byChannel: {}, total: none, ...o });
const term = (total: Partial<typeof none>, o: Partial<InvoiceSendResult> = {}): InvoiceSendResult =>
  ({ scope: "term", invoices: 40, recipients: null, inAppQueued: 0, byChannel: null, total: { ...none, ...total }, ...o });

describe("the capability flags and where the pages sit", () => {
  it("are on for the API build", () => {
    expect(smsCapabilities()).toEqual({ textMessagesPage: true, invoiceTextOption: true });
    expect(platformCapabilities().smsPage).toBe(true);
  });

  it("puts Text messages in the school administrator's Communication group, for full administrators only", () => {
    const item = NAV.school_admin.find((i) => i.to === "admin/sms");
    expect(item).toMatchObject({ label: "Text messages", group: "Communication" });
    expect(ADMIN_PAGE_AREA["admin/sms"]).toBe("full");
    expect(mayOpenAdminPage("all", "admin/sms")).toBe(true);
    expect(mayOpenAdminPage(["people", "academics", "fees", "communication"], "admin/sms")).toBe(false);
    expect(mayOpenAdminPage([], "admin/sms")).toBe(false);
    expect(PAGE_ABOUT["admin/sms"]).toBeTruthy();
  });

  it("puts SMS in the platform console's menu, with Invoices under Billing", () => {
    const platform = NAV.super_admin.map((i) => i.to);
    expect(NAV.super_admin.find((i) => i.to === "/platform/sms")).toMatchObject({ label: "SMS", group: "Billing" });
    expect(platform.indexOf("/platform/sms")).toBe(platform.indexOf("/platform/invoices") + 1);
  });
});

describe("the school's status card", () => {
  it("counts used texts against the limit with thousands separators, and says how many are left", () => {
    expect(smsUsageLine(status())).toBe("412 of 1,000 texts used this month");
    expect(smsLeftLine(status())).toBe("588 texts left this month");
    expect(smsLeftLine(status({ remaining: 1 }))).toBe("1 text left this month");
    expect(smsLeftLine(status({ remaining: 0 }))).toBe("No texts left this month");
    expect(smsCount(1234567)).toBe("1,234,567");
    expect(textsPhrase(1)).toBe("1 text");
  });

  it("says on, not set up, off for the school and limit reached in different words", () => {
    expect(smsStatusCard(status())).toMatchObject({ label: "On", tone: "ok" });
    expect(smsStatusCard(status({ configured: false })).detail).toContain("not set up yet");
    expect(smsStatusCard(status({ monthly_limit: 0, remaining: 0 }))).toMatchObject({ label: "Off for your school", tone: "muted" });
    expect(smsStatusCard(status({ used_this_month: 1000, remaining: 0 }))).toMatchObject({ label: "Limit reached", tone: "warn" });
  });
});

describe("the text log's words", () => {
  it("names what each text was for and how it ended, in plain words", () => {
    expect(smsPurposeLabel("announcement")).toBe("Announcement");
    expect(smsPurposeLabel("invoice")).toBe("Fee invoice");
    expect(smsPurposeLabel("invitation")).toBe("Sign-in invitation");
    expect(smsPurposeLabel("payment")).toBe("Payment receipt");
    expect(SMS_PURPOSE_FILTERS.map((f) => f.value)).toEqual(["", "announcement", "invoice", "invitation", "payment"]);
    expect(smsMessageStatus("sent")).toEqual({ label: "Sent", tone: "ok" });
    expect(smsMessageStatus("refused_limit").label).toBe("Over the limit");
    expect(smsMessageStatus("queued").label).toBe("Sending");
  });

  it("gives a reason for a text that did not go and none for one that did", () => {
    expect(smsErrorText("sent", null)).toBe("");
    expect(smsErrorText("queued", null)).toBe("");
    expect(smsErrorText("refused_limit", "monthly_limit")).toContain("limit");
    expect(smsErrorText("invalid_number", "invalid_number")).toContain("valid");
    expect(smsErrorText("failed", "low_credit")).toContain("credit");
    expect(smsErrorText("failed", "celcom_1005")).toBe("The text service refused it.");
    expect(smsErrorText("failed", null)).toBe("");
    // a provider's own code is never shown
    expect(smsErrorText("failed", "celcom_1005")).not.toContain("1005");
  });

  it("shows the time in Nairobi, and nothing for a time that is missing or wrong", () => {
    expect(formatSmsTime("2026-12-23T08:05:00.000Z")).toMatch(/23 Dec.*11:05/);
    expect(formatSmsTime(null)).toBe("");
    expect(formatSmsTime("not a date")).toBe("");
  });
});

describe("whether the invoice window offers a text", () => {
  it("offers it, with how many are left, when texts are set up and the school has some", () => {
    expect(smsInvoiceOffer(status(), false)).toEqual({ available: true, note: "588 texts left this month" });
  });
  it("does not offer it when texts are not set up, or none are left", () => {
    expect(smsInvoiceOffer(status({ configured: false }), false)).toEqual({ available: false, note: "Text messages are not set up yet" });
    expect(smsInvoiceOffer(status({ remaining: 0, used_this_month: 1000 }), false)).toEqual({ available: false, note: "No texts left this month" });
    expect(smsInvoiceOffer(status({ monthly_limit: 0, remaining: 0, used_this_month: 0 }), false).available).toBe(false);
  });
  it("does not offer it while the answer is not known, or when it could not be read", () => {
    expect(smsInvoiceOffer(null, false).available).toBe(false);
    expect(smsInvoiceOffer(null, true)).toEqual({ available: false, note: "Could not check text messages" });
  });
});

describe("what a send says happened", () => {
  it("names each channel's sent and not-sent counts for one invoice, with the reason", () => {
    const r = one({
      inAppQueued: 0,
      byChannel: { email: { ...none, sent: 3 }, sms: { ...none, sent: 2, refusedLimit: 1 } },
      total: { ...none, sent: 5, refusedLimit: 1 },
    });
    expect(invoiceSendSummary(r, ["email", "sms"])).toEqual({
      tone: "warn",
      text: "Sent: e-mail 3, text 2. Not sent: text 1 (over this month's limit).",
    });
  });

  it("is plain good news only when everything went, and counts the in-app notices", () => {
    const r = one({ inAppQueued: 3, byChannel: { email: { ...none, sent: 3 } }, total: { ...none, sent: 3 } });
    expect(invoiceSendSummary(r, ["email", "in_app"])).toEqual({ tone: "ok", text: "Sent: e-mail 3, app notification 3." });
    // an in-app count the person did not ask for is not claimed
    expect(invoiceSendSummary(r, ["email"]).text).toBe("Sent: e-mail 3.");
  });

  it("never says sent when nothing was sent", () => {
    const r = one({ byChannel: { sms: { ...none, refusedLimit: 2, invalidNumber: 1 } }, total: { ...none, refusedLimit: 2, invalidNumber: 1 } });
    const s = invoiceSendSummary(r, ["sms"]);
    expect(s.tone).toBe("error");
    expect(s.text).toBe("Not sent: text 2 (over this month's limit), text 1 (not a valid phone number).");
    expect(s.text).not.toContain("Sent:");
  });

  it("says a failed or unconfigured e-mail was not sent, and why", () => {
    const r = one({ byChannel: { email: { ...none, failed: 1, notConfigured: 2 } }, total: { ...none, failed: 1, notConfigured: 2 } });
    expect(invoiceSendSummary(r, ["email"]).text).toBe("Not sent: e-mail 1 (could not be sent), e-mail 2 (not set up).");
  });

  it("says so when there was nobody to send to, instead of a success", () => {
    expect(invoiceSendSummary(one({ recipients: 0 }), ["email"])).toMatchObject({ tone: "warn", text: "Nothing was sent: this learner has no parent on file to send to." });
    expect(invoiceSendSummary(term({}, { invoices: 0 }), ["email"])).toMatchObject({ tone: "warn", text: "Nothing was sent: this term has no unpaid invoices." });
  });

  it("names the channel of a whole term only when one was asked for, and keeps text-only reasons on texts", () => {
    const t = term({ sent: 70, refusedLimit: 5, invalidNumber: 3, failed: 2 });
    expect(invoiceSendSummary(t, ["sms"]).text).toBe("Sent: text 70. Not sent: text 5 (over this month's limit), text 3 (not a valid phone number), text 2 (could not be sent).");
    // two outside channels: the totals cannot be split, so they are not
    expect(invoiceSendSummary(t, ["email", "sms"]).text).toBe(
      "Sent: 70 messages. Not sent: text 5 (over this month's limit), text 3 (not a valid phone number), message 2 (could not be sent).",
    );
    expect(invoiceSendSummary(term({ sent: 1 }), ["email", "sms"]).text).toBe("Sent: 1 message.");
  });
});

describe("the platform page's rules", () => {
  it("accepts a whole number of 0 or more, with or without thousands commas", () => {
    expect(parseSmsLimit("1500")).toEqual({ ok: true, value: 1500 });
    expect(parseSmsLimit(" 2,000 ")).toEqual({ ok: true, value: 2000 });
    expect(parseSmsLimit("0")).toEqual({ ok: true, value: 0 });
  });
  it("refuses an empty box, a negative number, a decimal, letters and an absurd number", () => {
    for (const bad of ["", "  ", "-5", "1.5", "ten", "1e3", "5000000"]) expect(parseSmsLimit(bad).ok, bad).toBe(false);
  });
  it("finds schools by part of the name, ignoring case and spaces at the ends", () => {
    const schools = [{ name: "Alpha Academy" }, { name: "Beta School" }, { name: "kijani Ridge" }];
    expect(filterSmsSchools(schools, "  KIJ ").map((s) => s.name)).toEqual(["kijani Ridge"]);
    expect(filterSmsSchools(schools, "")).toHaveLength(3);
    expect(filterSmsSchools(schools, "zzz")).toEqual([]);
  });
  it("shows the Celcom balance, or that it is not available", () => {
    expect(smsBalanceText(1234)).toBe("1,234");
    expect(smsBalanceText(null)).toBe("Not available");
  });
});

describe("payment receipts (migration 207)", () => {
  const receipt = (o: Partial<Omit<PaymentReceipt, "sms">> = {}, sms: Partial<PaymentReceipt["sms"]> = {}): PaymentReceipt => ({
    texts_on: true,
    in_app_queued: 0,
    guardians_without_phone: 0,
    ...o,
    sms: { phones: 0, sent: 0, failed: 0, refused_limit: 0, not_configured: 0, invalid_number: 0, ...sms },
  });

  it("says only what really went, and why the rest did not", () => {
    expect(paymentReceiptSummary(receipt({}, { phones: 2, sent: 2 }))).toBe("Receipt texted to 2 phones.");
    expect(paymentReceiptSummary(receipt({ in_app_queued: 1 }, { phones: 1, sent: 1 }))).toBe("Receipt texted to 1 phone and sent in the app to 1 parent.");
    expect(paymentReceiptSummary(receipt({}, { phones: 2, sent: 1, invalid_number: 1 }))).toBe("Receipt texted to 1 phone. Not texted to 1 phone (not a valid phone number).");
    expect(paymentReceiptSummary(receipt({}, { phones: 2, refused_limit: 2 }))).toBe("Receipt not texted to 2 phones (over this month's text limit).");
    expect(paymentReceiptSummary(receipt({}, { phones: 1, not_configured: 1 }))).toBe("Receipt not texted to 1 phone (text messages are not set up).");
    expect(paymentReceiptSummary(receipt({}, { phones: 1, failed: 1 }))).toBe("Receipt not texted to 1 phone (the text service did not take it).");
  });

  it("explains a receipt that was not texted at all", () => {
    expect(paymentReceiptSummary(receipt({ texts_on: false }))).toBe("No receipt sent: receipt texts are turned off.");
    expect(paymentReceiptSummary(receipt({ texts_on: false, in_app_queued: 2 }))).toBe("Receipt sent in the app to 2 parents. Receipt texts are turned off.");
    expect(paymentReceiptSummary(receipt({ guardians_without_phone: 1 }))).toBe("No receipt sent: no parent phone number on file.");
    expect(paymentReceiptSummary(receipt({ in_app_queued: 1 }))).toBe("Receipt sent in the app to 1 parent. No parent phone number on file.");
  });

  it("says nothing when there is no receipt (a replayed request, a line tied to an existing payment)", () => {
    expect(paymentReceiptSummary(null)).toBe("");
    expect(paymentReceiptSummary(undefined)).toBe("");
  });

  it("the switch says what a receipt holds, that it uses the school's texts, and that the app notice stays; never a price", () => {
    expect(PAYMENT_RECEIPTS_SWITCH.detail).toContain("amount paid and the balance left");
    expect(PAYMENT_RECEIPTS_SWITCH.detail).toContain("uses 1 of your school's texts");
    expect(PAYMENT_RECEIPTS_SWITCH.detail).toContain("whether this is on or off");
    expect(`${PAYMENT_RECEIPTS_SWITCH.label} ${PAYMENT_RECEIPTS_SWITCH.detail}`).not.toMatch(/KSh|KES|price|cost/i);
  });
});
