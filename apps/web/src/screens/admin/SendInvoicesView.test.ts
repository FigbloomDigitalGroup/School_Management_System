import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { ApiError, type SmsStatus } from "@figbloom/shared";
import { TERM_SEND_MAX, TermSendConfirmation, channelsPhrase, sendNotConfirmed, termSendPlan } from "./SendInvoicesView";

const status = (o: Partial<SmsStatus> = {}): SmsStatus =>
  ({ configured: true, monthly_limit: 1000, used_this_month: 412, remaining: 588, account: "figbloom", provider: "celcom", sender_id: null, limit_applies: true, ...o });
/** The school's own SMS account: no limit from Figbloom, `remaining` is the API's "no limit" number. */
const ownStatus = (o: Partial<SmsStatus> = {}): SmsStatus =>
  status({ account: "school", provider: "onfon", sender_id: "KIJANI", limit_applies: false, remaining: 10_000_000, used_this_month: 37, ...o });
const plan = (o: Partial<Parameters<typeof termSendPlan>[0]> = {}) =>
  termSendPlan({ invoices: 120, termName: "Term 1", channels: ["email", "in_app"], sms: status(), ...o });
const said = (p: ReturnType<typeof plan>) => [p.title, ...p.lines, ...p.warnings].join("\n");

describe("the ways of sending, in words", () => {
  it("names the ticked ways in one fixed order, joined with commas and 'and'", () => {
    expect(channelsPhrase(["in_app", "sms", "email"])).toBe("e-mail with the PDF invoice, text message and app notification");
    expect(channelsPhrase(["email"])).toBe("e-mail with the PDF invoice");
    expect(channelsPhrase(["sms", "push"])).toBe("text message and phone notification");
    expect(channelsPhrase([])).toBe("");
  });
});

