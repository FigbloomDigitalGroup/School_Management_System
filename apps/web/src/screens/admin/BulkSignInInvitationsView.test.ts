import { readFileSync } from "node:fs";
import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import type { BulkResult, SignInCounts, SignInPerson } from "@figbloom/shared";
import { CountsStrip, LearnerSlip, LinksOnce, PeopleToChase, ResultsTable, RunProgress, personStatusText } from "./BulkSignInInvitationsView";

const text = (markup: string) => markup.replace(/<[^>]+>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/\s+/g, " ");

const counts: SignInCounts = { total: 120, notInvited: 40, invited: 30, expired: 10, accepted: 40, signedIn: 25 };
const person = (id: string, name: string, over: Partial<SignInPerson> = {}): SignInPerson => ({
  id, learnerId: null, name, role: "teacher", hasEmail: true, state: "not_invited", invitedAt: null, expiresAt: null, delivery: null, lastSignInAt: null, ...over,
});
const result = (personId: string, outcome: BulkResult["outcome"], over: Partial<BulkResult> = {}): BulkResult => ({ personId, outcome, reason: null, delivery: null, ...over });

describe("the counts", () => {
  it("says each state in words as well as a number, for the whole school", () => {
    const out = text(renderToStaticMarkup(createElement(CountsStrip, { kind: "staff", counts })));
    expect(out).toContain("Not invited 40");
    expect(out).toContain("Invited, waiting 30");
    expect(out).toContain("Invitation ran out 10");
    expect(out).toContain("Signed up 40");
    expect(out).toContain("120 in the school. 25 have signed in at least once.");
  });

  it("leaves out the expired box for learners, who have no invitation to run out", () => {
    const out = text(renderToStaticMarkup(createElement(CountsStrip, { kind: "learners", counts })));
    expect(out).not.toContain("Invitation ran out");
    expect(out).toContain("Has a login but has never signed in.");
  });
});

describe("the people who have not signed in yet", () => {
  const people = [
    person("1", "Zawadi Mwangi"),
    person("2", "Amina Noor", { state: "expired", invitedAt: "2026-12-01T08:00:00Z" }),
    person("3", "Brian Otieno", { hasEmail: false }),
    person("4", "Chebet Kiprop", { state: "accepted" }),
    person("5", "Principal Admin", { role: "school_admin" }),
  ];
  const html = (query = "", kind: "staff" | "guardians" | "learners" = "staff", list = people) => renderToStaticMarkup(createElement(PeopleToChase, { kind, people: list, query }));

  it("lists them by name with where each one is, in words", () => {
    const out = text(html());
    expect(out.indexOf("Amina Noor")).toBeLessThan(out.indexOf("Brian Otieno"));
    expect(out.indexOf("Brian Otieno")).toBeLessThan(out.indexOf("Zawadi Mwangi"));
    expect(out).toContain("Invitation ran out");
    expect(out).toContain("Has a sign-in, not signed in yet");
    expect(out).toContain("Not invited");
    expect(personStatusText(people[3]!)).toBe("Has a sign-in, not signed in yet");
  });

  it("filters by name, and says so when nobody matches", () => {
    const some = text(html("amina"));
    expect(some).toContain("Amina Noor");
    expect(some).not.toContain("Zawadi Mwangi");
    expect(text(html("nobody by this name"))).toContain("Nobody matches that name");
  });

  it("notes what stops a person being invited: no e-mail address, and a school administrator (a note, not a colour)", () => {
    const out = text(html());
    expect(out).toContain("No e-mail address");
    expect(out).toContain("School administrator: invited by the platform");
  });

  it("congratulates nobody when the list is empty: it says everyone has signed in", () => {
    expect(text(html("", "learners", []))).toContain("Every learner on the list has signed in at least once.");
  });
});

describe("what a run did", () => {
  const names = new Map([["a", "Amina Noor"], ["b", "Brian Otieno"], ["c", "Chebet Kiprop"], ["d", "Daudi Kamau"]]);
  const html = (results: BulkResult[], kind: "staff" | "guardians" | "learners" = "guardians") => text(renderToStaticMarkup(createElement(ResultsTable, { kind, results, names })));

  it("groups by outcome and by reason, with names and what it means, in plain words", () => {
    const out = html([
      result("a", "created", { delivery: "sent" }), result("b", "refused", { reason: "no_email" }), result("c", "refused", { reason: "no_email" }), result("d", "already_invited"),
    ]);
    expect(out).toContain("What happened (4 people)");
    expect(out).toContain("Invitation made");
    expect(out).toContain("E-mail sent");
    expect(out).toContain("Not done: no e-mail address");
    expect(out).toContain("There is no e-mail address on the record. Add one on the People page");
    expect(out).toContain("Brian Otieno, Chebet Kiprop");
    expect(out).toContain("Already invited");
    expect(out).not.toMatch(/no_email|already_invited/);
  });

  it("says an undelivered e-mail needs Send again, and that a link not e-mailed is shown once", () => {
    expect(html([result("a", "created", { delivery: "failed" })])).toContain("Send again");
    expect(html([result("a", "created", { delivery: "not_configured" })])).toContain("shown once");
  });

  it("never draws a password or a link, even if one were attached to a result by mistake", () => {
    const leaky = { ...result("a", "created"), one_time_password: "SECRET-PW-123", password: "SECRET-PW-123", token: "SECRET-TOKEN-456" } as BulkResult;
    const out = renderToStaticMarkup(createElement(ResultsTable, { kind: "learners", results: [leaky], names }));
    expect(out).not.toContain("SECRET-PW-123");
    expect(out).not.toContain("SECRET-TOKEN-456");
  });
});

