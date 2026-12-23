import { useEffect, useState, type FormEvent } from "react";
import { apiFetchAdmissionNumbering, apiSaveAdmissionNumbering, userMessage } from "@figbloom/shared";
import { Badge } from "../../components/ui/Badge";
import { Button } from "../../components/ui/Button";
import { TextField } from "../../components/ui/Field";
import { TableSkeleton } from "../../components/ui/Skeleton";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { examplePreview, rosterLine, statusLine } from "./AdmissionNumbersView";

/**
 * School settings: automatic admission numbers (API migration 208). The administrator turns them on and gives the last admission number
 * the school gave ("KR-1042"); each learner added without a number then gets the next one ("KR-1043"). The office can still type a
 * learner's own number, and a number already on the roster is skipped.
 */
export function AdmissionNumbersCard({ tenantId }: { tenantId: string }) {
  const toast = useToast();
  const [reloadKey, setReloadKey] = useState(0);
  const { data, loading, error } = useAsync(() => apiFetchAdmissionNumbering(tenantId), [tenantId, reloadKey]);
  const [enabled, setEnabled] = useState(false);
  const [last, setLast] = useState("");
  const [saving, setSaving] = useState(false);

  // What is saved, or, the first time, the roster's own highest number as the place to carry on from.
  useEffect(() => {
    if (!data) return;
    setEnabled(data.enabled);
    setLast(data.last_admission_no ?? data.roster_pattern?.highest_admission_no ?? "");
  }, [data]);

  const typed = last.trim();
  const changedExample = !data?.configured || typed !== (data.last_admission_no ?? "");
  const preview = typed ? examplePreview(typed, data) : null;
  // Before the first save only turning it on is a change (the box is filled in from the roster); after it, a new example is one too.
  const dirty = !!data && (enabled !== data.enabled || (data.configured && typed !== "" && changedExample));

  async function handleSave(e: FormEvent) {
    e.preventDefault();
    if (!data) return;
    if (enabled && !typed && !data.configured) { toast("Type the last admission number your school gave, for example KR-1042.", "error"); return; }
    if (typed && changedExample && preview && !preview.ok) { toast(preview.line, "error"); return; }
    setSaving(true);
    try {
      // The example is sent only when it changed: re-sending the saved one could change the padding of a number that outgrew it.
      const saved = await apiSaveAdmissionNumbering(tenantId, { enabled, lastAdmissionNo: typed && changedExample ? typed : null });
      toast(saved.enabled && saved.next_admission_no ? `Automatic admission numbers are on: the next learner gets ${saved.next_admission_no}.` : statusLine(saved));
      setReloadKey((k) => k + 1);
    } catch (err) {
      toast(userMessage(err), "error");
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="mt-5 rounded-xl border border-line bg-white p-5" aria-label="Admission numbers">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div>
          <h2 className="text-[14px] font-semibold">Admission numbers</h2>
          <p className="mt-1 max-w-[560px] text-[12.5px] leading-relaxed text-ink-muted">
            Give each new learner the next admission number automatically, in your school's own format, carrying on from the last
            number you gave. The office can still type a learner's own number, for a transfer or an old number. A number already
            used is skipped, and no number is ever given twice.
          </p>
        </div>
        {data && <Badge tone={data.enabled ? "ok" : "muted"}>{data.enabled ? "Automatic" : "Typed by hand"}</Badge>}
      </div>

      {error ? (
        <p className="mt-3 text-[12.5px] text-warn-ink">Could not load the admission number setting: {userMessage(error)}</p>
      ) : loading && !data ? (
        <div className="mt-3"><TableSkeleton rows={2} /></div>
      ) : data ? (
        <form onSubmit={(e) => void handleSave(e)} className="mt-4 space-y-3">
          <p className="text-[12.5px] text-ink">{statusLine(data)}</p>
          <label className="flex items-center gap-2 text-[13px] font-medium text-ink">
            <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} style={{ accentColor: "#17402A" }} />
            Give new learners an admission number automatically
          </label>
          <div className="max-w-[360px]">
            <TextField
              id="admission-last-number"
              label="Last admission number your school gave"
              hint="For example KR-1042: the next learner gets KR-1043. For a new series type KR-0000 so the first is KR-0001."
              mono
              value={last}
              maxLength={32}
              onChange={(e) => setLast(e.target.value)}
              placeholder="KR-1042"
            />
          </div>
          {preview && (
            <p className={`text-[12.5px] ${preview.ok ? "text-ink-muted" : "text-warn-ink"}`} aria-live="polite">{preview.line}</p>
          )}
          {preview?.warning && <p className="rounded-md bg-sunken px-3 py-2 text-[12px] text-warn-ink">{preview.warning}</p>}
          {rosterLine(data) && <p className="text-[12px] text-ink-faint">{rosterLine(data)}</p>}
          <div className="flex justify-end border-t border-line-soft pt-3">
            <Button type="submit" variant="primary" disabled={saving || !dirty}>
              {saving ? "Saving…" : "Save admission numbers"}
            </Button>
          </div>
        </form>
      ) : null}
    </section>
  );
}