describe("what a whole term's send says before it goes", () => {
  it("says how many invoices go out, for which term, and by which ways", () => {
    const p = plan();
    expect(p.title).toBe("Send 120 invoices to parents?");
    expect(p.lines[0]).toBe("120 unpaid invoices for Term 1 will go to parents. Paid invoices are not sent.");
    expect(p.lines[1]).toBe("Sent by: e-mail with the PDF invoice and app notification.");
    expect(p.confirmLabel).toBe("Send 120 invoices");
    expect(p.canSend).toBe(true);
    expect(p.warnings).toEqual([]);
  });

  it("says nothing about texts when texts are not ticked", () => {
    expect(said(plan())).not.toMatch(/text/i);
  });

  it("says about how many texts, and how many the school has left, when texts are ticked", () => {
    const p = plan({ channels: ["email", "sms"], sms: status({ remaining: 588 }) });
    expect(p.lines).toContain("Texts: about 120, one to each parent phone number on file. Your school has 588 texts left this month.");
    expect(p.warnings).toEqual([]);
  });

  it("warns when the texts would be more than the school has left, and says the rest is not sent", () => {
    const p = plan({ channels: ["email", "sms"], sms: status({ remaining: 50 }) });
    expect(p.lines.join(" ")).toContain("Your school has 50 texts left this month.");
    expect(p.warnings.join(" ")).toContain("more than your school has left");
    expect(p.warnings.join(" ")).toContain("Texts over the limit are not sent");
    // it can still be sent: e-mail goes either way
    expect(p.canSend).toBe(true);
  });

  it("does not warn when the texts are exactly what is left", () => {
    expect(plan({ channels: ["sms"], sms: status({ remaining: 120 }) }).warnings).toEqual([]);
  });

  describe("on the school's own SMS account", () => {
    it("says the texts go through the school's own account, with no 'texts left'", () => {
      const p = plan({ channels: ["email", "sms"], sms: ownStatus() });
      expect(p.lines).toContain("Texts: about 120, one to each parent phone number on file. They go through your school's own Onfon account, which has no limit from Figbloom.");
      expect(p.lines.join(" ")).not.toMatch(/left this month/);
      expect(p.lines.join(" ")).not.toContain("10,000,000");
      expect(p.warnings).toEqual([]);
      expect(p.canSend).toBe(true);
    });

    it("never warns about going over the limit, whatever the invoices and the stored limit", () => {
      const p = plan({ invoices: 800, channels: ["sms"], sms: ownStatus({ monthly_limit: 5, remaining: 0 }) });
      expect(p.warnings.join(" ")).not.toContain("more than your school has left");
      expect(p.warnings.join(" ")).not.toContain("Texts over the limit");
    });

    it("names Celcom for a school on its own Celcom account, and still warns on Figbloom's account", () => {
      expect(plan({ channels: ["sms"], sms: ownStatus({ provider: "celcom" }) }).lines.join(" ")).toContain("your school's own Celcom account");
      expect(plan({ channels: ["sms"], sms: status({ remaining: 50 }) }).warnings.join(" ")).toContain("more than your school has left");
    });
  });

  it("says one invoice and one text in the singular", () => {
    const p = plan({ invoices: 1, channels: ["sms"], sms: status({ remaining: 1 }) });
    expect(p.title).toBe("Send 1 invoice to parents?");
    expect(p.lines[0]).toContain("1 unpaid invoice for Term 1 will go");
    expect(p.lines.join(" ")).toContain("Your school has 1 text left this month.");
    expect(p.confirmLabel).toBe("Send 1 invoice");
  });

  it("says plainly when it could not check the texts left, and never invents a number", () => {
    const p = plan({ channels: ["sms"], sms: null });
    expect(p.lines.join(" ")).toContain("we could not check how many your school has left");
    expect(p.lines.join(" ")).not.toMatch(/\d+ texts? left/);
  });

  it("counts only the 500 the API sends at a time, and says how many are left out and how they can still be sent", () => {
    const p = plan({ invoices: 800, channels: ["sms"], sms: status({ remaining: 1000 }) });
    expect(TERM_SEND_MAX).toBe(500);
    expect(p.title).toBe("Send 500 invoices to parents?");
    expect(p.lines[0]).toContain("500 unpaid invoices");
    expect(p.lines.join(" ")).toContain("Texts: about 500");
    expect(p.warnings.join(" ")).toContain("Only 500 invoices can be sent at a time, so 300 will not be sent this time");
    expect(p.warnings.join(" ")).toContain("one at a time from each learner's invoice");
  });

  it("has nothing to send when the term has no unpaid invoices", () => {
    const p = plan({ invoices: 0 });
    expect(p.canSend).toBe(false);
    expect(p.title).toBe("Nothing to send");
    expect(said(p)).toContain("Term 1 has no unpaid invoices. Paid invoices are not sent.");
  });

  it("cannot be sent with no way of sending ticked", () => {
    const p = plan({ channels: [] });
    expect(p.canSend).toBe(false);
    expect(said(p)).toContain("Tick at least one way of sending.");
  });

  it("does not give a count it does not have", () => {
    const p = plan({ invoices: null, channels: ["sms"], sms: status() });
    expect(p.title).toBe("Send this term's unpaid invoices?");
    expect(p.lines[0]).toBe("Every unpaid invoice for Term 1 will go to parents. Paid invoices are not sent.");
    expect(p.lines.join(" ")).toContain("Texts: one to each parent phone number on file.");
    expect(p.warnings).toEqual([]);
  });

  it("says where a note goes: e-mail and WhatsApp, never texts", () => {
    expect(plan({ note: "Please pay by Friday." }).lines.join(" ")).toContain("Your note is added to the e-mail and WhatsApp message. Texts do not carry it.");
    expect(plan({ channels: ["sms"], note: "Please pay by Friday." }).lines.join(" ")).toContain("so it will not be sent");
    expect(said(plan({ note: "   " }))).not.toMatch(/note/i);
  });

  it("never mentions money or prices: counts only", () => {
    expect(said(plan({ channels: ["email", "sms"] }))).not.toMatch(/KSh|KES|price|cost|shilling/i);
  });
});

