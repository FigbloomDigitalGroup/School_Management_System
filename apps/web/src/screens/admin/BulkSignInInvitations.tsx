import { useCallback, useEffect, useRef, useState } from "react";
import {
  BULK_CHUNK_SIZE, administratorsNote, apiSmsStatus, apiBulkCreateStudentAccounts, apiBulkInviteGuardians, apiBulkInvitePhoneGuardians, apiBulkInviteStaff,
  apiBulkResetStudentPasswords, apiSignInAccess, apiSignInStatusAll,
  bulkChunks, guardianNoEmailNote, holdsSecrets, inviteTargets, learnerResendNote, mergeResults, progressText, rateWaitText, resendTargets,
  runChunks, runFailureText, summaryLine, tallyResults, userMessage,
  type BulkAnswer, type BulkKind, type BulkMode, type BulkResult, type InviteLink, type LearnerLogin, type SignInAccess, type SignInCounts,
  type SignInPerson, type WaitInfo,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Button } from "../../components/ui/Button";
import { confirmDialog } from "../../components/ui/Confirm";
import { TextField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { Skeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useTenantSession } from "../../lib/sessionContext";
import { CountsStrip, KIND_TAB_LABEL, LearnerSlip, LinksOnce, PeopleToChase, ResultsTable, RunProgress, kindNoun } from "./BulkSignInInvitationsView";

/**
 * Sign-in invitations (admin/sign-in-invitations): at the move from Supabase every person is invited again, because the old
 * passwords cannot be carried over. Three tabs (staff, guardians, learners): where everyone is, who has not signed in yet, "Invite everyone
 * not invited" and "Send again", sent ONE batch at a time (the system counts people against its limits, so batches are never sent in
 * parallel, and a "wait" answer is waited out and the same batch sent again). A learner login comes with a one-time password that is shown
 * once: the run stops after each batch that made some, so the slip is on screen (and can be printed) BEFORE the next batch is sent.
 *
 * Passwords and links live in this component's state only: never in storage, the address, a toast, the console or an error report; they are
 * dropped when the page is left, and the tab asks before it is closed while any are on screen. See docs/web-on-api/sign-in-invitations.md.
 */
export function BulkSignInInvitations() {
  const { tenant } = useTenantSession();
  const [access, setAccess] = useState<SignInAccess | null>(null);
  const [tab, setTab] = useState<BulkKind | null>(null);

  useEffect(() => {
    let live = true;
    setAccess(null);
    void apiSignInAccess(tenant.id).then((a) => { if (live) { setAccess(a); setTab((t) => t ?? firstAllowed(a)); } });
    return () => { live = false; };
  }, [tenant.id]);

  const kinds: BulkKind[] = access ? (["staff", "guardians", "learners"] as const).filter((k) => access[k]) : [];

  return (
    <>
      <PageHead
        eyebrow="School · access"
        title="Sign-in invitations"
        blurb="When a school moves to the new system, every person is invited again, because the old passwords cannot be carried over. Invite staff and guardians by e-mail and make learner logins here, a batch at a time, and see who has not signed in yet."
      />
      <div className="grid gap-5 p-4 sm:p-7">
        {access === null ? (
          <div className="space-y-3"><Skeleton className="h-10 w-72" /><Skeleton className="h-40 w-full" /></div>
        ) : !access.page || kinds.length === 0 ? (
          <p className="rounded-lg border border-line bg-white px-4 py-3 text-small text-ink-muted">
            This page is for school administrators. You do not have the right to invite people to sign in here.
          </p>
        ) : (
          <>
            <div role="tablist" aria-label="Who to invite" className="flex flex-wrap gap-1 self-start rounded-lg border border-line bg-white p-1">
              {kinds.map((k) => (
                <button
                  key={k} id={`signins-tab-${k}`} role="tab" type="button" aria-selected={tab === k} aria-controls={`signins-panel-${k}`}
                  onClick={() => setTab(k)}
                  className={`rounded px-3.5 py-2 text-small font-semibold ${tab === k ? "bg-forest text-white" : "text-ink-muted hover:bg-page"}`}
                >
                  {KIND_TAB_LABEL[k]}
                </button>
              ))}
            </div>
            {/* All tabs stay mounted once opened, so a slip on one tab is not lost by looking at another. */}
            {kinds.map((k) => (
              <KindPanel key={k} kind={k} tenantId={tenant.id} schoolName={tenant.name} active={tab === k} />
            ))}
          </>
        )}
      </div>
    </>
  );
}

function firstAllowed(a: SignInAccess): BulkKind | null {
  return a.staff ? "staff" : a.guardians ? "guardians" : a.learners ? "learners" : null;
}

type Loaded = { counts: SignInCounts; people: SignInPerson[] };

type BulkAction = BulkMode | "phone_invite" | "reset_passwords";

type RunView =
  | { status: "idle" }
  | { status: "running"; mode: BulkAction; answered: number; of: number; people: number; wait: WaitInfo | null }
  | { status: "finished"; mode: BulkAction; text: string; ok: boolean };

interface Batch { index: number; logins: LearnerLogin[] }

/** Waits `ms`, but wakes at once when `stopped()` becomes true (checked twice a second). */
async function sleepUnlessStopped(ms: number, stopped: () => boolean): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end && !stopped()) await new Promise<void>((r) => setTimeout(r, Math.min(500, Math.max(0, end - Date.now()))));
}

