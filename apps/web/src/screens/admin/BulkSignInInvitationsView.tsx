import {
  acceptInviteLink, deliveryText, filterByName, groupResults, slipRows, stateHelp, stateLabel,
  type BulkKind, type BulkResult, type InviteLink, type LearnerLogin, type SignInCounts, type SignInPerson, type SignInState,
} from "@figbloom/shared";
import { OneTimeValue } from "../../components/learners/GuardianInvite";
import { Badge, type Tone } from "../../components/ui/Badge";
import { Cell, DataTable } from "../../components/ui/DataTable";

/**
 * The parts of the "Sign-in invitations" page that only draw: the counts, the people still to chase, what a run did, the learner slip and
 * the links shown once. No data is read here and nothing is kept: the page that owns them is BulkSignInInvitations.tsx, so these can be
 * rendered and read as text in a test.
 */

const KIND_NOUN: Record<BulkKind, { many: string; one: string }> = {
  staff: { many: "staff", one: "staff member" },
  guardians: { many: "guardians", one: "guardian" },
  learners: { many: "learners", one: "learner" },
};

export const KIND_TAB_LABEL: Record<BulkKind, string> = { staff: "Staff", guardians: "Guardians", learners: "Learners" };

export function kindNoun(kind: BulkKind, n: number): string {
  return n === 1 ? KIND_NOUN[kind].one : KIND_NOUN[kind].many;
}

const shortDate = (iso: string | null) =>
  iso ? new Date(iso).toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric" }) : "";

const STATES: SignInState[] = ["not_invited", "invited", "expired", "accepted"];

/** The numbers for the whole school, one box per state. Each says its words as well as its number. */
export function CountsStrip({ kind, counts }: { kind: BulkKind; counts: SignInCounts }) {
  const n: Record<SignInState, number> = { not_invited: counts.notInvited, invited: counts.invited, expired: counts.expired, accepted: counts.accepted };
  const states = kind === "learners" ? STATES.filter((s) => s !== "expired") : STATES;
  return (
    <section aria-label="Where everyone is" className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
      {states.map((s) => (
        <div key={s} className="rounded-lg border border-line bg-white px-4 py-3">
          <div className="text-[11.5px] font-semibold text-ink-muted">{stateLabel(s)}</div>
          <div className="mt-1 text-h2 font-semibold tabular-nums">{n[s]}</div>
          <p className="mt-1 text-[11.5px] leading-snug text-ink-faint">{stateHelp(kind, s)}</p>
        </div>
      ))}
      <p className="text-[12px] text-ink-muted sm:col-span-2 lg:col-span-4">
        {counts.total} in the school. {counts.signedIn} {counts.signedIn === 1 ? "has" : "have"} signed in at least once.
      </p>
    </section>
  );
}

const STATE_TONE: Record<SignInState, Tone> = { not_invited: "warn", invited: "info", expired: "warn", accepted: "muted" };

/** What to write for a person in the "not signed in yet" list. A person with a sign-in who has not used it says so. */
export function personStatusText(p: SignInPerson): string {
  if (p.state === "accepted") return "Has a sign-in, not signed in yet";
  return stateLabel(p.state);
}

function personNote(kind: BulkKind, p: SignInPerson): string {
  if (kind === "staff" && p.role === "school_admin" && p.state === "not_invited") return "School administrator: invited by the platform";
  if (kind !== "learners" && p.hasEmail === false && p.state !== "accepted") return "No e-mail address";
  if (kind === "guardians" && p.delivery === "failed") return "E-mail not delivered";
  return "";
}

/** The people who have not signed in yet, filtered by name. The names come with the status read. */
export function PeopleToChase({ kind, people, query }: { kind: BulkKind; people: readonly SignInPerson[]; query: string }) {
  const shown = filterByName(people, query).sort((a, b) => a.name.localeCompare(b.name));
  return (
    <DataTable
      title={`${KIND_TAB_LABEL[kind]} who have not signed in yet (${people.length})`}
      rowsLabel={kindNoun(kind, 2)}
      columns={[
        { key: "name", header: "Name", width: "1.6fr", render: (p: SignInPerson) => <Cell>{p.name}</Cell> },
        { key: "state", header: "Where they are", width: "1.4fr", render: (p) => <Badge tone={STATE_TONE[p.state]}>{personStatusText(p)}</Badge> },
        { key: "sent", header: "Invited", width: "0.9fr", render: (p) => <Cell>{shortDate(p.invitedAt) || (kind === "learners" ? "" : "Not yet")}</Cell> },
        { key: "note", header: "Note", width: "1.6fr", render: (p) => <Cell>{personNote(kind, p)}</Cell> },
      ]}
      rows={shown}
      rowKey={(p) => p.id}
      minWidth="560px"
      empty={query.trim()
        ? { title: "Nobody matches that name", body: "Check the spelling, or clear the name box to see everyone." }
        : { title: "Everyone has signed in", body: `Every ${kindNoun(kind, 1)} on the list has signed in at least once.` }}
    />
  );
}

