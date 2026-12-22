import { useEffect, useMemo, useState, type ChangeEvent, type ReactNode } from "react";
import { useNavigate } from "react-router-dom";
import {
  ImportRejectedError, apiApplyGuardianImport, apiApplyLearnerUpdatesImport, apiCheckOldBalances, apiFetchOldImportContext, apiImportLearners, apiImportOldBalances,
  apiPreviewGuardianImport, apiPreviewLearnerUpdatesImport, formatMoney, localDay, peopleErrorText, toCsv, userMessage,
  type GuardianImportPreview, type LearnerUpdatesImportResult, type OldBalanceCheck,
} from "@figbloom/shared";
import { PageHead } from "../../components/ConsoleShell";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { SelectField, TextField } from "../../components/ui/Field";
import { SectionError } from "../../components/ui/SectionError";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { readOldFile, type OldFile } from "../../lib/oldSystem/oldSystemFiles";
import {
  OLD_BALANCE_REASON, activityItems, balancesStep, guardiansCsv, guardiansStep, learnersStep, skippedLearners, stageSummaries, updateParts, updatesCsv, updatesStep,
  type OldFiles, type SchoolNow, type UpdateRow,
} from "../../lib/oldSystem/oldSystemPlan";
import { readTableFile, UnreadableFileError } from "../../lib/oldSystem/tableFiles";
import { refetch, useQuery } from "../../lib/queryCache";
import { useTenantSession } from "../../lib/sessionContext";
import { buildClassIndex } from "../../lib/studentImport";
import { canImport, errorsNote, noticeLines, planLines, readyLine } from "./GuardianImportView";
import {
  KIND_LABEL, balancesReady, canSaveUpdates, defaultTerm, fileLine, rowNotes, sourceOf, stageStopNames, stopLabel, stopWarnings, suggestedStop, termLabel,
  updateCountLines, updateNotices, updateProblems, updatesChecked, updatesReadyLine, updatesSavedLine, type CheckedPart,
} from "./OldSystemImportView";

const CHECKBOX_STYLE = { accentColor: "#17402A" };