/** Two answers to one chunk (e-mail guardians, then phone guardians) as one: results and the once-shown links together. */
function joinAnswers(a: BulkAnswer, b: BulkAnswer): BulkAnswer {
  const results = [...a.results, ...b.results];
  return { mode: a.mode, results, totals: tallyResults(results), secrets: { logins: [...a.secrets.logins, ...b.secrets.logins], links: [...a.secrets.links, ...b.secrets.links] } };
}

async function sendChunk(kind: BulkKind, tenantId: string, mode: BulkAction, people: SignInPerson[]): Promise<BulkAnswer> {
  if (kind === "staff") return apiBulkInviteStaff(tenantId, people.map((p) => p.id), mode === "resend" ? "resend" : "invite");
  if (kind === "guardians") {
    const toGuardian = (p: SignInPerson) => ({ guardianId: p.id, learnerId: p.learnerId });
    if (mode === "phone_invite") return apiBulkInvitePhoneGuardians(tenantId, people.map(toGuardian));
    // "Invite everyone not invited" with texts on: a guardian with no e-mail address is invited by text, the rest by e-mail.
    const byPhone = mode === "invite" ? people.filter((p) => p.hasEmail === false) : [];
    if (byPhone.length > 0) {
      const byEmail = people.filter((p) => p.hasEmail !== false);
      const phone = await apiBulkInvitePhoneGuardians(tenantId, byPhone.map(toGuardian));
      if (byEmail.length === 0) return phone;
      return joinAnswers(await apiBulkInviteGuardians(tenantId, byEmail.map(toGuardian), "invite"), phone);
    }
    return apiBulkInviteGuardians(tenantId, people.map((p) => ({ guardianId: p.id, learnerId: p.learnerId })), mode === "resend" ? "resend" : "invite");
  }
  if (mode === "reset_passwords") return apiBulkResetStudentPasswords(tenantId, people.map((p) => p.id));
  return apiBulkCreateStudentAccounts(tenantId, people.map((p) => p.id));
}

function printSlip() {
  document.body.classList.add("printing-slip");
  const done = () => { document.body.classList.remove("printing-slip"); window.removeEventListener("afterprint", done); };
  window.addEventListener("afterprint", done);
  window.print();
  // browsers whose print() returns only after the dialog closes, and those that never fire afterprint
  setTimeout(done, 1000);
}

