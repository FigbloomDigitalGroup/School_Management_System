import { useState, type ChangeEvent } from "react";
import { apiApplyGuardianImport, apiPreviewGuardianImport, guardianImportTemplate, peopleErrorText, type GuardianImportPreview, type GuardianImportResult } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { canImport, errorsNote, noticeLines, nothingToAdd, outcomeBadge, planLines, readyLine } from "./GuardianImportView";

function downloadTemplate(): void {
  const blob = new Blob([guardianImportTemplate()], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = "guardian-import-template.csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
}

/**
 * Add guardians from a spreadsheet. One row is one guardian for one learner (found by admission number), so a parent with two
 * children is on two rows and becomes one guardian linked to both. The API checks the whole file when it is chosen (nothing is
 * made by that) and refuses to import a file with any problem, so there is never a half-finished import to clean up.
 */
export function ImportGuardiansModal({ tenantId, onClose, onImported }: {
  tenantId: string;
  onClose: () => void;
  onImported: (result: GuardianImportResult) => void;
}) {
  const [fileName, setFileName] = useState("");
  const [checking, setChecking] = useState(false);
  const [preview, setPreview] = useState<GuardianImportPreview | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [importing, setImporting] = useState(false);

  function onFile(e: ChangeEvent<HTMLInputElement>) {
    const input = e.target;
    const file = input.files?.[0];
    if (!file) return;
    setFileName(file.name);
    setPreview(null);
    setProblem(null);
    setChecking(true);
    const reader = new FileReader();
    reader.onerror = () => { setChecking(false); setProblem("That file could not be read."); };
    reader.onload = () => {
      apiPreviewGuardianImport(tenantId, String(reader.result ?? ""))
        .then(setPreview)
        .catch((err: unknown) => setProblem(peopleErrorText(err)))
        .finally(() => setChecking(false));
    };
    reader.readAsText(file);
    // So that choosing the same file again, once its problems are fixed, still counts as a choice.
    input.value = "";
  }

  async function handleImport() {
    if (!preview || !canImport(preview)) return;
    setImporting(true);
    setProblem(null);
    try {
      onImported(await apiApplyGuardianImport(tenantId, preview.import_id));
    } catch (err) {
      setProblem(`Import failed: ${peopleErrorText(err)}`);
    } finally {
      setImporting(false);
    }
  }

  const ok = canImport(preview);
  const note = preview ? errorsNote(preview) : null;
  const idle = preview ? nothingToAdd(preview) : null;

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow="Students"
      title="Import guardians from CSV"
      blurb="One row for each guardian of each learner. Columns: admission_no, guardian_name and relationship (mother, father or guardian) are required; phone, alt_phone, email and pays_fees (yes or no) are optional. The learners must already be on the roster. A parent with two children goes on two rows and is added once. A guardian already on file (same name and the same e-mail or phone) is linked, not added again, and is never changed. Nothing is imported until every row is right."
      actions={
        <>
          <Button onClick={onClose}>Cancel</Button>
          <Button variant="accent" onClick={() => void handleImport()} disabled={!ok || importing || checking}>
            {importing ? "Importing…" : "Import guardians"}
          </Button>
        </>
      }
    >
      <div className="grid gap-3.5">
        <div className="flex flex-wrap items-center gap-3">
          <Button onClick={downloadTemplate}>Download template</Button>
          <label className="text-small font-medium text-leaf">
            <span className="hit inline-block cursor-pointer rounded-md border border-[#D3DAD5] bg-white px-3 py-1.5 hover:bg-page">
              {fileName || "Choose CSV file"}
            </span>
            <input type="file" accept=".csv,text/csv" className="hidden" onChange={onFile} aria-label="CSV file" />
          </label>
        </div>

        {checking && <p className="text-[12.5px] text-ink-muted" role="status">Checking the file…</p>}
        {problem && <p role="alert" className="rounded-md bg-warn-bg px-3 py-2 text-[12.5px] text-warn-ink">{problem}</p>}

        {preview && (
          <>
            <p className="text-[12.5px] font-medium text-ink" role="status">{readyLine(preview)}</p>
            {/* What the import would do is said only for a file that can be imported: with a problem in it, nothing is. */}
            {preview.error_count === 0 && (
              <ul className="list-disc pl-5 text-[12.5px] text-ink-muted">
                {planLines(preview).map((l) => <li key={l}>{l}</li>)}
              </ul>
            )}
            {idle && <p className="text-[12.5px] text-ink-muted">{idle}</p>}
            {preview.error_count === 0 && noticeLines(preview).length > 0 && (
              <ul role="note" className="list-disc rounded-md bg-sunken py-2 pl-7 pr-3 text-[12px] text-ink-muted">
                {noticeLines(preview).map((l) => <li key={l}>{l}</li>)}
              </ul>
            )}

            {preview.errors.length > 0 && (
              <div className="max-h-[260px] overflow-y-auto rounded-lg border border-line" aria-label="Problems in the file">
                {preview.errors.map((e) => (
                  <div key={`${e.line}-${e.message}`} className="flex items-start gap-3 border-b border-line-soft px-3 py-2 last:border-0">
                    <span className="w-10 shrink-0 font-mono text-[11px] text-ink-faint">L{e.line}</span>
                    <span className="min-w-0 flex-1 text-[12px] leading-relaxed text-warn-ink">{e.message}</span>
                    <Badge tone="warn">Fix</Badge>
                  </div>
                ))}
              </div>
            )}
            {note && <p className="text-[12px] text-ink-muted">{note}</p>}

            {preview.error_count === 0 && preview.sample_valid.length > 0 && (
              <div className="max-h-[260px] overflow-y-auto rounded-lg border border-line" aria-label="The first rows of the file">
                {preview.sample_valid.map((r) => {
                  const badge = outcomeBadge(r.outcome);
                  return (
                    <div key={r.line} className="flex items-start gap-3 border-b border-line-soft px-3 py-2 last:border-0">
                      <span className="w-10 shrink-0 font-mono text-[11px] text-ink-faint">L{r.line}</span>
                      <div className="min-w-0 flex-1">
                        <div className="text-[12.5px] font-medium">
                          {r.guardian_name} <span className="text-ink-faint">· {r.relationship}{r.is_primary_payer ? " · pays the fees" : ""}</span>
                        </div>
                        <div className="text-[11.5px] text-ink-muted">
                          for {r.learner_name} <span className="text-ink-faint">(ADM {r.admission_no})</span>
                          {[r.phone, r.alt_phone, r.email].filter(Boolean).length > 0 ? ` · ${[r.phone, r.alt_phone, r.email].filter(Boolean).join(" · ")}` : ""}
                        </div>
                      </div>
                      <Badge tone={badge.tone}>{badge.label}</Badge>
                    </div>
                  );
                })}
                {preview.row_count > preview.sample_valid.length && (
                  <p className="px-3 py-2 text-[11.5px] text-ink-faint">The first {preview.sample_valid.length} rows are shown.</p>
                )}
              </div>
            )}
          </>
        )}
      </div>
    </Modal>
  );
}