function download(name: string, text: string): void {
  const blob = new Blob([text], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

interface ReadFile {
  name: string;
  file: OldFile | null;
  error: string | null;
}

/** A numbered part of the page. */
function Step({ n, title, status, children }: { n: number; title: string; status?: ReactNode; children: ReactNode }) {
  return (
    <section aria-label={title} className="grid gap-3 rounded-lg border border-line bg-white px-5 py-4">
      <header className="flex flex-wrap items-center gap-x-3 gap-y-1">
        <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-full bg-[#17402A] font-mono text-[11px] font-semibold text-white">{n}</span>
        <h2 className="text-[14px] font-semibold">{title}</h2>
        {status}
      </header>
      <div className="grid gap-3 text-[13px] leading-relaxed">{children}</div>
    </section>
  );
}

function Lines({ items, label }: { items: string[]; label?: string }) {
  if (items.length === 0) return null;
  return (
    <ul aria-label={label} className="list-disc pl-5 text-[12.5px] text-ink-muted">
      {items.map((l) => <li key={l}>{l}</li>)}
    </ul>
  );
}

function Problem({ text }: { text: string | null }) {
  return text ? <p role="alert" className="rounded-md bg-warn-bg px-3 py-2 text-[12.5px] text-warn-ink">{text}</p> : null;
}

/**
 * Import from the old system (admin/old-system-import, opened from People): the school chooses the files its old system exported, as they
 * are (the students-and-parents list, the detailed invoice ledger and the transport report: CSV, the HTML ".xls" or .xlsx), and the page
 * puts what they hold where it belongs in Figbloom, in four steps that each go through an import Figbloom already has: learners, then
 * parents and guardians, then bus, activities and other details, then the balances owed from before this term. Each step says what it
 * would do before anything is written, and each can be run again: what is already in is not added twice. docs/OLD-SYSTEM-IMPORT.md.
 */
export function OldSystemImport() {
  const toast = useToast();
  const navigate = useNavigate();
  const { tenant } = useTenantSession();
  const money = (cents: number) => formatMoney(cents, tenant.country);
  const today = localDay(new Date());

  const ctxKey = `${tenant.id}:old-system-import:context`;
  const ctxQ = useQuery(ctxKey, () => apiFetchOldImportContext(tenant.id), { staleTime: 0 });
  const ctx = ctxQ.data;
  const reload = () => refetch(ctxKey);

  // ---------------------------------------------------------------- the files
  const [read, setRead] = useState<ReadFile[]>([]);
  const [reading, setReading] = useState(false);

  async function onFiles(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const chosen = Array.from(input.files ?? []);
    input.value = "";
    if (chosen.length === 0) return;
    setReading(true);
    const out: ReadFile[] = [];
    for (const f of chosen) {
      try {
        const rows = await readTableFile(new Uint8Array(await f.arrayBuffer()));
        const file = readOldFile(rows);
        out.push(file
          ? { name: f.name, file, error: null }
          : { name: f.name, file: null, error: "This is not one of the old system's exports this page reads (students and parents, invoice ledger, transport report)." });
      } catch (err) {
        out.push({ name: f.name, file: null, error: err instanceof UnreadableFileError ? err.message : `This file could not be read: ${userMessage(err)}` });
      }
    }
    // A file of a kind already chosen takes its place; files that could not be read are shown once, then forgotten.
    setRead((prev) => {
      const kinds = new Set(out.flatMap((r) => (r.file ? [r.file.kind] : [])));
      return [...prev.filter((r) => r.file && !kinds.has(r.file.kind)), ...out];
    });
    setReading(false);
  }

  const files: OldFiles = useMemo(() => {
    const f: OldFiles = {};
    for (const r of read) {
      if (r.file?.kind === "students") f.students = r.file.students;
      if (r.file?.kind === "ledger") f.ledger = r.file.ledger;
      if (r.file?.kind === "transport") f.riders = r.file.riders;
    }
    return f;
  }, [read]);
  const hasFiles = read.some((r) => r.file);

  const school: SchoolNow | null = useMemo(() => (ctx
    ? {
        learners: ctx.learners.map((l) => ({ id: l.id, admissionNo: l.admissionNo, classId: null, religion: l.religion, dateOfBirth: l.dateOfBirth })),
        classIdByName: buildClassIndex(ctx.classes),
        activityNames: ctx.activityNames,
      }
    : null), [ctx]);
  const idByAdmission = useMemo(() => new Map((ctx?.learners ?? []).map((l) => [l.admissionNo.trim().toLowerCase(), l.id])), [ctx]);
  const bandsById = useMemo(() => new Map((ctx?.fareBands ?? []).map((b) => [b.id, b])), [ctx]);

  // ---------------------------------------------------------------- choices
  const [busy, setBusy] = useState<string | null>(null);
  const [keepMadeUp, setKeepMadeUp] = useState(false);
  const stages = useMemo(() => stageSummaries(files), [files]);
  const [stageChoice, setStageChoice] = useState<Map<string, string>>(new Map());
  useEffect(() => {
    if (!ctx) return;
    setStageChoice((prev) => {
      let changed = false;
      const next = new Map(prev);
      for (const s of stages) {
        if (next.has(s.key)) continue;
        const stop = suggestedStop(s, ctx.fareBands, ctx.stops);
        if (stop) {
          next.set(s.key, stop.stopId);
          changed = true;
        }
      }
      return changed ? next : prev;
    });
  }, [ctx, stages]);
  const items = useMemo(() => (school ? activityItems(files.ledger, school) : []), [files.ledger, school]);
  const matchedItems = items.filter((i) => i.activity !== null);
  const otherItems = items.filter((i) => i.activity === null);
  const [ticks, setTicks] = useState<Set<string> | null>(null);
  const ticked = useMemo(() => ticks ?? new Set(items.filter((i) => i.suggested).map((i) => i.item)), [ticks, items]);

  // ---------------------------------------------------------------- the four steps, worked out from the files and the school as it is now
  const learners = useMemo(() => (school ? learnersStep(files, school) : null), [files, school]);
  const guardians = useMemo(() => (school ? guardiansStep(files, school, { keepMadeUpEmails: keepMadeUp }) : null), [files, school, keepMadeUp]);
  const stageStops = useMemo(() => stageStopNames(stageChoice, ctx?.stops ?? []), [stageChoice, ctx]);
  const updates = useMemo(() => (school ? updatesStep(files, school, { stageStops, activityItems: ticked }) : null), [files, school, stageStops, ticked]);
  const balances = useMemo(() => (school ? balancesStep(files, school) : null), [files, school]);
  const gCsv = useMemo(() => (guardians ? guardiansCsv(guardians.rows) : ""), [guardians]);
  const skipped = skippedLearners(files);

  // ---------------------------------------------------------------- 1. learners
  const [learnerProblem, setLearnerProblem] = useState<string | null>(null);
  async function addLearners() {
    if (!learners || learners.toAdd.length === 0 || learners.problems.length > 0) return;
    setBusy("learners");
    setLearnerProblem(null);
    try {
      const out = await apiImportLearners(tenant.id, learners.toAdd);
      if (out.unplaced.length > 0) {
        const some = out.unplaced.slice(0, 3).map((u) => `${u.admissionNo} (${u.reason})`).join(", ");
        setLearnerProblem(`${out.created} added, but ${out.unplaced.length} could not be put in their class: ${some}${out.unplaced.length > 3 ? ", and more" : ""}. Put them in from People > Manage.`);
      }
      toast(`${out.created.toLocaleString()} learner${out.created === 1 ? "" : "s"} added.`);
      reload();
    } catch (err) {
      setLearnerProblem(err instanceof ImportRejectedError ? err.message : `Nothing was added: ${peopleErrorText(err)}`);
    } finally {
      setBusy(null);
    }
  }

  // ---------------------------------------------------------------- 2. guardians
  const [gPreview, setGPreview] = useState<{ csv: string; preview: GuardianImportPreview } | null>(null);
  const [gProblem, setGProblem] = useState<string | null>(null);
  const gFresh = gPreview !== null && gPreview.csv === gCsv;
  async function checkGuardians() {
    if (!guardians || guardians.rows.length === 0) return;
    setBusy("guardians");
    setGProblem(null);
    try {
      setGPreview({ csv: gCsv, preview: await apiPreviewGuardianImport(tenant.id, gCsv) });
    } catch (err) {
      setGPreview(null);
      setGProblem(peopleErrorText(err));
    } finally {
      setBusy(null);
    }
  }
  async function importGuardians() {
    if (!gPreview || !gFresh || !canImport(gPreview.preview)) return;
    setBusy("guardians");
    setGProblem(null);
    try {
      const r = await apiApplyGuardianImport(tenant.id, gPreview.preview.import_id);
      toast(`${r.guardians_created.toLocaleString()} guardian${r.guardians_created === 1 ? "" : "s"} added, ${r.links_created.toLocaleString()} link${r.links_created === 1 ? "" : "s"} made.`);
      setGPreview(null);
      reload();
    } catch (err) {
      setGProblem(`Import failed: ${peopleErrorText(err)}`);
    } finally {
      setBusy(null);
    }
  }

  // ---------------------------------------------------------------- 3. bus, activities and other details
  // The update file goes to the Update learners import (preview, then apply), cut into parts (1,000 rows, 500 changes each: updateParts).
  // A row the check finds a problem with stops the whole file, so the person may leave those learners out and save the rest.
  const [uLeftOut, setULeftOut] = useState<ReadonlySet<string>>(new Set());
  const uRows = useMemo(() => (updates ? updates.rows.filter((r) => !uLeftOut.has(r.admissionNo)) : []), [updates, uLeftOut]);
  const uCsv = useMemo(() => updatesCsv(uRows), [uRows]);
  const [uCheck, setUCheck] = useState<{ csv: string; parts: CheckedPart[] } | null>(null);
  const [uProblem, setUProblem] = useState<string | null>(null);
  const [uSaved, setUSaved] = useState<string | null>(null);
  const uFresh = uCheck !== null && uCheck.csv === uCsv;
  const uChecked = useMemo(() => (uCheck ? updatesChecked(uCheck.parts) : null), [uCheck]);
  const uProblems = useMemo(() => (uCheck ? updateProblems(uCheck.parts) : null), [uCheck]);
  const uNotices = useMemo(() => (uCheck ? updateNotices(uCheck.parts) : null), [uCheck]);
  async function checkUpdates(rows: readonly UpdateRow[] = uRows) {
    if (rows.length === 0) return;
    setBusy("updates");
    setUProblem(null);
    setUSaved(null);
    try {
      const parts: CheckedPart[] = [];
      for (const part of updateParts(rows)) parts.push({ rows: part, preview: await apiPreviewLearnerUpdatesImport(tenant.id, updatesCsv(part)) });
      setUCheck({ csv: updatesCsv(rows), parts });
    } catch (err) {
      setUCheck(null);
      setUProblem(peopleErrorText(err));
    } finally {
      setBusy(null);
    }
  }
  function leaveOutProblems() {
    if (!updates || !uProblems || uProblems.admissionNos.length === 0) return;
    const next = new Set(uLeftOut);
    for (const a of uProblems.admissionNos) next.add(a);
    setULeftOut(next);
    void checkUpdates(updates.rows.filter((r) => !next.has(r.admissionNo)));
  }
  async function saveUpdates() {
    if (!uCheck || !uFresh || !canSaveUpdates(uCheck.parts)) return;
    const todo = uCheck.parts.filter((p) => p.preview.summary.learners_changed > 0);
    const done: LearnerUpdatesImportResult[] = [];
    setBusy("updates");
    setUProblem(null);
    try {
      for (const p of todo) done.push(await apiApplyLearnerUpdatesImport(tenant.id, p.preview.import_id));
      const line = updatesSavedLine(done);
      toast(line);
      setUSaved(line);
    } catch (err) {
      setUProblem(done.length > 0
        ? `Part ${done.length + 1} of ${todo.length} was not saved: ${peopleErrorText(err)} The parts before it were saved (${updatesSavedLine(done)}). Check again to see what is left.`
        : `Nothing was saved: ${peopleErrorText(err)}`);
    } finally {
      setUCheck(null);
      setBusy(null);
      reload();
    }
  }

  // ---------------------------------------------------------------- 4. balances
  const terms = ctx?.terms ?? [];
  const [termId, setTermId] = useState("");
  const term = terms.find((t) => t.id === termId) ?? defaultTerm(terms, today);
  const [dueOn, setDueOn] = useState(today);
  const [bCheck, setBCheck] = useState<{ termId: string; check: OldBalanceCheck } | null>(null);
  const [bProblem, setBProblem] = useState<string | null>(null);
  const ready = useMemo(() => (balances && term && bCheck && bCheck.termId === term.id ? balancesReady(balances, bCheck.check, idByAdmission, term, today) : null), [balances, term, bCheck, idByAdmission, today]);
  async function checkBalances() {
    if (!term) return;
    setBusy("balances");
    setBProblem(null);
    try {
      setBCheck({ termId: term.id, check: await apiCheckOldBalances(tenant.id, term.id, OLD_BALANCE_REASON) });
    } catch (err) {
      setBCheck(null);
      setBProblem(userMessage(err));
    } finally {
      setBusy(null);
    }
  }
  async function bringInBalances() {
    if (!term || !ready || ready.send.length === 0) return;
    setBusy("balances");
    setBProblem(null);
    try {
      const r = await apiImportOldBalances(tenant.id, {
        termId: term.id, dueOn, reason: OLD_BALANCE_REASON, items: ready.send.map((i) => ({ admissionNo: i.admissionNo, cents: i.cents })),
      });
      toast(`${r.imported.toLocaleString()} balance${r.imported === 1 ? "" : "s"} brought in (${money(r.totalCents)}).`);
      if (r.skipped.length > 0) setBProblem(`Not charged: ${r.skipped.slice(0, 5).map((s) => `${s.admissionNo} (${s.reason})`).join(", ")}${r.skipped.length > 5 ? ", and more" : ""}.`);
      setBCheck({ termId: term.id, check: await apiCheckOldBalances(tenant.id, term.id, OLD_BALANCE_REASON) });
    } catch (err) {
      setBProblem(userMessage(err));
    } finally {
      setBusy(null);
    }
  }

  const disabled = busy !== null;
  const newOnes = learners?.toAdd.length ?? 0;

  return (
    <>
      <PageHead
        eyebrow="School · people"
        title="Import from the old system"
        blurb="Choose the files your old school system exported, as they are: the students and parents list, the detailed invoice ledger and the transport report. The page shows what each would add, step by step, before anything is saved."
        actions={<Button onClick={() => navigate("../admin/people")}>Back to People</Button>}
      />

      <div className="grid gap-5 px-7 py-6">
        {ctxQ.error && <SectionError boxed what="read the school's learners, classes, buses and activities" error={ctxQ.error} onRetry={ctxQ.retry} />}
        {!ctxQ.error && ctxQ.loading && <TableSkeleton rows={4} />}

        {ctx && school && (
          <>
            <section aria-label="Files" className="grid gap-3 rounded-lg border border-line bg-white px-5 py-4">
              <div className="flex flex-wrap items-center gap-3">
                <label className="text-small font-medium text-leaf">
                  <span className="hit inline-block cursor-pointer rounded-md border border-[#D3DAD5] bg-white px-3 py-1.5 hover:bg-page">
                    {reading ? "Reading…" : hasFiles ? "Choose more files" : "Choose files"}
                  </span>
                  <input type="file" multiple accept=".csv,.xls,.xlsx,text/csv" className="hidden" onChange={(e) => void onFiles(e)} aria-label="Files from the old system" disabled={reading} />
                </label>
                <span className="text-[12px] text-ink-muted">CSV, .xls or .xlsx. Choose all three at once, or one at a time. A file of a kind already chosen replaces it.</span>
              </div>
              {read.length > 0 && (
                <ul className="grid gap-2">
                  {read.map((r) => {
                    const notes = r.file ? rowNotes(r.file) : null;
                    return (
                      <li key={`${r.name}-${r.file?.kind ?? "x"}`} className="rounded-md border border-line-soft px-3 py-2">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="font-medium">{r.name}</span>
                          {r.file ? <Badge tone="ok">{KIND_LABEL[r.file.kind]}</Badge> : <Badge tone="warn">Not read</Badge>}
                          {r.file && <span className="text-[12.5px] text-ink-muted">{fileLine(r.file)}</span>}
                        </div>
                        {r.error && <p className="mt-1 text-[12.5px] text-warn-ink">{r.error}</p>}
                        {notes && notes.lines.length > 0 && (
                          <details className="mt-1 text-[12px] text-ink-muted">
                            <summary className="cursor-pointer">{(notes.lines.length + notes.more).toLocaleString()} note{notes.lines.length + notes.more === 1 ? "" : "s"} about its rows</summary>
                            <ul className="mt-1 grid gap-0.5">
                              {notes.lines.map((p) => <li key={`${p.line}-${p.message}`}><span className="font-mono text-ink-faint">L{p.line}</span> {p.message}</li>)}
                              {notes.more > 0 && <li>and {notes.more.toLocaleString()} more</li>}
                            </ul>
                          </details>
                        )}
                      </li>
                    );
                  })}
                </ul>
              )}
              {files.students && (skipped.left + skipped.alumni + skipped.other > 0) && (
                <p className="text-[12.5px] text-ink-muted">
                  Skipped: {[skipped.left && `${skipped.left.toLocaleString()} who left`, skipped.alumni && `${skipped.alumni.toLocaleString()} alumni`, skipped.other && `${skipped.other.toLocaleString()} with another status`].filter(Boolean).join(", ")}. Only current learners are brought in; the old system keeps the records of the others.
                </p>
              )}
            </section>

            {!hasFiles && <p className="text-[13px] text-ink-muted">Choose the files to see what they would add.</p>}

            {files.students && learners && (
              <Step n={1} title="Learners" status={newOnes === 0 && learners.problems.length === 0 ? <Badge tone="ok">All in</Badge> : undefined}>
                <p>
                  {learners.alreadyIn.toLocaleString()} current learner{learners.alreadyIn === 1 ? " is" : "s are"} already in the school
                  {newOnes > 0 ? `; ${newOnes.toLocaleString()} will be added with their name, gender, date of birth, day or boarder and class (${ctx.yearLabel ?? "this year"}).` : "."}
                </p>
                {newOnes > 0 && (
                  <p className="text-[12.5px] text-ink-muted">
                    Each is put in the class of the same name in {ctx.yearLabel ?? "this school year"}. If the old system has already moved its learners up
                    for next year, set next year up in Figbloom first and make it the current year, so no one is a year ahead.
                  </p>
                )}
                {learners.missingClasses.length > 0 && (
                  <p className="rounded-md bg-warn-bg px-3 py-2 text-[12.5px] text-warn-ink">
                    Add these classes for {ctx.yearLabel ?? "this year"} first (Classes), then come back: {learners.missingClasses.map((c) => `${c.name} (${c.learners})`).join(", ")}.
                  </p>
                )}
                {learners.problems.length > 0 && (
                  <details className="text-[12.5px]">
                    <summary className="cursor-pointer text-warn-ink">{learners.problems.length.toLocaleString()} learner{learners.problems.length === 1 ? " needs" : "s need"} fixing before any is added</summary>
                    <ul className="mt-1 grid gap-0.5 text-ink-muted">
                      {learners.problems.slice(0, 50).map((p) => <li key={p.line}><span className="font-mono text-ink-faint">L{p.line}</span> {p.message}</li>)}
                    </ul>
                  </details>
                )}
                <Problem text={learnerProblem} />
                {newOnes > 0 && (
                  <div>
                    <Button variant="accent" onClick={() => void addLearners()} disabled={disabled || learners.problems.length > 0}>
                      {busy === "learners" ? "Adding…" : `Add ${newOnes.toLocaleString()} learner${newOnes === 1 ? "" : "s"}`}
                    </Button>
                  </div>
                )}
              </Step>
            )}

            {files.students && guardians && (
              <Step n={2} title="Parents and guardians">
                <p>
                  {guardians.rows.length.toLocaleString()} guardian{guardians.rows.length === 1 ? "" : "s"} of learners in the school.
                  {guardians.waitingForLearners > 0 && ` ${guardians.waitingForLearners.toLocaleString()} more wait for their learners (step 1).`}
                  {" "}A parent of two children is added once and linked to both when the two rows share a phone or e-mail; a guardian already on file is linked, never changed.
                </p>
                <Lines label="About the guardians" items={[
                  ...(guardians.madeUpEmailsLeftOut > 0 ? [`${guardians.madeUpEmailsLeftOut.toLocaleString()} e-mail address${guardians.madeUpEmailsLeftOut === 1 ? " was" : "es were"} made up by the old system (a name, a dash and a number, e.g. name-203@...) and ${guardians.madeUpEmailsLeftOut === 1 ? "is" : "are"} left out: such an address reaches nobody in the family, or a stranger.`] : []),
                  ...(guardians.madeUpEmailsKept > 0 ? [`${guardians.madeUpEmailsKept.toLocaleString()} made-up e-mail address${guardians.madeUpEmailsKept === 1 ? " is" : "es are"} kept, as you asked. Do not send invitations to them.`] : []),
                  ...(guardians.badEmailsLeftOut > 0 ? [`${guardians.badEmailsLeftOut.toLocaleString()} e-mail address${guardians.badEmailsLeftOut === 1 ? " is" : "es are"} not valid and left out.`] : []),
                  ...(guardians.badPhonesLeftOut > 0 ? [`${guardians.badPhonesLeftOut.toLocaleString()} phone number${guardians.badPhonesLeftOut === 1 ? " is" : "s are"} not valid and left out.`] : []),
                  ...(guardians.relationsAsGuardian > 0 ? [`${guardians.relationsAsGuardian.toLocaleString()} have no relation, or one other than mother or father, and are added as "guardian".`] : []),
                  ...(guardians.placeholderNames.length > 0 ? [`${guardians.placeholderNames.length.toLocaleString()} name${guardians.placeholderNames.length === 1 ? " looks" : "s look"} like the old system's stand-in for an unknown parent; they are added as written, fix them later: ${guardians.placeholderNames.slice(0, 8).join(", ")}${guardians.placeholderNames.length > 8 ? ", …" : ""}.`] : []),
                  ...(guardians.noContactRepeats.length > 0 ? [`${guardians.noContactRepeats.length.toLocaleString()} guardian${guardians.noContactRepeats.length === 1 ? " has" : "s have"} no phone or e-mail and more than one child, so each child gets their own copy: ${guardians.noContactRepeats.map((r) => `${r.name} (${r.learners})`).join(", ")}.`] : []),
                ]} />
                <label className="flex items-center gap-2 text-[12.5px]">
                  <input type="checkbox" checked={keepMadeUp} onChange={(e) => setKeepMadeUp(e.target.checked)} style={CHECKBOX_STYLE} disabled={disabled} />
                  Keep the made-up e-mail addresses anyway
                </label>
                {gFresh && gPreview && (
                  <div className="grid gap-2 rounded-md bg-sunken px-3 py-2">
                    <p className="text-[12.5px] font-medium" role="status">{readyLine(gPreview.preview)}</p>
                    {gPreview.preview.error_count === 0 && <Lines items={planLines(gPreview.preview)} />}
                    {gPreview.preview.error_count === 0 && <Lines items={noticeLines(gPreview.preview)} />}
                    {gPreview.preview.errors.length > 0 && (
                      <ul className="grid gap-0.5 text-[12px] text-warn-ink" aria-label="Problems the check found">
                        {gPreview.preview.errors.map((e) => <li key={`${e.line}-${e.message}`}>{sourceOf(e.line, guardians.rows)}: {e.message}</li>)}
                      </ul>
                    )}
                    {errorsNote(gPreview.preview) && <p className="text-[12px] text-ink-muted">{errorsNote(gPreview.preview)}</p>}
                  </div>
                )}
                <Problem text={gProblem} />
                {guardians.rows.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => void checkGuardians()} disabled={disabled}>{busy === "guardians" && !gFresh ? "Checking…" : gFresh ? "Check again" : "Check the guardians"}</Button>
                    <Button variant="accent" onClick={() => void importGuardians()} disabled={disabled || !gFresh || !gPreview || !canImport(gPreview.preview)}>
                      {busy === "guardians" && gFresh ? "Importing…" : "Import guardians"}
                    </Button>
                    <Button onClick={() => download("guardians-from-old-system.csv", gCsv)}>Download the guardian file</Button>
                  </div>
                )}
              </Step>
            )}

            {(files.riders || files.ledger || files.students) && updates && (
              <Step
                n={3}
                title="Bus, activities and other details"
                status={uFresh && uChecked && uChecked.errors === 0 && uChecked.counts.learners_changed === 0 ? <Badge tone="ok">All in</Badge> : undefined}
              >
                {stages.length > 0 && (
                  <div className="grid gap-2">
                    <p>
                      The old system gives each rider a stage (a list of areas) and one way or both ways. Choose the stop each stage&apos;s riders
                      use in Figbloom; its fare band prices them. A stage whose areas match a fare band with only one stop is chosen for you.
                    </p>
                    {!ctx.readable.transport && <p className="text-[12.5px] text-warn-ink">You may not read the school&apos;s bus routes (Transport area), so riders cannot be placed.</p>}
                    {ctx.readable.transport && ctx.stops.length === 0 && <p className="text-[12.5px] text-warn-ink">The school has no bus stops yet. Add the routes and their stops in Fleet, then come back.</p>}
                    <div className="overflow-x-auto rounded-lg border border-line">
                      <table className="w-full min-w-[720px] border-collapse text-left text-[12.5px]">
                        <thead>
                          <tr className="border-b border-line bg-sunken text-[11.5px] font-semibold text-ink-muted">
                            <th scope="col" className="px-3 py-2">Stage in the old system</th>
                            <th scope="col" className="px-3 py-2 text-right">Riders</th>
                            <th scope="col" className="px-3 py-2">Old price</th>
                            <th scope="col" className="px-3 py-2">Figbloom stop</th>
                          </tr>
                        </thead>
                        <tbody>
                          {stages.map((s) => {
                            const stopId = stageChoice.get(s.key) ?? "";
                            const stop = ctx.stops.find((x) => x.stopId === stopId);
                            const warnings = stop ? stopWarnings(s, stop, bandsById, term?.id ?? null, money, ctx.readable.fareBands) : [];
                            return (
                              <tr key={s.key} className="border-b border-line-soft align-top last:border-0">
                                <td className="max-w-[320px] px-3 py-2">{s.stage}</td>
                                <td className="px-3 py-2 text-right font-mono">{s.riders}<div className="text-[11px] text-ink-faint">{s.twoWay} both · {s.oneWay} one</div></td>
                                <td className="px-3 py-2 text-[12px]">
                                  {s.oldPriceCents.two_way != null && <div>Both ways {money(s.oldPriceCents.two_way)}</div>}
                                  {s.oldPriceCents.one_way != null && <div>One way {money(s.oldPriceCents.one_way)}</div>}
                                </td>
                                <td className="min-w-[260px] px-3 py-2">
                                  <select
                                    aria-label={`Stop for ${s.stage}`}
                                    className="w-full rounded-md border border-[#D3DAD5] bg-white px-2 py-1.5 text-[12.5px]"
                                    value={stopId}
                                    disabled={disabled}
                                    onChange={(e) => setStageChoice((prev) => new Map(prev).set(s.key, e.target.value))}
                                  >
                                    <option value="">Not on a bus yet</option>
                                    {ctx.stops.map((x) => <option key={x.stopId} value={x.stopId}>{stopLabel(x, bandsById)}</option>)}
                                  </select>
                                  {warnings.map((w) => <p key={w} className="mt-1 text-[11.5px] text-warn-ink">{w}</p>)}
                                </td>
                              </tr>
                            );
                          })}
                        </tbody>
                      </table>
                    </div>
                  </div>
                )}

                {items.length > 0 && (
                  <div className="grid gap-1.5">
                    <p>
                      Ledger items that name one of the school&apos;s activities: tick the ones that are activities, and their learners become members. An item
                      most learners are billed (a class-level fee) is not ticked for you.
                    </p>
                    {!ctx.readable.activities && <p className="text-[12.5px] text-warn-ink">You may not read the school&apos;s activities (Activities area), so no activity can be matched.</p>}
                    {matchedItems.length === 0 && ctx.readable.activities && (
                      <p className="text-[12.5px] text-ink-muted">No ledger item has the name of one of the school&apos;s activities.</p>
                    )}
                    {matchedItems.length > 0 && (
                      <ul className="grid gap-1 sm:grid-cols-2">
                        {matchedItems.map((i) => (
                          <li key={i.item} className="flex items-center gap-2 text-[12.5px]">
                            <input
                              type="checkbox"
                              checked={ticked.has(i.item)}
                              disabled={disabled}
                              style={CHECKBOX_STYLE}
                              aria-label={`${i.item} is an activity`}
                              onChange={(e) => {
                                const next = new Set(ticked);
                                if (e.target.checked) next.add(i.item);
                                else next.delete(i.item);
                                setTicks(next);
                              }}
                            />
                            <span>{i.item}</span>
                            <span className="text-[11.5px] text-ink-faint">{i.learners.toLocaleString()} learner{i.learners === 1 ? "" : "s"}</span>
                          </li>
                        ))}
                      </ul>
                    )}
                    {otherItems.length > 0 && (
                      <details className="text-[12px] text-ink-muted">
                        <summary className="cursor-pointer">
                          {otherItems.length.toLocaleString()} other ledger item{otherItems.length === 1 ? " is" : "s are"} left out: no activity of that name (fees, books, uniform)
                        </summary>
                        <p className="mt-1">To bring one in as an activity, add an activity with exactly that name under Activities, then choose the files again.</p>
                        <p className="mt-1">{otherItems.map((i) => `${i.item} (${i.learners.toLocaleString()})`).join(", ")}</p>
                      </details>
                    )}
                  </div>
                )}

                <Lines label="What this step would do" items={[
                  ...(updates.ridersPlaced > 0 ? [`${updates.ridersPlaced.toLocaleString()} rider${updates.ridersPlaced === 1 ? "" : "s"} put on their stop, one way or both ways.`] : []),
                  ...(updates.ridersUnmatched > 0 ? [`${updates.ridersUnmatched.toLocaleString()} rider${updates.ridersUnmatched === 1 ? "'s stage has" : "s' stages have"} no stop chosen and stay off the bus.`] : []),
                  ...(updates.activitiesAdded > 0 ? [`${updates.activitiesAdded.toLocaleString()} activity membership${updates.activitiesAdded === 1 ? "" : "s"} added (none is taken away).`] : []),
                  ...(updates.religionsFilled > 0 ? [`Religion filled in for ${updates.religionsFilled.toLocaleString()} learner${updates.religionsFilled === 1 ? "" : "s"} who have none.`] : []),
                  ...(updates.datesOfBirthFilled > 0 ? [`Date of birth filled in for ${updates.datesOfBirthFilled.toLocaleString()} learner${updates.datesOfBirthFilled === 1 ? "" : "s"} who have none.`] : []),
                  ...(updates.waitingForLearners > 0 ? [`${updates.waitingForLearners.toLocaleString()} learner${updates.waitingForLearners === 1 ? " waits" : "s wait"} for step 1.`] : []),
                ]} />
                {updates.rows.length === 0 && <p className="text-[12.5px] text-ink-muted">Nothing to bring in here yet.</p>}
                {uLeftOut.size > 0 && (
                  <p className="text-[12.5px] text-ink-muted">
                    Left out because the check found a problem: {[...uLeftOut].slice(0, 10).join(", ")}{uLeftOut.size > 10 ? `, and ${(uLeftOut.size - 10).toLocaleString()} more` : ""}.{" "}
                    <button type="button" className="font-medium text-leaf underline" onClick={() => { setULeftOut(new Set()); setUCheck(null); }} disabled={disabled}>Put them back</button>
                  </p>
                )}
                {uSaved && !uCheck && <p className="text-[12.5px] font-medium text-ok-ink" role="status">{uSaved} Check again to see that nothing is left.</p>}
                {uFresh && uCheck && uChecked && (
                  <div className="grid gap-2 rounded-md bg-sunken px-3 py-2">
                    <p className="text-[12.5px] font-medium" role="status">{updatesReadyLine(uChecked)}</p>
                    {uCheck.parts.length > 1 && <p className="text-[12px] text-ink-muted">Checked in {uCheck.parts.length.toLocaleString()} parts, and saved part by part, so each save fits in the time one request may take.</p>}
                    {uChecked.errors === 0 && <Lines items={updateCountLines(uChecked.counts)} />}
                    {uProblems && uProblems.lines.length > 0 && (
                      <ul className="grid gap-0.5 text-[12px] text-warn-ink" aria-label="Problems the check found">
                        {uProblems.lines.map((l) => <li key={l}>{l}</li>)}
                        {uProblems.more > 0 && <li>and {uProblems.more.toLocaleString()} more row{uProblems.more === 1 ? "" : "s"}</li>}
                      </ul>
                    )}
                    {uNotices && uNotices.lines.length > 0 && (
                      <details className="text-[12px] text-ink-muted">
                        <summary className="cursor-pointer">{(uNotices.lines.length + uNotices.more).toLocaleString()}{uNotices.truncated ? "+" : ""} note{uNotices.lines.length + uNotices.more === 1 && !uNotices.truncated ? "" : "s"} (nothing is stopped by these)</summary>
                        <ul className="mt-1 grid gap-0.5">
                          {uNotices.lines.map((l) => <li key={l}>{l}</li>)}
                          {(uNotices.more > 0 || uNotices.truncated) && <li>and more</li>}
                        </ul>
                      </details>
                    )}
                  </div>
                )}
                <Problem text={uProblem} />
                {uRows.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => void checkUpdates()} disabled={disabled}>{busy === "updates" && !uFresh ? "Checking…" : uFresh ? "Check again" : "Check"}</Button>
                    {uFresh && uProblems && uProblems.admissionNos.length > 0 && (
                      <Button onClick={leaveOutProblems} disabled={disabled}>
                        Leave out {uProblems.admissionNos.length.toLocaleString()} learner{uProblems.admissionNos.length === 1 ? "" : "s"} with a problem
                      </Button>
                    )}
                    <Button variant="accent" onClick={() => void saveUpdates()} disabled={disabled || !uFresh || !uCheck || !canSaveUpdates(uCheck.parts)}>
                      {busy === "updates" && uFresh ? "Saving…" : "Save"}
                    </Button>
                    <Button onClick={() => download("learner-updates-from-old-system.csv", uCsv)}>Download the update file</Button>
                  </div>
                )}
              </Step>
            )}

            {files.students && balances && (
              <Step n={4} title="Balances from before this term">
                {!balances.available ? (
                  <p className="text-[12.5px] text-ink-muted">Choose the invoice ledger too: a learner&apos;s balance in the old system includes this term&apos;s invoice, and only the ledger says how much of it that is.</p>
                ) : (
                  <>
                    <p>
                      A learner&apos;s older balance is their balance in the old system less what this term&apos;s ledger invoice still owes. Figbloom bills this term
                      itself, so only the older part comes in: {balances.items.length.toLocaleString()} learner{balances.items.length === 1 ? "" : "s"}, {money(balances.totalCents)} in all,
                      as a charge on their invoice for the term you choose, &ldquo;{OLD_BALANCE_REASON}&rdquo;.
                    </p>
                    <Lines label="About the balances" items={[
                      ...(balances.credits.length > 0 ? [`In credit, not brought in (Figbloom holds no credit; settle it by hand): ${balances.credits.map((c) => `${c.name} ${c.admissionNo} ${money(c.cents)}`).join(", ")}.`] : []),
                      ...(balances.notInLedger.length > 0 ? [`Not in the ledger, so their older balance is not known (not brought in): ${balances.notInLedger.slice(0, 10).map((c) => `${c.admissionNo} ${money(c.cents)}`).join(", ")}${balances.notInLedger.length > 10 ? ", …" : ""}.`] : []),
                      ...(balances.waitingForLearners > 0 ? [`${balances.waitingForLearners.toLocaleString()} learner${balances.waitingForLearners === 1 ? " waits" : "s wait"} for step 1.`] : []),
                    ]} />
                    {!ctx.readable.terms ? (
                      <p className="text-[12.5px] text-warn-ink">You may not read the school&apos;s terms, so balances cannot be brought in.</p>
                    ) : (
                      <div className="grid max-w-[560px] gap-3 sm:grid-cols-2">
                        <SelectField
                          id="old-balance-term"
                          label="Term"
                          value={term?.id ?? ""}
                          onChange={(e) => { setTermId(e.target.value); setBCheck(null); }}
                          options={terms.map((t) => ({ value: t.id, label: termLabel(t) }))}
                          disabled={disabled}
                        />
                        <TextField id="old-balance-due" label="Due date (for an invoice the charge makes)" type="date" value={dueOn} onChange={(e) => setDueOn(e.target.value)} disabled={disabled} />
                      </div>
                    )}
                    {ready && term && (
                      <div className="grid gap-1 rounded-md bg-sunken px-3 py-2 text-[12.5px]" role="status">
                        <p className="font-medium">{ready.send.length.toLocaleString()} to bring in now, {money(ready.totalCents)}.</p>
                        {ready.already.length > 0 && <p>{ready.already.length.toLocaleString()} already brought in before: not charged again.</p>}
                        {ready.waitForBill.length > 0 && (
                          <p className="text-warn-ink">
                            {ready.waitForBill.length.toLocaleString()} have no invoice for {term.label} yet. Bill {term.label} first (Fees), then check again: a balance brought in
                            before the bill would make the billing run skip them, and their term&apos;s fees would never be billed.
                          </p>
                        )}
                      </div>
                    )}
                    <Problem text={bProblem} />
                    {balances.items.length > 0 && ctx.readable.terms && (
                      <div className="flex flex-wrap gap-2">
                        <Button onClick={() => void checkBalances()} disabled={disabled || !term}>{busy === "balances" && !ready ? "Checking…" : ready ? "Check again" : "Check the balances"}</Button>
                        <Button variant="accent" onClick={() => void bringInBalances()} disabled={disabled || !ready || ready.send.length === 0 || !dueOn}>
                          {busy === "balances" && ready ? "Bringing in…" : ready ? `Bring in ${ready.send.length.toLocaleString()} balance${ready.send.length === 1 ? "" : "s"}` : "Bring in balances"}
                        </Button>
                        <Button onClick={() => download("older-balances-from-old-system.csv", toCsv(["admission_no", "name", "amount_kes"], balances.items.map((i) => [i.admissionNo, i.name, (i.cents / 100).toFixed(2)])))}>
                          Download the balances
                        </Button>
                      </div>
                    )}
                  </>
                )}
              </Step>
            )}
          </>
        )}
      </div>
    </>
  );
}
