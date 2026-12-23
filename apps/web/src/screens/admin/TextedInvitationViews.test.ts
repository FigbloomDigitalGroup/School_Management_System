import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BulkResult } from "@figbloom/shared";
import { SentNotice, SmsOnlyNote, smsReasonText } from "../../components/learners/GuardianInvite";
import { LinksOnce, ResultsTable } from "./BulkSignInInvitationsView";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ");
const sent = (over: Record<string, unknown>) => ({ id: "i", method: "sms" as const, expiresAt: "2026-12-26T10:00:00Z", delivery: "sms_sent" as const, token: null, ...over });
const result = (personId: string, over: Partial<BulkResult> = {}): BulkResult => ({ personId, outcome: "created", reason: null, delivery: null, ...over });

describe("the invite control after a guardian is invited", () => {
  it("a texted invitation says where it went and shows no code", () => {
    const out = renderToStaticMarkup(createElement(SentNotice, { sent: sent({ phoneHint: "***123" }), origin: "https://school.test" }));
    expect(text(out)).toContain("Texted to ***123");
    expect(text(out)).toContain("There is no code to hand over");
    expect(out).not.toContain("one-time-value");
  });

  it("when the text could not go, the reason and the one-time code are shown", () => {
    const out = renderToStaticMarkup(createElement(SentNotice, { sent: sent({ delivery: "not_configured", smsReason: "refused_limit", token: "code-once" }), origin: "https://school.test" }));
    expect(text(out)).toContain("used all its texts for this month");
    expect(text(out)).toContain("https://school.test/accept-invite");
    expect(out).toContain("code-once");
    expect(smsReasonText("invalid_number")).toContain("not a Kenyan mobile");
    expect(smsReasonText("failed")).toContain("could not be sent");
    expect(smsReasonText(undefined)).toContain("not set up");
  });

  it("an e-mail invitation is unchanged", () => {
    const out = renderToStaticMarkup(createElement(SentNotice, { sent: sent({ method: "email", delivery: "sent" }), origin: "https://school.test" }));
    expect(text(out)).toContain("Sent by e-mail");
  });

  it("the phone-only note says the link is texted when texts are on, and asks for an e-mail address when they are not", () => {
    expect(text(renderToStaticMarkup(createElement(SmsOnlyNote, { name: "Fatuma", smsOn: true })))).toContain("texted to it");
    const off = text(renderToStaticMarkup(createElement(SmsOnlyNote, { name: "Fatuma", smsOn: false })));
    expect(off).toContain("texts are off or used up");
    expect(off).toContain("Add an e-mail address");
  });
});

describe("what a bulk run did for phone-only guardians", () => {
  const names = new Map([["a", "Amina Noor"], ["b", "Beth Wanjiku"], ["c", "Carol Achieng"]]);

  it("says 'Texted to ***123' for each texted guardian and keeps the one-time link note for the rest", () => {
    const out = text(renderToStaticMarkup(createElement(ResultsTable, {
      kind: "guardians",
      names,
      results: [result("a", { delivery: "texted", phoneHint: "***123" }), result("b", { delivery: "texted", phoneHint: "***456" }), result("c", { delivery: "text_not_sent" })],
    })));
    expect(out).toContain("Texted to ***123, ***456");
    expect(out).toContain("The link was texted to their phone");
    expect(out).toContain("The text could not be sent");
  });

  it("the once-shown links explain a text that could not go, only when there is one", () => {
    const props = { links: [{ personId: "c", kind: "guardians" as const, token: "tok-c", expiresAt: "2026-12-26T10:00:00Z" }], names, origin: "https://school.test" };
    expect(text(renderToStaticMarkup(createElement(LinksOnce, { ...props, textNote: true })))).toContain("whose text could not be sent");
    expect(text(renderToStaticMarkup(createElement(LinksOnce, props)))).not.toContain("whose text could not be sent");
  });
});
