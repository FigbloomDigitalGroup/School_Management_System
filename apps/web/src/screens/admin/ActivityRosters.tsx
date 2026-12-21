import { useEffect, useId, useState } from "react";
import { createPortal } from "react-dom";
import { formatShortDate } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Mono } from "../../components/ui/DataTable";
import {
  ALL_ACTIVITIES, NO_CLASS_LABEL, hasParticipants, memberCount, participantBilling, participantsCsv, rosterFileName, rosterPrintTitle, rosterRows, rosterSummary,
  validRosterPick, type ActivityReportRowView, type ActivityReportView, type ParticipantView,
} from "./ActivityReportView";

/**
 * Prints the rosters and nothing else. They are rendered under <body> (the portal below) only while printing; while `body.printing-rosters` is
 * set, index.css hides everything under <body> but that copy, so the rosters print from the first line over as many sheets as they need, each
 * activity on a new sheet. The title becomes the PDF's proposed file name. `done` runs once the print window has closed.
 */
function printRosterPage(title: string, done: () => void): () => void {
  const previousTitle = document.title;
  document.title = title;
  document.body.classList.add("printing-rosters");
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    document.body.classList.remove("printing-rosters");
    document.title = previousTitle;
    window.removeEventListener("afterprint", finish);
    done();
  };
  window.addEventListener("afterprint", finish);
  window.print();
  // browsers whose print() returns only after the dialog closes, and those that never fire afterprint
  const timer = setTimeout(finish, 1000);
  return () => {
    clearTimeout(timer);
    finish();
  };
}

