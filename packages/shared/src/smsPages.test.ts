import { describe, expect, it } from "vitest";
import { ADMIN_PAGE_AREA, mayOpenAdminPage } from "./adminAreas";
import type { InvoiceSendResult } from "./api/invoiceDeliveryApi";
import { NAV } from "./auth";
import { platformCapabilities, smsCapabilities } from "./capabilities";
import { PAGE_ABOUT } from "./guide";
import type { PaymentReceipt, PlatformSmsOwnAccountSummary, SmsStatus } from "./api/smsApi";
import { ApiError } from "./api/errors";
import {
  PAYMENT_RECEIPTS_SWITCH, SMS_ACCOUNT_CHOICES, SMS_OWN_ACCOUNT_NOTE, SMS_PURPOSE_FILTERS, SMS_SAVED_NOT_TESTED, checkSmsConnection, filterSmsSchools, formatSmsTime, invoiceSendSummary,
  parseSmsLimit, paymentReceiptSummary, smsAccountBadge, smsAccountErrorText, smsAccountIdLabel, smsAccountLabel, smsBalanceText, smsCanSendNow, smsCount, smsErrorText,
  smsInvoiceOffer, smsIsOwnAccount, smsLeftLine, smsMessageAccountLabel, smsMessageStatus, smsOwnAccountSentence, smsOwnUsageLine, smsOwnUsageNote, smsPurposeLabel,
  smsStatusCard, smsTestResultText, smsUsageLine, textsPhrase,
} from "./smsPages";

const status = (o: Partial<SmsStatus> = {}): SmsStatus =>
  ({ configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true, ...o });
/** The school's own account: the limit does not apply, `remaining` is the API's "no limit" number. */
const ownStatus = (o: Partial<SmsStatus> = {}): SmsStatus =>
  status({ account: "school", provider: "onfon", sender_id: "KIJANI", limit_applies: false, remaining: 10_000_000, used_this_month: 37, ...o });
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

describe("a school's own SMS account: the school's pages", () => {
  it("says the school's texts go through its own account, names the sender, and that Figbloom's limit does not apply", () => {
    expect(smsIsOwnAccount(ownStatus())).toBe(true);
    expect(smsIsOwnAccount(status())).toBe(false);
    expect(smsOwnAccountSentence(ownStatus())).toBe("Your school's texts go through its own Onfon account (sender name KIJANI). Figbloom's monthly limit doesn't apply.");
    expect(smsOwnAccountSentence(ownStatus({ provider: "celcom", sender_id: null }))).toBe("Your school's texts go through its own Celcom account. Figbloom's monthly limit doesn't apply.");
    expect(smsOwnUsageLine(ownStatus())).toBe("37 texts this month");
    expect(smsOwnUsageLine(ownStatus({ used_this_month: 1 }))).toBe("1 text this month");
  });

  it("is On while the own account works, and Not sending (a warning, contact Figbloom) while it does not", () => {
    expect(smsStatusCard(ownStatus())).toEqual({
      label: "On", tone: "ok", detail: "Your school's texts go through its own Onfon account (sender name KIJANI). Figbloom's monthly limit doesn't apply.",
    });
    const off = smsStatusCard(ownStatus({ configured: false }));
    expect(off).toMatchObject({ label: "Not sending", tone: "warn" });
    expect(off.detail).toContain("NOT being sent");
    expect(off.detail).toContain("contact Figbloom");
    // never the Figbloom-account wording ("limit reached" and "off for your school" are about Figbloom's limit)
    expect(smsStatusCard(ownStatus({ monthly_limit: 0 })).label).toBe("On");
  });

  it("can send now only when SMS is set up, and the limit counts only on Figbloom's account", () => {
    expect(smsCanSendNow(status())).toBe(true);
    expect(smsCanSendNow(status({ remaining: 0 }))).toBe(false);
    expect(smsCanSendNow(status({ configured: false }))).toBe(false);
    expect(smsCanSendNow(ownStatus())).toBe(true);
    // remaining says nothing on the own account, but the account still has to be working
    expect(smsCanSendNow(ownStatus({ remaining: 0 }))).toBe(true);
    expect(smsCanSendNow(ownStatus({ configured: false }))).toBe(false);
  });

  it("offers the invoice text on a working own account with no 'texts left', and not on one that is not working", () => {
    expect(smsInvoiceOffer(ownStatus(), false)).toEqual({ available: true, note: "Sent through your school's own Onfon account" });
    const off = smsInvoiceOffer(ownStatus({ configured: false }), false);
    expect(off.available).toBe(false);
    expect(off.note).toContain("not being sent");
    expect(off.note).toContain("Contact Figbloom");
    expect(smsInvoiceOffer(ownStatus(), false).note).not.toMatch(/left/);
  });

  it("explains a text that was not sent on the school's own account without blaming Figbloom's credit", () => {
    expect(smsErrorText("not_configured", null, "school")).toContain("not working yet");
    expect(smsErrorText("failed", "low_credit", "school")).toBe("The school's own text credit has run out. Top it up with your SMS provider.");
    expect(smsErrorText("failed", "low_credit", "school")).not.toContain("Figbloom's");
    expect(smsErrorText("failed", "configuration", "school")).toContain("Contact Figbloom");
    // Figbloom's account keeps its words, and so does a text with no account given
    expect(smsErrorText("failed", "low_credit", "figbloom")).toContain("Figbloom's text credit");
    expect(smsErrorText("failed", "low_credit")).toContain("Figbloom's text credit");
    expect(smsErrorText("failed", "onfon_99", "school")).toBe("The text service refused it.");
  });

  it("labels a text sent on the school's own account in the log, and nothing for Figbloom's", () => {
    expect(smsMessageAccountLabel({ account: "school", provider: "onfon" })).toBe("Own Onfon account");
    expect(smsMessageAccountLabel({ account: "school", provider: "celcom" })).toBe("Own Celcom account");
    expect(smsMessageAccountLabel({ account: "school", provider: null })).toBe("Own SMS account");
    expect(smsMessageAccountLabel({ account: "figbloom", provider: "celcom" })).toBe("");
    expect(SMS_OWN_ACCOUNT_NOTE).toContain("own SMS provider charges");
    expect(SMS_OWN_ACCOUNT_NOTE).not.toContain("Figbloom sets");
  });
});

