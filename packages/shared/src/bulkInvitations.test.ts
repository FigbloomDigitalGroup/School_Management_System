import { afterEach, describe, expect, it } from "vitest";
import { ApiError } from "./api/errors";
import { NAV } from "./auth";
import { mayOpenAdminPage } from "./adminAreas";
import { initBackend } from "./backend";
import { peopleCapabilities } from "./capabilities";
import {
  BULK_CHUNK_SIZE, BULK_DEFAULT_WAIT_SECONDS, BULK_MAX_RATE_RETRIES, BULK_MAX_WAIT_SECONDS, BulkStoppedError, RESEND_AFTER_MS,
  administratorsNote, bulkChunks, deliveryText, emptyTotals, filterByName, groupResults, guardianNoEmailNote, holdsSecrets, inviteTargets,
  mergeResults, outcomeDetail, outcomeLabel, progressText, rateWaitText, reasonText, resendTargets, runChunks, runFailureText, sendWithRateLimitRetry,
  signInAccess, slipRows, stateHelp, stateLabel, summaryLine, tallyResults, waitSeconds,
  type BulkKind, type BulkOutcome, type BulkReason, type BulkResult, type SignInPerson,
} from "./bulkInvitations";

const person = (id: string, over: Partial<SignInPerson> = {}): SignInPerson => ({
  id, learnerId: null, name: `Person ${id}`, role: null, hasEmail: true, state: "not_invited", invitedAt: null, expiresAt: null, delivery: null, lastSignInAt: null, ...over,
});
const result = (personId: string, outcome: BulkOutcome, over: Partial<BulkResult> = {}): BulkResult => ({ personId, outcome, reason: null, delivery: null, ...over });
const rateLimited = (retryAfter: number | null) => new ApiError({ status: 429, code: "rate_limited", message: "slow down", retryAfterSeconds: retryAfter });
const instant = async () => {};

describe("chunking", () => {
  it("uses the API's caps: 25 staff, 25 guardians, 50 learners", () => {
    expect(BULK_CHUNK_SIZE).toEqual({ staff: 25, guardians: 25, learners: 50 });
  });

  it("splits in order, with a short last chunk, and never makes an empty chunk", () => {
    const ids = Array.from({ length: 60 }, (_, i) => `p${i}`);
    const staff = bulkChunks("staff", ids);
    expect(staff.map((c) => c.length)).toEqual([25, 25, 10]);
    expect(staff.flat()).toEqual(ids);
    expect(bulkChunks("learners", ids).map((c) => c.length)).toEqual([50, 10]);
    expect(bulkChunks("guardians", ids.slice(0, 25)).map((c) => c.length)).toEqual([25]);
    expect(bulkChunks("staff", [])).toEqual([]);
  });
});

describe("waiting on a 429", () => {
  it("waits what the server asked, at least a second, at most two minutes, and ten seconds when it said nothing", () => {
    expect(waitSeconds(7)).toBe(7);
    expect(waitSeconds(0)).toBe(BULK_DEFAULT_WAIT_SECONDS);
    expect(waitSeconds(null)).toBe(BULK_DEFAULT_WAIT_SECONDS);
    expect(waitSeconds(undefined)).toBe(BULK_DEFAULT_WAIT_SECONDS);
    expect(waitSeconds(0.2)).toBe(1);
    expect(waitSeconds(9999)).toBe(BULK_MAX_WAIT_SECONDS);
  });

  it("sends the SAME call again after the wait, and answers with the retry's answer", async () => {
    const waits: number[] = [];
    const sent: string[][] = [];
    const chunk = ["a", "b"];
    let n = 0;
    const out = await sendWithRateLimitRetry(
      async () => { sent.push(chunk); if (++n < 3) throw rateLimited(n === 1 ? 4 : 2); return "ok"; },
      { sleep: async (ms) => { waits.push(ms); }, onWait: () => {} },
    );
    expect(out).toBe("ok");
    expect(waits).toEqual([4000, 2000]);
    expect(sent).toHaveLength(3);
    expect(sent.every((c) => c === chunk)).toBe(true);
  });

  it("tells the page about each wait", async () => {
    const seen: { seconds: number; attempt: number; maxRetries: number }[] = [];
    let n = 0;
    await sendWithRateLimitRetry(async () => { if (++n < 2) throw rateLimited(3); }, { sleep: instant, onWait: (w) => seen.push(w) });
    expect(seen).toEqual([{ seconds: 3, attempt: 1, maxRetries: BULK_MAX_RATE_RETRIES }]);
  });

  it("gives up after the bounded number of retries and throws the 429", async () => {
    let calls = 0;
    const err = await sendWithRateLimitRetry(async () => { calls++; throw rateLimited(1); }, { maxRetries: 2, sleep: instant }).catch((e) => e);
    expect(calls).toBe(3);
    expect(err).toBeInstanceOf(ApiError);
    expect((err as ApiError).code).toBe("rate_limited");
    let all = 0;
    await sendWithRateLimitRetry(async () => { all++; throw rateLimited(1); }, { sleep: instant }).catch(() => {});
    expect(all).toBe(BULK_MAX_RATE_RETRIES + 1);
  });

  it("does not wait for anything else: a 403, a 500 and a lost connection are thrown at once", async () => {
    for (const err of [
      new ApiError({ status: 403, code: "forbidden", message: "no" }),
      new ApiError({ status: 500, code: "internal_error", message: "boom" }),
      new ApiError({ status: 0, code: "network_error", message: "offline" }),
      new Error("plain"),
    ]) {
      let calls = 0;
      await expect(sendWithRateLimitRetry(async () => { calls++; throw err; }, { sleep: instant })).rejects.toBe(err);
      expect(calls).toBe(1);
    }
  });

  it("stops while waiting when the person pressed Stop, without sending again", async () => {
    let calls = 0;
    let stop = false;
    await expect(
      sendWithRateLimitRetry(async () => { calls++; throw rateLimited(5); }, { sleep: async () => { stop = true; }, shouldStop: () => stop }),
    ).rejects.toBeInstanceOf(BulkStoppedError);
    expect(calls).toBe(1);
  });
});