/** Hands CSV text (it carries its own byte order mark) to the browser as a download. */
function downloadCsv(text: string, fileName: string): void {
  const url = URL.createObjectURL(new Blob([text], { type: "text/csv;charset=utf-8" }));
  const a = document.createElement("a");
  a.href = url;
  a.download = fileName;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

/**
 * One roster on the printed page: who is in the activity and nothing about money (a roster is passed to patrons and put up for the team, so it
 * names the learner, class and role only). Black on white and plain.
 */
export function RosterPrintSheet({ row, schoolName, termLabel, printedOn }: { row: ActivityReportRowView; schoolName: string; termLabel: string; printedOn: string }) {
  return (
    <article className="roster-print bg-white p-5 text-[13px] leading-snug text-black" aria-label={`Roster, ${row.name}`}>
      <header className="mb-3 border-b-2 border-black pb-2">
        <p className="text-[12px] font-semibold uppercase tracking-wide">{schoolName}</p>
        <h3 className="mt-1 text-[22px] font-semibold">{row.name}</h3>
        <p className="mt-1 text-[12px]">
          {row.kind} · {termLabel} · {memberCount(row.participants.length)}
          {row.patrons.length > 0 && <> · Patron{row.patrons.length === 1 ? "" : "s"}: {row.patrons.join(", ")}</>}
          {" "}· printed {printedOn}
        </p>
      </header>
      {row.participants.length === 0 ? (
        <p>Nobody is in {row.name} yet.</p>
      ) : (
        <table className="w-full border-collapse text-left">
          <thead>
            <tr className="border-b border-black text-[12px] font-semibold">
              <th scope="col" className="w-8 py-1.5 pr-2 text-right">No.</th>
              <th scope="col" className="px-2 py-1.5">Learner</th>
              <th scope="col" className="px-2 py-1.5">Admission no</th>
              <th scope="col" className="px-2 py-1.5">Class</th>
              <th scope="col" className="px-2 py-1.5">Role</th>
            </tr>
          </thead>
          <tbody>
            {row.participants.map((p, i) => (
              <tr key={p.learnerId} className="border-b border-[#BBB]">
                <td className="py-1.5 pr-2 text-right font-mono text-[12px]">{i + 1}</td>
                <th scope="row" className="px-2 py-1.5 text-left font-normal">{p.name}</th>
                <td className="px-2 py-1.5 font-mono text-[12.5px]">{p.admissionNo}</td>
                <td className="px-2 py-1.5">{p.className ?? NO_CLASS_LABEL}</td>
                <td className="px-2 py-1.5">{p.role ?? ""}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </article>
  );
}

function BillingCell({ p, row, money }: { p: ParticipantView; row: ActivityReportRowView; money: (minor: number) => string }) {
  const b = participantBilling(p, row);
  if (b.text === "") return <span className="text-ink-faint">—</span>;
  if (!p.billed) return <Badge tone="warn">{b.text}</Badge>;
  return (
    <>
      {b.amountMinor !== null && <Mono>{money(b.amountMinor)}</Mono>}
      <span className="ml-2 text-[12px] text-ink-muted">{b.text}</span>
    </>
  );
}

/**
 * "Who is in each activity" on the Activities report: a table per activity of every member (learner, admission number, class, role, when they
 * joined and what the term billed them under it), a choice to look at one activity, a CSV of what is shown and a Print of the rosters. It
 * only draws what the server's report lists (`participants`); nothing here decides who is a member.
 */
export function ActivityRosters({ view, schoolName, yearLabel, termLabel, currency, money }: {
  view: ActivityReportView;
  schoolName: string;
  yearLabel: string;
  termLabel: string;
  currency: string;
  money: (minor: number) => string;
}) {
  const selectId = useId();
  const [picked, setPicked] = useState(ALL_ACTIVITIES);
  const pick = validRosterPick(view, picked);
  const rows = rosterRows(view, pick);
  const only = pick === ALL_ACTIVITIES ? null : rows[0] ?? null;
  const [printing, setPrinting] = useState(false);
  const printedOn = new Date().toLocaleDateString("en-KE", { day: "numeric", month: "long", year: "numeric" });

  // the print window opens once the rosters are under <body> (this runs after the render that put them there)
  useEffect(() => {
    if (!printing) return undefined;
    return printRosterPage(rosterPrintTitle(schoolName, termLabel, only ? only.name : null), () => setPrinting(false));
  }, [printing, schoolName, termLabel, only]);

  const any = hasParticipants(view, pick);

  return (
    <section aria-label="Who is in each activity" className="grid gap-3">
      <div className="flex flex-wrap items-end justify-between gap-3">
        <div>
          <h2 className="text-small font-semibold">Who is in each activity</h2>
          <p className="text-[12.5px] text-ink-muted">{rosterSummary(rows)}</p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {view.rows.length > 1 && (
            <label htmlFor={selectId} className="flex items-center gap-2 text-[12.5px]">
              <span className="font-semibold">Show</span>
              <select
                id={selectId}
                value={pick}
                onChange={(e) => setPicked(e.target.value)}
                className="rounded-md border border-[#D3DAD5] bg-white px-2.5 py-1.5 text-[13px]"
              >
                <option value={ALL_ACTIVITIES}>All activities</option>
                {view.rows.map((r) => <option key={r.activityId} value={r.activityId}>{r.name}</option>)}
              </select>
            </label>
          )}
          <Button disabled={!any} onClick={() => downloadCsv(participantsCsv(view, pick, currency), rosterFileName(yearLabel, termLabel, only?.name))}>
            Download participants (CSV)
          </Button>
          <Button disabled={rows.length === 0} onClick={() => setPrinting(true)}>Print rosters</Button>
        </div>
      </div>

      {rows.map((r) => (
        <div key={r.activityId} className="overflow-x-auto rounded-lg border border-line bg-white">
          <div className="flex flex-wrap items-baseline justify-between gap-2 border-b border-line bg-sunken px-4 py-2.5">
            <h3 className="text-[13px] font-semibold">
              {r.name} <span className="font-normal text-ink-faint">· {r.kind}</span>
              {r.billingNote && <span className="ml-2 align-middle"><Badge tone="muted">{r.billingNote}</Badge></span>}
            </h3>
            <span className="text-[12px] text-ink-muted">
              {memberCount(r.participants.length)}
              {r.patrons.length > 0 && <> · Patron{r.patrons.length === 1 ? "" : "s"}: {r.patrons.join(", ")}</>}
            </span>
          </div>
          {r.participants.length === 0 ? (
            <p className="px-4 py-3 text-[12.5px] text-ink-muted">Nobody is in {r.name} yet.</p>
          ) : (
            <table className="w-full min-w-[720px] border-collapse text-left text-[13px]">
              <thead>
                <tr className="border-b border-line text-[11.5px] font-semibold text-ink-muted">
                  <th scope="col" className="px-4 py-2">Learner</th>
                  <th scope="col" className="px-3 py-2">Admission no</th>
                  <th scope="col" className="px-3 py-2">Class</th>
                  <th scope="col" className="px-3 py-2">Role</th>
                  <th scope="col" className="px-3 py-2">Joined</th>
                  <th scope="col" className="px-4 py-2">Billed this term</th>
                </tr>
              </thead>
              <tbody>
                {r.participants.map((p) => (
                  <tr key={p.learnerId} className="border-b border-line-soft last:border-0">
                    <th scope="row" className="px-4 py-2 text-left font-normal">{p.name}</th>
                    <td className="px-3 py-2 font-mono text-[12.5px]">{p.admissionNo}</td>
                    <td className="px-3 py-2 text-[12.5px]">{p.className ?? <span className="text-ink-faint">{NO_CLASS_LABEL}</span>}</td>
                    <td className="px-3 py-2 text-[12.5px]">{p.role ?? <span className="text-ink-faint">—</span>}</td>
                    <td className="px-3 py-2 text-[12.5px]">{formatShortDate(p.joinedOn) || p.joinedOn}</td>
                    <td className="px-4 py-2 text-[12.5px]"><BillingCell p={p} row={r} money={money} /></td>
                  </tr>
                ))}
              </tbody>
            </table>
          )}
        </div>
      ))}

      {printing &&
        createPortal(
          <div className="roster-print-root" aria-hidden="true">
            {rows.map((r) => <RosterPrintSheet key={r.activityId} row={r} schoolName={schoolName} termLabel={termLabel} printedOn={printedOn} />)}
          </div>,
          document.body,
        )}
    </section>
  );
}