function KindPanel({ kind, tenantId, schoolName, active }: { kind: BulkKind; tenantId: string; schoolName: string; active: boolean }) {
  const toast = useToast();
  const [opened, setOpened] = useState(active);
  const [data, setData] = useState<Loaded | null>(null);
  const [error, setError] = useState<Error | null>(null);
  const [query, setQuery] = useState("");
  const [run, setRun] = useState<RunView>({ status: "idle" });
  const [results, setResults] = useState<BulkResult[]>([]);
  // What is shown once. Component state only: nothing here is written to storage, the address, a toast, the console or a report.
  const [batches, setBatches] = useState<Batch[]>([]);
  const [links, setLinks] = useState<InviteLink[]>([]);
  const [slipScope, setSlipScope] = useState<"batch" | "all">("batch");
  const [gate, setGate] = useState<{ batch: number; of: number } | null>(null);
  // Guardians with only a phone are invited by text in "Invite everyone" when the school can send texts now.
  const [smsOn, setSmsOn] = useState(false);
  const names = useRef(new Map<string, string>());
  const stop = useRef(false);
  const release = useRef<(() => void) | null>(null);
  const alive = useRef(true);

  const hasSecrets = batches.length > 0 || links.length > 0;

  useEffect(() => { if (active) setOpened(true); }, [active]);

  const load = useCallback(async () => {
    setError(null);
    try {
      const next = await apiSignInStatusAll(tenantId, kind, "not_signed_in");
      for (const p of next.people) names.current.set(p.id, p.name);
      if (alive.current) setData(next);
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err : new Error(userMessage(err)));
    }
  }, [tenantId, kind]);

  useEffect(() => { if (opened) void load(); }, [opened, load]);
  useEffect(() => {
    if (!opened || kind !== "guardians") return;
    let live = true;
    void apiSmsStatus(tenantId).then((s) => { if (live) setSmsOn(s.configured && s.remaining > 0); }, () => { if (live) setSmsOn(false); });
    return () => { live = false; };
  }, [opened, kind, tenantId]);

  // Leaving the page drops everything: stop a run in progress, let a waiting run end, and forget what was shown once.
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      stop.current = true;
      release.current?.();
      setBatches([]);
      setLinks([]);
    };
  }, []);

  // Closing or reloading the tab with passwords or links on screen: the browser asks first. (It cannot say why; the page does.)
  useEffect(() => {
    if (!hasSecrets) return;
    const warn = (e: BeforeUnloadEvent) => { e.preventDefault(); e.returnValue = ""; };
    window.addEventListener("beforeunload", warn);
    return () => window.removeEventListener("beforeunload", warn);
  }, [hasSecrets]);

  const inviting = data ? inviteTargets(kind, data.people) : null;
  const again = data ? resendTargets(kind, data.people, Date.now()) : [];
  const resettable = kind === "learners" && data ? data.people.filter((p) => p.state === "accepted") : [];
  const phoneOnly = kind === "guardians" && inviting ? inviting.noEmail : [];
  // With texts on, "Invite everyone not invited" includes the phone-only guardians (they are texted); otherwise they stay a separate button.
  const inviteAll = smsOn && inviting ? [...inviting.send, ...phoneOnly] : (inviting?.send ?? []);
  const running = run.status === "running";

  async function start(mode: BulkAction, targets: SignInPerson[]) {
    if (running || targets.length === 0) return;
    const batchesToSend = bulkChunks(kind, targets).length;
    const who = `${targets.length} ${kindNoun(kind, targets.length)}`;
    const ok = await confirmDialog(
      mode === "reset_passwords"
        ? {
            title: `Reset passwords for ${who}?`,
            body: `Each learner gets a new one-time password and any active sign-in ends. They go ${BULK_CHUNK_SIZE.learners} at a time (${batchesToSend} ${batchesToSend === 1 ? "batch" : "batches"}). After each batch the new passwords appear on a printable slip, and the next batch waits until you press Continue.`,
            confirmLabel: "Reset passwords",
            danger: true,
          }
        : mode === "phone_invite"
          ? {
              title: `Create phone handoff links for ${who}?`,
              body: `Each guardian without an e-mail address gets a one-time invitation link shown once on this page to share by hand. They go ${BULK_CHUNK_SIZE.guardians} at a time (${batchesToSend} ${batchesToSend === 1 ? "batch" : "batches"}).`,
              confirmLabel: "Create phone links",
            }
          : kind === "learners"
            ? {
                title: `Make logins for ${who}?`,
                body: `They go ${BULK_CHUNK_SIZE.learners} at a time (${batchesToSend} ${batchesToSend === 1 ? "batch" : "batches"}). After each batch the passwords are shown on a slip, and the next batch waits until you press Continue. The passwords cannot be shown again, so print each slip.`,
                confirmLabel: "Make logins",
              }
            : mode === "resend"
              ? {
                  title: `Send again to ${who}?`,
                  body: `Each gets a new invitation by e-mail, and the old link stops working. They go ${BULK_CHUNK_SIZE[kind]} at a time (${batchesToSend} ${batchesToSend === 1 ? "batch" : "batches"}); the system may ask us to wait between batches.`,
                  confirmLabel: "Send again",
                }
              : {
                  title: `Invite ${who}?`,
                  body: `Each gets an invitation by e-mail that lasts 72 hours. They go ${BULK_CHUNK_SIZE[kind]} at a time (${batchesToSend} ${batchesToSend === 1 ? "batch" : "batches"}); the system may ask us to wait between batches. Anyone already invited is skipped.`,
                  confirmLabel: "Send invitations",
                },
    );
    if (!ok || !alive.current) return;

    stop.current = false;
    setResults([]);
    setSlipScope("batch");
    setRun({ status: "running", mode, answered: 0, of: batchesToSend, people: targets.length, wait: null });
    let soFar: BulkResult[] = [];

    const end = await runChunks({
      kind,
      items: targets,
      send: (people) => sendChunk(kind, tenantId, mode, people),
      sleep: (ms) => sleepUnlessStopped(ms, () => stop.current),
      shouldStop: () => stop.current,
      onWait: (wait) => { if (alive.current) setRun((r) => (r.status === "running" ? { ...r, wait } : r)); },
      afterChunk: async ({ index, of, answer }) => {
        if (!alive.current) return;
        soFar = mergeResults(soFar, answer.results);
        setResults(soFar);
        setRun((r) => (r.status === "running" ? { ...r, answered: index, wait: null } : r));
        const s = answer.secrets;
        if (s.logins.length > 0) setBatches((b) => [...b, { index, logins: s.logins }]);
        if (s.links.length > 0) setLinks((l) => [...l, ...s.links]);
        // The next batch is not sent until the administrator has seen this slip (or these links) and pressed Continue.
        if (holdsSecrets(s) && index < of) {
          setGate({ batch: index, of });
          await new Promise<void>((resolve) => { release.current = resolve; });
          release.current = null;
          if (alive.current) setGate(null);
        }
      },
    });
    if (!alive.current) return;

    setGate(null);
    const totals = tallyResults(soFar);
    const textedCount = soFar.filter((r) => r.delivery === "texted").length;
    const unsent = end.unsent;
    let text: string;
    if (end.status === "done") text = `Done. ${summaryLine(kind, totals, textedCount)}`;
    else if (end.status === "stopped") text = `Stopped. ${summaryLine(kind, totals, textedCount)} ${unsent} ${unsent === 1 ? "person was" : "people were"} not sent: press the button again to carry on.`;
    else text = `Stopped by a problem. ${soFar.length > 0 ? summaryLine(kind, totals, textedCount) + " " : ""}${runFailureText(kind, end.error, kind === "learners")}`;
    setRun({ status: "finished", mode, text, ok: end.status === "done" });
    // Counts only: never a person, a password or a link.
    toast(end.status === "done" ? text : text.split(". ")[0] + ".", end.status === "done" ? "default" : "error");
    setSlipScope("all");
    await load();
  }

  function carryOn(andStop = false) {
    if (andStop) stop.current = true;
    release.current?.();
  }

  async function clearShownOnce() {
    const ok = await confirmDialog({
      title: kind === "learners" ? "Clear the slip from this page?" : "Clear the links from this page?",
      body: kind === "learners"
        ? "The passwords will be gone for good. Only do this once you have printed or written them down."
        : "The links will be gone for good. Only do this once you have copied them.",
      confirmLabel: "Clear",
      danger: true,
    });
    if (ok && alive.current) { setBatches([]); setLinks([]); }
  }

  const allLogins = batches.flatMap((b) => b.logins);
  const shownLogins = slipScope === "batch" && batches.length > 0 ? batches[batches.length - 1]!.logins : allLogins;
  const shownBatchIndex = batches.length > 0 ? batches[batches.length - 1]!.index : 0;
  const date = new Date().toLocaleDateString("en-GB", { day: "numeric", month: "long", year: "numeric" });

  return (
    <div role="tabpanel" id={`signins-panel-${kind}`} aria-labelledby={`signins-tab-${kind}`} hidden={!active} className={active ? "grid gap-5" : "hidden"}>
      {error ? (
        <SectionError what="read who has signed in" error={error} onRetry={() => void load()} boxed />
      ) : !data ? (
        <div className="space-y-3"><Skeleton className="h-24 w-full" /><Skeleton className="h-56 w-full" /></div>
      ) : (
        <>
          <CountsStrip kind={kind} counts={data.counts} />

          <section aria-label="Send" className="rounded-lg border border-line bg-white p-4">
            <div className="flex flex-wrap items-center gap-2.5">
              <Button variant="primary" disabled={running || !inviting || inviteAll.length === 0} onClick={() => inviting && void start("invite", inviteAll)}>
                {kind === "learners"
                  ? `Make logins for everyone without one (${inviting?.send.length ?? 0})`
                  : `Invite everyone not invited (${inviteAll.length})`}
              </Button>
              {kind !== "learners" && (
                <Button disabled={running || again.length === 0} onClick={() => void start("resend", again)}>
                  Send again ({again.length})
                </Button>
              )}
              {kind === "guardians" && phoneOnly.length > 0 && !smsOn && (
                <Button disabled={running} onClick={() => void start("phone_invite", phoneOnly)}>
                  Create phone links ({phoneOnly.length})
                </Button>
              )}
              {kind === "learners" && resettable.length > 0 && (
                <Button disabled={running} onClick={() => void start("reset_passwords", resettable)}>
                  Reset passwords ({resettable.length})
                </Button>
              )}
              <Button disabled={running} onClick={() => void load()}>Reload the list</Button>
            </div>
            <ul className="mt-3 grid gap-1 text-[12px] leading-relaxed text-ink-muted">
              {kind !== "learners" && <li>Send again is for invitations that ran out, and for those sent more than a day ago that nobody has opened. It makes a new link and the old one stops working.</li>}
              {kind === "learners" && <li>{learnerResendNote()}</li>}
              {kind === "guardians" && inviting && inviting.noEmail.length > 0 && !smsOn && <li className="font-semibold text-warn-ink">{guardianNoEmailNote(inviting.noEmail.length)}</li>}
              {kind === "guardians" && inviting && inviting.noEmail.length > 0 && smsOn && <li>{inviting.noEmail.length} {inviting.noEmail.length === 1 ? "guardian has" : "guardians have"} no e-mail address, so the invitation link is texted to their phone. They choose a password and are texted a login ID.</li>}
              {kind === "staff" && inviting && inviting.administrators.length > 0 && <li>{administratorsNote(inviting.administrators.length)}</li>}
              {inviting && inviting.send.length === 0 && run.status !== "running" && <li>Nobody is waiting to be {kind === "learners" ? "given a login" : "invited"}.</li>}
            </ul>

            {run.status === "running" && (
              <div className="mt-4 grid gap-3" aria-live="polite">
                <RunProgress answered={run.answered} of={run.of} label={`${progressText(run.answered, run.of)}. ${run.people} ${kindNoun(kind, run.people)} in all.`} />
                {run.wait && <p className="rounded-md border border-line bg-page px-3 py-2 text-[12.5px]">{rateWaitText(run.wait)}</p>}
                {gate ? (
                  <div className="rounded-md border border-line bg-page px-3 py-2.5">
                    <p className="text-[12.5px] font-semibold">
                      Batch {gate.batch} of {gate.of} is done. {kind === "learners" ? "Print the slip below" : "Copy the links below"}, then press Continue to send the next batch.
                    </p>
                    <div className="mt-2 flex flex-wrap gap-2">
                      <Button variant="primary" onClick={() => carryOn()}>Continue with batch {gate.batch + 1}</Button>
                      <Button onClick={() => carryOn(true)}>Stop here</Button>
                    </div>
                  </div>
                ) : (
                  <div><Button onClick={() => { stop.current = true; }}>Stop after this batch</Button></div>
                )}
              </div>
            )}
            {run.status === "finished" && (
              <p role={run.ok ? "status" : "alert"} className={`mt-4 rounded-md border border-line px-3 py-2 text-[12.5px] ${run.ok ? "bg-page" : "bg-page font-semibold text-warn-ink"}`}>{run.text}</p>
            )}
          </section>

          {batches.length > 0 && (
            <div className="grid gap-2">
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={printSlip}>Print this slip</Button>
                {batches.length > 1 && (
                  <>
                    <Button onClick={() => setSlipScope("batch")} aria-pressed={slipScope === "batch"}>Show the latest batch only</Button>
                    <Button onClick={() => setSlipScope("all")} aria-pressed={slipScope === "all"}>Show all {allLogins.length}</Button>
                  </>
                )}
                <Button onClick={() => void clearShownOnce()}>Clear the slip</Button>
              </div>
              <LearnerSlip
                logins={shownLogins}
                names={names.current}
                title={`Learner logins, ${schoolName}, ${date}`}
                scopeNote={slipScope === "batch" && batches.length > 1 ? `Batch ${shownBatchIndex} of this run: ${shownLogins.length} logins.` : `${shownLogins.length} ${shownLogins.length === 1 ? "login" : "logins"}.`}
              />
            </div>
          )}
          {links.length > 0 && (
            <div className="grid gap-2">
              <div><Button onClick={() => void clearShownOnce()}>Clear the links</Button></div>
              <LinksOnce links={links} names={names.current} origin={window.location.origin} textNote={results.some((r) => r.delivery === "text_not_sent")} />
            </div>
          )}

          {results.length > 0 && <ResultsTable kind={kind} results={results} names={names.current} />}

          <section aria-label="Who has not signed in yet" className="grid gap-3">
            <TextField id={`signins-filter-${kind}`} label="Find a name" placeholder="Start typing a name" value={query} onChange={(e) => setQuery(e.target.value)} />
            <PeopleToChase kind={kind} people={data.people} query={query} />
          </section>
        </>
      )}
    </div>
  );
}