describe("running the chunks", () => {
  const people = (n: number) => Array.from({ length: n }, (_, i) => `p${i}`);

  it("sends one chunk at a time, in order, and waits for afterChunk before the next", async () => {
    const log: string[] = [];
    let inFlight = 0;
    let maxInFlight = 0;
    const end = await runChunks({
      kind: "staff",
      items: people(60),
      send: async (c) => {
        inFlight++; maxInFlight = Math.max(maxInFlight, inFlight);
        log.push(`send ${c.length}`);
        await Promise.resolve();
        inFlight--;
        return c.length;
      },
      afterChunk: async ({ index, of, answer }) => {
        log.push(`after ${index}/${of} ${answer}`);
        await new Promise((r) => setTimeout(r, 5));
        log.push(`done ${index}`);
      },
      sleep: instant,
    });
    expect(end).toEqual({ status: "done", answered: 3, of: 3, unsent: 0 });
    expect(maxInFlight).toBe(1);
    expect(log).toEqual(["send 25", "after 1/3 25", "done 1", "send 25", "after 2/3 25", "done 2", "send 10", "after 3/3 10", "done 3"]);
  });

  it("re-sends the same chunk after a 429 and carries on", async () => {
    const bodies: string[][] = [];
    let hit = false;
    const end = await runChunks({
      kind: "learners", items: people(70),
      send: async (c) => { bodies.push(c); if (c[0] === "p50" && !hit) { hit = true; throw rateLimited(2); } return c.length; },
      afterChunk: () => {}, sleep: instant,
    });
    expect(end.status).toBe("done");
    expect(bodies.map((b) => b.length)).toEqual([50, 20, 20]);
    expect(bodies[1]).toEqual(bodies[2]);
  });

  it("stops at the first failure that is not a 429, and counts the people not sent", async () => {
    const boom = new ApiError({ status: 500, code: "internal_error", message: "boom" });
    const end = await runChunks({
      kind: "staff", items: people(60),
      send: async (c) => { if (c[0] === "p25") throw boom; return c.length; },
      afterChunk: () => {}, sleep: instant,
    });
    expect(end).toEqual({ status: "failed", answered: 1, of: 3, unsent: 35, error: boom });
  });

  it("stops before the next chunk when Stop was pressed, and says how many were not sent", async () => {
    let stop = false;
    const sent: number[] = [];
    const end = await runChunks({
      kind: "staff", items: people(60),
      send: async (c) => { sent.push(c.length); return c.length; },
      afterChunk: ({ index }) => { if (index === 1) stop = true; },
      shouldStop: () => stop, sleep: instant,
    });
    expect(end).toEqual({ status: "stopped", answered: 1, of: 3, unsent: 35 });
    expect(sent).toEqual([25]);
  });

  it("has nothing to do for nobody", async () => {
    expect(await runChunks({ kind: "staff", items: [], send: async () => 1, afterChunk: () => {}, sleep: instant })).toEqual({ status: "done", answered: 0, of: 0, unsent: 0 });
  });
});