describe("the confirmation panel as it is shown", () => {
  it("shows the title, every line and each warning as an alert", () => {
    const out = renderToStaticMarkup(createElement(TermSendConfirmation, { plan: plan({ invoices: 800, channels: ["email", "sms"], sms: status({ remaining: 100 }) }) }));
    expect(out).toContain("Send 500 invoices to parents?");
    expect(out).toContain("500 unpaid invoices for Term 1 will go to parents.");
    expect(out).toContain("Sent by: e-mail with the PDF invoice and text message.");
    expect(out).toContain("Your school has 100 texts left this month.");
    expect(out.match(/role="alert"/g)).toHaveLength(2);
    expect(out).toContain("300 will not be sent this time");
    expect(out).toContain("more than your school has left");
  });
});

describe("when a send gets no clear answer", () => {
  const apiError = (status: number, code: string) => new ApiError({ status, code: code as ApiError["code"], message: "x" });
  it("says it cannot tell what was sent and not to send again yet, for a timeout, a lost connection and a server fault", () => {
    for (const err of [apiError(0, "timeout"), apiError(0, "network_error"), apiError(503, "service_unavailable"), apiError(504, "internal_error"), apiError(500, "internal_error")]) {
      const text = sendNotConfirmed(err);
      expect(text, String(err.code)).toContain("cannot say what was sent");
      expect(text).toContain("Do not send again yet");
    }
  });
  it("leaves a refusal alone: a refused send sent nothing", () => {
    expect(sendNotConfirmed(apiError(403, "forbidden"))).toBeNull();
    expect(sendNotConfirmed(apiError(400, "validation_error"))).toBeNull();
    expect(sendNotConfirmed(new Error("boom"))).toBeNull();
  });
});

// The windows are React with no DOM in this test run, so what puts the buttons on the pages, and who sees them, is checked in the source.
describe("where the send window is opened from", () => {
  const read = (file: string) => readFileSync(new URL(file, import.meta.url), "utf8").replace(/\r\n/g, "\n");

  it("the Fees page's Invoices menu has a term-wide send, only for a person who may send, opening the window with the term's unpaid count", () => {
    const fees = read("./Fees.tsx");
    expect(fees).toContain("apiMaySendInvoices(tenant.id)");
    // the menu lists "Send invoices to parents" only when maySend is true: FeesPageView.test.ts checks the list itself
    expect(fees).toMatch(/maySend: maySend\.data === true/);
    expect(fees).toMatch(/"send": \(\) => setSendingInvoices\(true\)/);
    expect(fees).toMatch(/<SendInvoicesModal open .*termId=\{term\.id\}.*invoiceCount=\{figures\.owing\}/);
  });

  it("the invoice window has a 'Send to parents' button, only for a person who may send and not on a voided invoice", () => {
    const invoice = read("./InvoiceActions.tsx");
    expect(invoice).toContain("apiMaySendInvoices(tenantId)");
    expect(invoice).toMatch(/inv && !voided && maySendQ\.data === true && <Button onClick=\{\(\) => setSending\(true\)\}>Send to parents<\/Button>/);
    expect(invoice).toMatch(/<SendInvoicesModal open=\{sending\} .*invoiceId=\{inv\.id\}/);
    // shown instead of the invoice window (as the print window is), so one Escape closes one window
    expect(invoice).toContain("open={!sending && !printing}");
  });

  it("a whole term's send goes through the confirmation step before anything is sent", () => {
    const modal = read("./SendInvoicesModal.tsx");
    expect(modal).toContain('if (wholeTerm && step === "choose")');
    expect(modal).toContain("setStep(\"confirm\")");
    expect(modal).toContain("<TermSendConfirmation plan={plan} />");
    // the button that sends is the confirm step's, and it is not a send before that
    expect(modal).toMatch(/Continue/);
  });
});