describe("the learner slip", () => {
  const names = new Map([["a", "Amina Noor"], ["b", "Brian Otieno"]]);
  const logins = [{ personId: "b", loginId: "ST-0002", password: "pw-bravo" }, { personId: "a", loginId: "ST-0001", password: "pw-alpha" }];
  const html = renderToStaticMarkup(createElement(LearnerSlip, { logins, names, title: "Learner logins, Alliance, 10 December 2026", scopeNote: "Batch 1 of this run: 2 logins." }));

  it("is a labelled table of name, login ID and one-time password, in name order, in the class the print rule keeps", () => {
    expect(html).toContain('class="bulk-slip');
    expect(html).toContain('<th scope="col"');
    expect(html.indexOf("Amina Noor")).toBeLessThan(html.indexOf("Brian Otieno"));
    const out = text(html);
    expect(out).toContain("Amina Noor ST-0001 pw-alpha");
    expect(out).toContain("Brian Otieno ST-0002 pw-bravo");
    expect(out).toContain("Learner logins, Alliance, 10 December 2026");
  });

  it("says plainly that the passwords cannot be shown again, and that the learner chooses a new one", () => {
    const out = text(html);
    expect(out).toContain("These passwords cannot be shown again.");
    expect(out).toContain("Each learner chooses a new password the first time they sign in.");
  });
});

describe("links the system could not e-mail", () => {
  it("shows each link once, with the person's name and when it expires", () => {
    const out = renderToStaticMarkup(createElement(LinksOnce, {
      links: [{ personId: "a", kind: "staff", token: "tok en/1", expiresAt: "2026-12-10T08:00:00Z" }],
      names: new Map([["a", "Amina Noor"]]), origin: "https://school.test",
    }));
    expect(out).toContain("https://school.test/accept-invite?token=tok%20en%2F1");
    expect(text(out)).toContain("Amina Noor");
    expect(text(out)).toContain("E-mail is off on this system");
    expect(text(out)).toContain("shown only here, only now");
  });
});

describe("the progress bar", () => {
  it("is a progressbar with its numbers in words, and does not rely on colour", () => {
    const out = renderToStaticMarkup(createElement(RunProgress, { answered: 2, of: 5, label: "Batch 3 of 5. 120 people in all." }));
    expect(out).toContain('role="progressbar"');
    expect(out).toContain('aria-valuenow="2"');
    expect(out).toContain('aria-valuemax="5"');
    expect(out).toContain('aria-valuetext="2 of 5 batches done"');
    expect(text(out)).toContain("Batch 3 of 5. 120 people in all.");
  });
});

describe("how the page keeps what is shown once", () => {
  const page = readFileSync(new URL("./BulkSignInInvitations.tsx", import.meta.url), "utf8");
  const view = readFileSync(new URL("./BulkSignInInvitationsView.tsx", import.meta.url), "utf8");
  const code = (s: string) => s.replace(/\/\*[\s\S]*?\*\//g, "").replace(/^\s*\/\/.*$/gm, "");

  it("never touches storage, the console, the address or error reporting", () => {
    for (const source of [code(page), code(view)]) {
      expect(source).not.toMatch(/localStorage|sessionStorage|indexedDB|document\.cookie/);
      expect(source).not.toMatch(/console\./);
      expect(source).not.toMatch(/history\.(push|replace)State|location\.(search|hash|href)\s*=|useSearchParams|navigate\(/);
      expect(source).not.toMatch(/Sentry|captureException|reportError|useAsync/);
    }
  });

  it("keeps passwords and links in component state, drops them when the page is left, and warns before the tab closes", () => {
    const src = code(page);
    expect(src).toMatch(/useState<Batch\[\]>/);
    expect(src).toMatch(/useState<InviteLink\[\]>/);
    expect(src).toContain("setBatches([])");
    expect(src).toContain("setLinks([])");
    expect(src).toContain('addEventListener("beforeunload"');
  });

  it("never puts a password or a link in a toast: the toast gets counts only", () => {
    const toasts = code(page).split("\n").filter((l) => /\btoast\(/.test(l));
    expect(toasts.length).toBeGreaterThan(0);
    for (const line of toasts) expect(line).not.toMatch(/password|token|login|link|secrets|batches/i);
  });

  it("sends the next batch only after afterChunk has resolved: the slip waits for the administrator", () => {
    const src = code(page);
    expect(src).toContain("afterChunk: async");
    expect(src).toContain("holdsSecrets(s) && index < of");
    expect(src).toContain("release.current = resolve");
  });

  it("makes no parallel pool: one chunk at a time", () => {
    expect(code(page)).not.toMatch(/Promise\.all|settlePool/);
  });

  it("prints only the slip, by a class set for the print and removed after", () => {
    const src = code(page);
    expect(src).toContain('classList.add("printing-slip")');
    expect(src).toContain('classList.remove("printing-slip")');
    const css = readFileSync(new URL("../../index.css", import.meta.url), "utf8");
    expect(css).toContain("body.printing-slip * { visibility: hidden; }");
    expect(css).toContain("body.printing-slip .bulk-slip");
  });
});