describe("merging and counting results", () => {
  it("keeps the order people were first answered, and a person named again takes the newer answer once", () => {
    const first = [result("a", "created", { delivery: "sent" }), result("b", "refused", { reason: "no_email" })];
    const second = [result("b", "already_invited"), result("c", "created", { delivery: "failed" })];
    const merged = mergeResults(first, second);
    expect(merged.map((r) => [r.personId, r.outcome])).toEqual([["a", "created"], ["b", "already_invited"], ["c", "created"]]);
    expect(first).toHaveLength(2);
  });

  it("counts each outcome and the e-mails sent and not delivered from the list itself", () => {
    const t = tallyResults([
      result("1", "created", { delivery: "sent" }), result("2", "created", { delivery: "sent" }), result("3", "created", { delivery: "failed" }), result("4", "created", { delivery: "not_configured" }),
      result("5", "already_invited"), result("6", "already_has_account"), result("7", "not_invited"), result("8", "refused", { reason: "archived" }), result("9", "not_found"),
    ]);
    expect(t).toEqual({ requested: 9, created: 4, alreadyInvited: 1, alreadyHasAccount: 1, notInvited: 1, refused: 1, notFound: 1, sent: 2, failed: 1 });
    expect(tallyResults([])).toEqual(emptyTotals());
  });

  it("groups by outcome, and a refusal by its reason, in a fixed order", () => {
    const groups = groupResults("guardians", [
      result("1", "refused", { reason: "no_relationship" }), result("2", "created"), result("3", "refused", { reason: "no_email" }),
      result("4", "refused", { reason: "no_email" }), result("5", "already_invited"), result("6", "not_found"),
    ]);
    expect(groups.map((g) => g.key)).toEqual(["created", "already_invited", "refused:no_email", "refused:no_relationship", "not_found"]);
    expect(groups.find((g) => g.key === "refused:no_email")!.personIds).toEqual(["3", "4"]);
  });
});

describe("who the buttons are for", () => {
  it("Invite everyone not invited: never invited, with an e-mail, not a school administrator; the rest are counted apart", () => {
    const list = [
      person("a"), person("b", { hasEmail: false }), person("c", { state: "invited" }), person("d", { role: "school_admin" }),
      person("e", { role: "teacher" }), person("f", { state: "expired" }), person("g", { state: "accepted" }),
    ];
    const staff = inviteTargets("staff", list);
    expect(staff.send.map((p) => p.id)).toEqual(["a", "e"]);
    expect(staff.noEmail.map((p) => p.id)).toEqual(["b"]);
    expect(staff.administrators.map((p) => p.id)).toEqual(["d"]);
    const guardians = inviteTargets("guardians", [person("a", { learnerId: "l1" }), person("b", { hasEmail: false })]);
    expect(guardians.send.map((p) => p.id)).toEqual(["a"]);
    expect(guardians.noEmail.map((p) => p.id)).toEqual(["b"]);
  });

  it("learners have no address: everyone without a login is sent, hasEmail does not matter", () => {
    expect(inviteTargets("learners", [person("a", { hasEmail: null }), person("b", { state: "invited", hasEmail: null })]).send.map((p) => p.id)).toEqual(["a"]);
  });

  it("Send again: an invitation that ran out, and one open for a day or more; not a fresh one, not nobody-invited, not learners", () => {
    const now = Date.parse("2026-12-10T12:00:00Z");
    const ago = (ms: number) => new Date(now - ms).toISOString();
    const list = [
      person("expired", { state: "expired" }),
      person("old", { state: "invited", invitedAt: ago(RESEND_AFTER_MS) }),
      person("fresh", { state: "invited", invitedAt: ago(RESEND_AFTER_MS - 60_000) }),
      person("undated", { state: "invited" }),
      person("never"), person("signed", { state: "accepted" }),
      person("noEmail", { state: "expired", hasEmail: false }),
      person("admin", { state: "expired", role: "school_admin" }),
    ];
    expect(resendTargets("staff", list, now).map((p) => p.id)).toEqual(["expired", "old"]);
    expect(resendTargets("guardians", list.filter((p) => p.role !== "school_admin"), now).map((p) => p.id)).toEqual(["expired", "old"]);
    expect(resendTargets("learners", list, now)).toEqual([]);
  });

  it("filters by name without regard to case or extra spaces, and keeps everyone for an empty box", () => {
    const list = [person("1", { name: "Amina Noor" }), person("2", { name: "Brian  Otieno" }), person("3", { name: "Noor Hassan" })];
    expect(filterByName(list, "noor").map((p) => p.id)).toEqual(["1", "3"]);
    expect(filterByName(list, "  brian otieno ").map((p) => p.id)).toEqual(["2"]);
    expect(filterByName(list, "").map((p) => p.id)).toEqual(["1", "2", "3"]);
    expect(filterByName(list, "zzz")).toEqual([]);
  });
});