/** What a run did, by outcome and reason, with the names of the people in each group. */
export function ResultsTable({ kind, results, names }: { kind: BulkKind; results: readonly BulkResult[]; names: ReadonlyMap<string, string> }) {
  const groups = groupResults(kind, results);
  const delivery = (g: ReturnType<typeof groupResults>[number]): string[] => {
    if (g.outcome !== "created" || kind === "learners") return [];
    const found = new Set(results.filter((r) => g.personIds.includes(r.personId) && r.delivery).map((r) => r.delivery!));
    const lines = [...found].map(deliveryText);
    // "Texted to ***123" for each guardian whose link was texted (the number with all but its last three digits hidden).
    const hints = results.filter((r) => g.personIds.includes(r.personId) && r.delivery === "texted" && r.phoneHint).map((r) => r.phoneHint!);
    if (hints.length > 0) lines.push(`Texted to ${hints.slice(0, 8).join(", ")}${hints.length > 8 ? ` and ${hints.length - 8} more` : ""}`);
    return lines;
  };
  return (
    <div className="overflow-x-auto rounded-lg border border-line bg-white">
      <table className="w-full min-w-[480px] text-left text-small">
        <caption className="border-b border-line px-4 py-3 text-left text-body font-semibold">What happened ({results.length} {results.length === 1 ? "person" : "people"})</caption>
        <thead className="text-[11.5px] text-ink-muted">
          <tr>
            <th scope="col" className="px-4 py-2 font-semibold">Result</th>
            <th scope="col" className="px-2 py-2 text-right font-semibold">People</th>
            <th scope="col" className="px-4 py-2 font-semibold">Who, and what it means</th>
          </tr>
        </thead>
        <tbody>
          {groups.map((g) => {
            const list = g.personIds.map((id) => names.get(id) ?? "Unknown person");
            const shown = list.slice(0, 8);
            return (
              <tr key={g.key} className="border-t border-line align-top">
                <th scope="row" className="px-4 py-2.5 font-semibold">{g.label}</th>
                <td className="px-2 py-2.5 text-right tabular-nums">{g.personIds.length}</td>
                <td className="px-4 py-2.5 text-ink-muted">
                  <div>{g.detail}</div>
                  {delivery(g).map((d) => <div key={d} className="mt-0.5">{d}</div>)}
                  <div className="mt-0.5 text-[12px]">{shown.join(", ")}{list.length > shown.length ? ` and ${list.length - shown.length} more` : ""}</div>
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </div>
  );
}

/**
 * The learner slip: each new login and its one-time password, for printing. The page that owns the passwords keeps them in memory only;
 * this only draws them. `bulk-slip` is the class the print rule in index.css keeps visible while the slip is printed (body.printing-slip).
 */
export function LearnerSlip({ logins, names, title, scopeNote }: { logins: readonly LearnerLogin[]; names: ReadonlyMap<string, string>; title: string; scopeNote?: string }) {
  const rows = slipRows(logins, names);
  return (
    <section className="bulk-slip rounded-lg border border-line bg-white" aria-label="Learner logins to print">
      <header className="border-b border-line px-4 py-3">
        <h2 className="text-body font-semibold">{title}</h2>
        {scopeNote && <p className="mt-0.5 text-[12px] text-ink-muted">{scopeNote}</p>}
        <p className="mt-1 text-[12px] font-semibold text-warn-ink">
          These passwords cannot be shown again. Print this page or write them down now. Each learner chooses a new password the first time they sign in.
        </p>
      </header>
      <div className="overflow-x-auto">
        <table className="w-full min-w-[420px] text-left text-small">
          <caption className="sr-only">{title}</caption>
          <thead className="text-[11.5px] text-ink-muted">
            <tr>
              <th scope="col" className="px-4 py-2 font-semibold">Learner</th>
              <th scope="col" className="px-2 py-2 font-semibold">Login ID</th>
              <th scope="col" className="px-4 py-2 font-semibold">One-time password</th>
            </tr>
          </thead>
          <tbody>
            {rows.map((r) => (
              <tr key={r.personId} className="border-t border-line">
                <th scope="row" className="px-4 py-2 font-normal">{r.name}</th>
                <td className="px-2 py-2 font-mono text-[13px]">{r.loginId}</td>
                <td className="px-4 py-2 font-mono text-[13px]">{r.password}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </section>
  );
}

/** Links the system could not e-mail (e-mail is off here): shown once, to the administrator, so they can be handed over. */
export function LinksOnce({ links, names, origin, textNote }: { links: readonly InviteLink[]; names: ReadonlyMap<string, string>; origin: string; textNote?: boolean }) {
  return (
    <section className="rounded-lg border border-line bg-white p-4" aria-label="Invitation links to hand over">
      <h2 className="text-body font-semibold">Invitation links to hand over</h2>
      <p className="mt-1 text-[12px] font-semibold text-warn-ink">
        E-mail is off on this system, so these invitations were not sent. Each link works once and is shown only here, only now. Copy them before you leave this page.
      </p>
      {textNote && (
        <p className="mt-1 text-[12px] text-ink-muted">
          Some of these are for guardians whose text could not be sent (texts are off, the school has no texts left, or the number is not a Kenyan mobile). A link handed over by hand only works for someone who already has an account and is signed in.
        </p>
      )}
      <div className="mt-3 grid gap-3">
        {links.map((l) => (
          <OneTimeValue key={l.personId} label={names.get(l.personId) ?? "Unknown person"} value={acceptInviteLink(origin, l.token)} note={`Expires ${shortDate(l.expiresAt)}`} />
        ))}
      </div>
    </section>
  );
}

/** A progress bar that says its numbers in words too. */
export function RunProgress({ answered, of, label }: { answered: number; of: number; label: string }) {
  const pct = of > 0 ? Math.round((answered / of) * 100) : 0;
  return (
    <div>
      <div role="progressbar" aria-label="Batches sent" aria-valuemin={0} aria-valuemax={of} aria-valuenow={answered} aria-valuetext={`${answered} of ${of} batches done`} className="h-2.5 overflow-hidden rounded-full bg-sunken">
        <div className="h-full rounded-full bg-forest transition-all" style={{ width: `${pct}%` }} />
      </div>
      <p className="mt-1.5 text-[12px] text-ink-muted">{label}</p>
    </div>
  );
}
