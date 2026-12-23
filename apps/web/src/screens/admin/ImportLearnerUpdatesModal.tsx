import { useRef, useState, type ChangeEvent } from "react";
import {
  apiApplyLearnerUpdatesImport, apiPreviewLearnerUpdatesImport, isApiError, learnerUpdatesImportTemplate, peopleErrorText,
  type LearnerUpdatesImportPreview, type LearnerUpdatesImportResult,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { recogniseOldFile, type OldFileKind } from "../../lib/oldSystem/oldSystemFiles";
import { parseCsvText } from "../../lib/oldSystem/tableFiles";
import {
  APPLYING_NOTE, applyFailureText, applyLabel, canImport, changesLine, errorLines, errorsNote, groupsLine, modeText, noticeLines, noticesNote, nothingToChange,
  oldSystemFileText, otherGroupsNote, readyLine, sampleNote, summaryLines, unknownColumnsText, type LearnerUpdatesMode,
} from "./LearnerUpdatesImportView";

function downloadTemplate(mode: LearnerUpdatesMode): void {
  const blob = new Blob([learnerUpdatesImportTemplate(mode === "bus" ? ["bus"] : undefined)], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = modeText(mode).templateFile;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Change what the school knows about learners who are already on the roster, from a spreadsheet: details, class, bus route and stop,
 * activities and boarding house ("all", on the People page), or only the bus ("bus", on the Fleet page). One row is one learner, found by
 * admission number. The API checks the whole file when it is chosen (nothing is changed by that) and refuses to import a file with any
 * problem, so there is never a half-finished import to clean up. What the API checks and decides is in
 * apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md; this dialog only shows it. One of the old system's own exports (its transport report, say,
 * saved as CSV) is not sent to the check: the dialog says what it is and offers Import from the old system, which reads it as it is.
 * `onOpenOldSystemImport` is given only to someone who may open that page.
 */
export function ImportLearnerUpdatesModal({ tenantId, mode, onClose, onImported, onOpenOldSystemImport }: {
  tenantId: string;
  mode: LearnerUpdatesMode;
  onClose: () => void;
  onImported: (result: LearnerUpdatesImportResult) => void;
  onOpenOldSystemImport?: () => void;
}) {
  const text = modeText(mode);
  const [fileName, setFileName] = useState("");
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<LearnerUpdatesImportPreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [oldFile, setOldFile] = useState<OldFileKind | null>(null);
  const [importing, setImporting] = useState(false);
  // Open until a file is chosen, then folded so the check's result shows without scrolling (on a phone the rules fill the screen).
  const [helpOpen, setHelpOpen] = useState(true);
  // Choosing a second file while the first is still being checked: only the last choice may fill the dialog.
  const choice = useRef(0);

  function onFile(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    const mine = ++choice.current;
    setFileName(file.name);
    setHelpOpen(false);
    setPreview(null);
    setProblem(null);
    setOldFile(null);
    setChecking(true);
    const reader = new FileReader();
    reader.onerror = () => { if (choice.current === mine) { setChecking(false); setProblem("That file could not be read."); } };
    reader.onload = () => {
      if (choice.current !== mine) return;
      const csv = String(reader.result ?? "");
      const header = parseCsvText(csv)[0] ?? [];
      const old = recogniseOldFile([header]);
      if (old) {
        setOldFile(old);
        setChecking(false);
        return;
      }
      apiPreviewLearnerUpdatesImport(tenantId, csv)
        .then((p) => { if (choice.current === mine) setPreview(p); })
        .catch((err: unknown) => { if (choice.current === mine) setProblem(unknownColumnsText(mode, header, peopleErrorText(err))); })
        .finally(() => { if (choice.current === mine) setChecking(false); });
    };
    reader.readAsText(file);
    // So that choosing the same file again, once its problems are fixed, still counts as a choice.
    input.value = "";
  }

  async function handleImport() {
    if (!preview || !canImport(preview) || importing) return;
    setImporting(true);
    setProblem(null);
    try {
      onImported(await apiApplyLearnerUpdatesImport(tenantId, preview.import_id));
    } catch (err) {
      const changed = isApiError(err) && err.status === 409;
      setProblem(applyFailureText(mode, changed ? 409 : null, peopleErrorText(err)));
      // A school that moved on since the check makes the check useless; any other failure (a slow answer, say) can be tried again, and
      // applying the same checked file twice only ever replays the first result.
      if (changed) setPreview(null);
    } finally {
      setImporting(false);
    }
  }

  const ok = canImport(preview);
  const clean = !!preview && preview.error_count === 0;
  const idle = preview ? nothingToChange(preview) : null;
  const errors = preview ? errorLines(preview) : [];
  const notices = preview ? noticeLines(preview) : [];
  const headline = preview ? changesLine(preview) : null;
  const changes = preview ? summaryLines(preview.summary) : [];
  const otherGroups = preview ? otherGroupsNote(mode, preview) : null;

  return (
    <Modal
      open
      onClose={() => { if (!importing) onClose(); }}
      eyebrow={text.eyebrow}
      title={text.title}
      blurb={text.blurb}
      width={680}
      actions={
        <>
          <Button onClick={onClose} disabled={importing}>Cancel</Button>
          <Button variant="accent" onClick={() => void handleImport()} disabled={!ok || importing || checking}>
            {applyLabel(mode, preview, importing)}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <details
          className="rounded-md bg-sunken px-3 py-2 text-[12px] text-ink-muted"
          open={helpOpen}
          onToggle={(e) => setHelpOpen(e.currentTarget.open)}
        >
          <summary className="cursor-pointer text-[12.5px] font-medium text-ink">How it works</summary>
          <ul className="mt-1.5 list-disc pl-5">
            {text.rules.map((r) => <li key={r} className="py-0.5">{r}</li>)}
          </ul>
        </details>

        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={() => downloadTemplate(mode)}>Download template</Button>
          <label className="text-small font-medium text-leaf">
            <span className="hit inline-block cursor-pointer rounded-md border border-[#D3DAD5] bg-white px-3 py-1.5 hover:bg-page">
              {fileName || "Choose CSV file"}
            </span>
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} aria-label="CSV file" disabled={importing} />
          </label>
        </div>

        {checking && <p className="text-[12.5px] text-ink-muted" role="status">Checking the file…</p>}
        {importing && <p className="text-[12.5px] text-ink-muted" role="status">{APPLYING_NOTE}</p>}
        {problem && <p role="alert" className="rounded-md bg-warn-bg px-3 py-2 text-[12.5px] text-warn-ink">{problem}</p>}

        {oldFile && (
          <div role="alert" aria-label="A file from the old system" className="grid justify-items-start gap-2.5 rounded-md bg-warn-bg px-3 py-2.5">
            <p className="text-[12.5px] text-warn-ink">{oldSystemFileText(oldFile, !!onOpenOldSystemImport)}</p>
            {onOpenOldSystemImport && <Button onClick={onOpenOldSystemImport}>Open Import from the old system</Button>}
          </div>
        )}

        {preview && (
          <>
            <p className="text-[12.5px] font-medium text-ink" role="status">{readyLine(preview)}</p>
            <p className="text-[12px] text-ink-muted">{groupsLine(preview)}</p>
            {otherGroups && <p className="rounded-md bg-sunken px-3 py-2 text-[12px] text-ink-muted">{otherGroups}</p>}

            {errors.length > 0 && (
              <div className="max-h-[260px] overflow-y-auto rounded-lg border border-line" aria-label="Problems in the file">
                {errors.map((line, i) => (
                  <div key={`${i}-${line}`} className="border-b border-line-soft px-3 py-2 text-[12px] leading-relaxed text-warn-ink last:border-0">{line}</div>
                ))}
              </div>
            )}
            {errorsNote(preview) && <p className="text-[12px] text-ink-muted">{errorsNote(preview)}</p>}

            {/* What the import would do is said only for a file that can be imported: with a problem in it, nothing is done. */}
            {clean && headline && (
              <>
                <p className="text-[12.5px] text-ink">{headline}</p>
                <ul className="list-disc pl-5 text-[12.5px] text-ink-muted">
                  {changes.map((l) => <li key={l}>{l}</li>)}
                </ul>
              </>
            )}
            {clean && idle && <p className="text-[12.5px] text-ink-muted">{idle}</p>}

            {notices.length > 0 && (
              <div role="note" aria-label="Notices about the file" className="max-h-[200px] overflow-y-auto rounded-md bg-sunken px-3 py-2">
                <p className="mb-1 text-[11.5px] font-medium text-ink-muted">Good to know (these do not stop the import)</p>
                <ul className="list-disc pl-4 text-[11.5px] leading-relaxed text-ink-faint">
                  {notices.map((l, i) => <li key={`${i}-${l}`}>{l}</li>)}
                </ul>
                {noticesNote(preview) && <p className="mt-1 text-[11.5px] text-ink-faint">{noticesNote(preview)}</p>}
              </div>
            )}

            {clean && preview.sample.length > 0 && (
              <div className="max-h-[260px] overflow-y-auto rounded-lg border border-line" aria-label="The first rows of the file">
                {preview.sample.map((r) => (
                  <div key={r.line} className="flex items-start gap-3 border-b border-line-soft px-3 py-2 last:border-0">
                    <span className="w-10 shrink-0 font-mono text-[11px] text-ink-faint">L{r.line}</span>
                    <div className="min-w-0 flex-1">
                      <div className="text-[12.5px] font-medium">
                        {r.full_name} <span className="text-ink-faint">(ADM {r.admission_no})</span>
                      </div>
                      <ul className="text-[11.5px] text-ink-muted">
                        {r.changes.map((c) => <li key={c}>{c}</li>)}
                      </ul>
                    </div>
                  </div>
                ))}
                {sampleNote(preview) && <p className="px-3 py-2 text-[11.5px] text-ink-faint">{sampleNote(preview)}</p>}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