describe("who may see the page", () => {
  const codes = (...c: string[]) => c;

  it("shows nothing to someone without identity.accounts.manage, whatever else they hold", () => {
    expect(signInAccess([])).toEqual({ page: false, staff: false, guardians: false, learners: false });
    expect(signInAccess(codes("resource.staff.read", "resource.guardian.read", "resource.learner.read", "resource.learner.write"))).toEqual({ page: false, staff: false, guardians: false, learners: false });
  });

  it("shows each tab only with its own rights: the invite right plus the directory read, and for learners the office right plus the read", () => {
    expect(signInAccess(codes("identity.accounts.manage"))).toEqual({ page: true, staff: false, guardians: false, learners: false });
    expect(signInAccess(codes("identity.accounts.manage", "resource.staff.read"))).toMatchObject({ staff: true, guardians: false, learners: false });
    expect(signInAccess(codes("identity.accounts.manage", "resource.guardian.read"))).toMatchObject({ staff: false, guardians: true, learners: false });
    expect(signInAccess(codes("identity.accounts.manage", "resource.learner.read"))).toMatchObject({ learners: false });
    expect(signInAccess(codes("identity.accounts.manage", "resource.learner.write"))).toMatchObject({ learners: false });
    expect(signInAccess(codes("identity.accounts.manage", "resource.learner.read", "resource.learner.write"))).toMatchObject({ learners: true });
  });

  it("is a school administrator's menu entry only: a teacher or other staff holding admin areas cannot open it", () => {
    expect(NAV.school_admin.some((i) => i.to === "admin/sign-in-invitations" && i.label === "Sign-in invitations")).toBe(true);
    expect(mayOpenAdminPage("all", "admin/sign-in-invitations")).toBe(true);
    expect(mayOpenAdminPage(["people", "academics", "fees"], "admin/sign-in-invitations")).toBe(false);
    expect(mayOpenAdminPage([], "admin/sign-in-invitations")).toBe(false);
  });
});