describe("a school's own SMS account: the platform page", () => {
  const own = (o: Partial<PlatformSmsOwnAccountSummary> = {}): PlatformSmsOwnAccountSummary =>
    ({ provider: "onfon", sender_id: "KIJANI", verified: false, last_test_outcome: null, used_this_month: 0, ...o });

  it("names the account: Figbloom's, or the school's own with its provider and sender name", () => {
    expect(smsAccountLabel(null)).toBe("Figbloom's account");
    expect(smsAccountLabel(own())).toBe("Own Onfon account · KIJANI");
    expect(smsAccountLabel(own({ provider: "celcom", sender_id: "ALPHA" }))).toBe("Own Celcom account · ALPHA");
  });

  it("has a badge for each state: Working, Not tested, Keys refused, Couldn't reach provider", () => {
    expect(smsAccountBadge(own({ verified: true, last_test_outcome: "ok" }))).toEqual({ label: "Working", tone: "ok" });
    expect(smsAccountBadge(own())).toEqual({ label: "Not tested", tone: "info" });
    expect(smsAccountBadge(own({ last_test_outcome: "rejected" }))).toEqual({ label: "Keys refused", tone: "warn" });
    expect(smsAccountBadge(own({ last_test_outcome: "unreachable" }))).toEqual({ label: "Couldn't reach provider", tone: "warn" });
    // an unreachable test leaves an earlier pass in place: texts still go, so it is Working
    expect(smsAccountBadge(own({ verified: true, last_test_outcome: "unreachable" })).label).toBe("Working");
  });

  it("counts own-account texts apart, 'not billed', and says nothing when there are none", () => {
    expect(smsOwnUsageNote(own({ used_this_month: 1234 }))).toBe("1,234 on own account (not billed)");
    expect(smsOwnUsageNote(own())).toBe("");
    expect(smsOwnUsageNote(null)).toBe("");
  });

  it("offers Figbloom's account first, and an own Celcom and an own Onfon account", () => {
    expect(SMS_ACCOUNT_CHOICES.map((c) => c.value)).toEqual(["figbloom", "celcom", "onfon"]);
    expect(SMS_ACCOUNT_CHOICES.map((c) => c.label)).toEqual(["Figbloom's account", "The school's own Celcom account", "The school's own Onfon account"]);
    expect(smsAccountIdLabel("onfon")).toBe("Client ID");
    expect(smsAccountIdLabel("celcom")).toBe("Partner ID");
  });

  it("needs all four things on every save, with the API's limits, and trims what was typed", () => {
    const good = { provider: "onfon" as const, senderId: " KIJANI ", apiKey: "  abcdefgh12345678 ", accountId: " 4455 " };
    expect(checkSmsConnection(good)).toEqual({ ok: true, value: { provider: "onfon", senderId: "KIJANI", apiKey: "abcdefgh12345678", accountId: "4455" } });
    const empty = checkSmsConnection({ provider: "onfon", senderId: "", apiKey: "", accountId: "" });
    expect(empty).toEqual({ ok: false, problems: { senderId: "Enter the sender name.", apiKey: "Enter the API key.", accountId: "Enter the Client ID." } });
    expect(checkSmsConnection({ ...good, provider: "celcom", accountId: "" })).toEqual({ ok: false, problems: { accountId: "Enter the Partner ID." } });
    expect(checkSmsConnection({ ...good, senderId: "TWELVE_CHARS" })).toEqual({ ok: false, problems: { senderId: "The sender name can have at most 11 characters." } });
    expect(checkSmsConnection({ ...good, senderId: "KIJ@NI" })).toMatchObject({ ok: false, problems: { senderId: expect.stringContaining("Use only letters") } });
    expect(checkSmsConnection({ ...good, senderId: "A b.c_d-1" }).ok).toBe(true);
    expect(checkSmsConnection({ ...good, apiKey: "short" })).toEqual({ ok: false, problems: { apiKey: "That API key is too short." } });
    expect(checkSmsConnection({ ...good, apiKey: "k".repeat(513) })).toEqual({ ok: false, problems: { apiKey: "That API key is too long." } });
    expect(checkSmsConnection({ ...good, accountId: "i".repeat(129) })).toEqual({ ok: false, problems: { accountId: "That Client ID is too long." } });
  });

  it("never puts what was typed into a problem message", () => {
    const r = checkSmsConnection({ provider: "celcom", senderId: "BAD!!", apiKey: "sh0rt", accountId: "" });
    expect(JSON.stringify(r)).not.toContain("sh0rt");
    expect(JSON.stringify(r)).not.toContain("BAD!!");
  });

  it("says what a test found, in the owner's words", () => {
    const test = (o: Partial<Parameters<typeof smsTestResultText>[0]> = {}) => smsTestResultText({ outcome: "ok", balance: 1234.5, recorded: true, ...o }, "onfon");
    expect(test()).toEqual({ tone: "ok", text: "Working. Credit: 1,234.5" });
    expect(test({ balance: null }).tone).toBe("ok");
    expect(test({ balance: null }).text).toContain("Working.");
    expect(test({ outcome: "rejected", balance: null })).toEqual({ tone: "warn", text: "Onfon refused these keys. Check them and save again." });
    expect(smsTestResultText({ outcome: "rejected", balance: null, recorded: true }, "celcom").text).toBe("Celcom refused these keys. Check them and save again.");
    expect(test({ outcome: "unreachable", balance: null })).toEqual({ tone: "warn", text: "Couldn't reach Onfon. Try again." });
    // nothing was recorded: what the provider said does not describe the saved account
    expect(test({ recorded: false })).toEqual({ tone: "warn", text: "The account changed while testing. Test again." });
    expect(test({ outcome: "rejected", recorded: false }).text).toBe("The account changed while testing. Test again.");
    expect(SMS_SAVED_NOT_TESTED).toBe("Saved. Not tested yet: the school's texts are not being sent until a test passes.");
  });

  it("explains a refusal in plain words: keys cannot be stored (503), school not found (404), keys unreadable (409)", () => {
    const err = (status: number, code: ConstructorParameters<typeof ApiError>[0]["code"], message: string) => new ApiError({ status, code, message });
    expect(smsAccountErrorText(err(503, "service_unavailable", "x"))).toContain("can't keep schools' SMS keys");
    expect(smsAccountErrorText(err(404, "not_found", "x"))).toContain("school was not found");
    expect(smsAccountErrorText(err(409, "conflict", "x"))).toContain("Enter the keys again");
    expect(smsAccountErrorText(err(400, "validation_error", "Sender name is too long."))).toBe("Sender name is too long.");
    expect(smsAccountErrorText(err(403, "forbidden", "Platform billing access needed."))).toBe("Platform billing access needed.");
    expect(smsAccountErrorText(err(0, "network_error", "Can't reach the server."))).toContain("Can't reach the server");
  });
});