describe("the words", () => {
  const kinds: BulkKind[] = ["staff", "guardians", "learners"];
  const outcomes: BulkOutcome[] = ["created", "already_invited", "already_has_account", "not_invited", "refused", "not_found"];
  const reasons: BulkReason[] = ["administrator_role", "no_email", "no_relationship", "archived", "invalid", "logins_exhausted"];

  it("has plain words for every outcome and every reason, for every kind, and no code word leaks through", () => {
    for (const kind of kinds) {
      for (const outcome of outcomes) {
        for (const reason of outcome === "refused" ? reasons : [null]) {
          const label = outcomeLabel(kind, outcome, reason);
          const detail = outcomeDetail(kind, outcome, reason);
          expect(label.length).toBeGreaterThan(3);
          expect(detail.length).toBeGreaterThan(10);
          for (const text of [label, detail]) expect(text).not.toMatch(/_|undefined|null/);
        }
      }
    }
    for (const reason of reasons) expect(reasonText(reason)).toMatch(/\.$/);
  });

  it("says login for learners and invitation or sign-in for the others", () => {
    expect(outcomeLabel("learners", "created")).toBe("Login made");
    expect(outcomeLabel("staff", "created")).toBe("Invitation made");
    expect(outcomeLabel("learners", "already_has_account")).toBe("Already has a login");
    expect(outcomeLabel("guardians", "already_has_account")).toBe("Already has a sign-in");
  });

  it("says what each reason means to the office", () => {
    expect(reasonText("no_email")).toContain("Add one on the People page");
    expect(reasonText("administrator_role")).toContain("platform invites administrators");
    expect(reasonText("logins_exhausted")).toContain("9,999");
  });

  it("says what every e-mail delivery means, and that a link not e-mailed is shown once", () => {
    expect(deliveryText("sent")).toBe("E-mail sent");
    expect(deliveryText("failed")).toContain("Send again");
    expect(deliveryText("not_configured")).toContain("shown once");
  });

  it("names the states and says what each means for the kind", () => {
    for (const s of ["not_invited", "invited", "expired", "accepted", "not_signed_in"] as const) expect(stateLabel(s)).not.toMatch(/_/);
    expect(stateHelp("learners", "invited")).toBe("Has a login but has never signed in.");
    expect(stateHelp("staff", "expired")).toContain("72 hours");
  });

  it("sums a run up in one sentence, leaving out what is zero", () => {
    expect(summaryLine("staff", { ...emptyTotals(), requested: 6, created: 4, sent: 3, failed: 1, alreadyInvited: 2 })).toBe("4 invitations made (3 e-mailed, 1 not delivered), 2 already invited.");
    expect(summaryLine("learners", { ...emptyTotals(), created: 1, alreadyHasAccount: 2, refused: 3 })).toBe("1 login made, 2 already had a login, 3 not done.");
    expect(summaryLine("guardians", { ...emptyTotals(), created: 2 })).toBe("2 invitations made (2 not e-mailed).");
    expect(summaryLine("staff", emptyTotals())).toBe("Nothing was done.");
  });

  it("says what a guardian without an address needs, what administrators are, and what waiting means", () => {
    expect(guardianNoEmailNote(1)).toContain("1 guardian has no e-mail address");
    expect(guardianNoEmailNote(3)).toContain("3 guardians have no e-mail address");
    expect(administratorsNote(2)).toContain("platform invites administrators");
    const wait = rateWaitText({ seconds: 12, attempt: 2, maxRetries: 6 });
    expect(wait).toContain("12 seconds");
    expect(wait).toContain("same batch");
    expect(wait).toContain("Nobody is sent twice");
    expect(progressText(0, 3)).toBe("Batch 1 of 3");
    expect(progressText(3, 3)).toBe("Batch 3 of 3");
  });

  it("explains a stop in words: the limit, a refusal, and a lost answer (which for learners may have lost passwords)", () => {
    expect(runFailureText("staff", rateLimited(5), false)).toContain("sending limit");
    expect(runFailureText("staff", new ApiError({ status: 403, code: "forbidden", message: "no" }), false)).toContain("school administrators");
    expect(runFailureText("learners", new ApiError({ status: 403, code: "forbidden", message: "no" }), true)).toContain("school office");
    const lost = runFailureText("learners", new ApiError({ status: 0, code: "timeout", message: "The server took too long to answer." }), true);
    expect(lost).toContain("passwords could not be shown");
    expect(lost).toContain("password reset");
    const staff = runFailureText("staff", new ApiError({ status: 0, code: "network_error", message: "Can't reach the server." }), false);
    expect(staff).toContain("Nothing was lost");
    expect(staff).not.toContain("passwords");
  });
});

describe("what is shown once", () => {
  it("builds the slip sorted by name, and says Unknown learner when the name is not known", () => {
    const names = new Map([["l1", "Zawadi Mwangi"], ["l2", "Amani Kariuki"]]);
    const rows = slipRows([
      { personId: "l1", loginId: "ST-0001", password: "pw-one" },
      { personId: "l3", loginId: "ST-0003", password: "pw-three" },
      { personId: "l2", loginId: "ST-0002", password: "pw-two" },
    ], names);
    expect(rows.map((r) => r.name)).toEqual(["Amani Kariuki", "Unknown learner", "Zawadi Mwangi"]);
    expect(rows[0]).toEqual({ personId: "l2", name: "Amani Kariuki", loginId: "ST-0002", password: "pw-two" });
  });

  it("knows when a chunk holds anything that cannot be shown again", () => {
    expect(holdsSecrets({ logins: [], links: [] })).toBe(false);
    expect(holdsSecrets({ logins: [{ personId: "a", loginId: "ST-1", password: "x" }], links: [] })).toBe(true);
    expect(holdsSecrets({ logins: [], links: [{ personId: "a", kind: "staff", token: "t", expiresAt: "2026-12-10T00:00:00Z" }] })).toBe(true);
  });
});

describe("the capability flag", () => {
  afterEach(() => initBackend({ kind: "supabase" }));

  it("is on for the API build and off for the Supabase build, whose People page is unchanged", () => {
    initBackend({ kind: "supabase" });
    expect(peopleCapabilities().signInInvitations).toBe(false);
    initBackend({ kind: "api", apiUrl: "https://api.test" });
    expect(peopleCapabilities().signInInvitations).toBe(true);
  });
});
