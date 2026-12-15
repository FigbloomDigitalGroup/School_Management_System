import { useEffect, useMemo, useState } from "react";
import {
  apiFetchReportCardComments, apiSaveReportCardComments, commentEdits, fetchClassRoster, suggestComment,
  type CommentTexts, type ReportCardCommentRow, type StoredReportCard,
} from "@figbloom/shared";
import { Button } from "../../components/ui/Button";
import { Modal } from "../../components/ui/Modal";
import { useToast } from "../../components/ui/Toast";
import { useAsync } from "../../lib/useAsync";
import { commentBoxId, ReportCardCommentsView, type CommentLearner } from "./ReportCardCommentsView";

/**
 * Report card comments for a whole class on the API build (W2.9). They are kept per learner, class and term, apart from any published card,
 * so they can be written before the class is published and are copied onto the card when it is. The office writes the class teacher's and
 * the principal's comment; a class teacher the class teacher's only, and not at all once the class has been published (the API refuses it, 409).
 */

const toTexts = (rows: ReportCardCommentRow[]) =>
  new Map<string, CommentTexts>(rows.map((r) => [r.learnerId, { teacher: r.teacherComment ?? "", principal: r.principalComment ?? "" }]));

/** Reads the class and its stored comments, edits them in the boxes, and saves only what changed in one request. */
export function ReportCardCommentsDialog({
  tenantId, termId, classId, className, termName, teacher, published, cards, focusLearnerId, onClose, onSaved,
}: {
  tenantId: string;
  termId: string;
  classId: string;
  className: string;
  termName: string;
  /** A class teacher's page: only the class teacher's comment is written, whatever the account may do elsewhere. */
  teacher: boolean;
  /** The class has been published for this term (it has report cards). */
  published: boolean;
  /** The class's cards, for the grade a suggested comment is worked out from. */
  cards: StoredReportCard[];
  /** Scroll to and focus this learner's first box. */
  focusLearnerId: string | null;
  onClose: () => void;
  onSaved: (changed: number) => void;
}) {
  const toast = useToast();
  const data = useAsync(
    async () => {
      const [roster, rows] = await Promise.all([fetchClassRoster(classId), apiFetchReportCardComments(tenantId, termId, classId)]);
      return { roster, rows };
    },
    [tenantId, termId, classId],
    // Never a remembered copy: a cached answer would show last visit's texts, and its quiet refresh would then overwrite what is being typed.
    { cache: false },
  );
  const [stored, setStored] = useState<ReadonlyMap<string, CommentTexts>>(new Map());
  const [values, setValues] = useState<ReadonlyMap<string, CommentTexts>>(new Map());
  const [onCard, setOnCard] = useState<Map<string, boolean | null>>(new Map());
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    if (!data.data) return;
    const base = toTexts(data.data.rows);
    setStored(base);
    setValues(base);
    setOnCard(new Map(data.data.rows.map((r) => [r.learnerId, r.onPublishedCard])));
  }, [data.data]);

  const canWritePrincipal = !teacher;
  const locked = teacher && published;
  const learners: CommentLearner[] = useMemo(
    () => (data.data?.roster ?? []).map((s) => ({ id: s.id, name: s.full_name, admissionNo: s.admission_no, onPublishedCard: onCard.get(s.id) ?? null })),
    [data.data, onCard],
  );
  const set = (learnerId: string, who: "teacher" | "principal", text: string) =>
    setValues((m) => new Map(m).set(learnerId, { ...(m.get(learnerId) ?? { teacher: "", principal: "" }), [who]: text }));

  // Open at the learner whose row was clicked.
  useEffect(() => {
    if (!focusLearnerId || !learners.length) return;
    const box = document.getElementById(commentBoxId(focusLearnerId, "teacher"));
    box?.scrollIntoView({ block: "center" });
    box?.focus();
  }, [focusLearnerId, learners.length]);

  const gradeOf = new Map(cards.map((c) => [c.studentId, c.data.summary.grade]));
  /** Starting texts for empty boxes, from each learner's mean grade. Nothing is saved until Save. */
  function suggestMissing() {
    let n = 0;
    setValues((m) => {
      const next = new Map(m);
      for (const l of learners) {
        const grade = gradeOf.get(l.id) ?? null;
        if (!grade) continue;
        const first = l.name.split(" ")[0] ?? "";
        const cur = next.get(l.id) ?? { teacher: "", principal: "" };
        const t = cur.teacher.trim() ? cur.teacher : suggestComment(grade, first, "teacher");
        const p = !canWritePrincipal || cur.principal.trim() ? cur.principal : suggestComment(grade, first, "principal");
        if (t !== cur.teacher || p !== cur.principal) { next.set(l.id, { teacher: t, principal: p }); n++; }
      }
      return next;
    });
    toast(n ? "Suggested comments added to the empty boxes. Edit them, then save." : "Every learner with a grade already has their comments.");
  }
  const canSuggest = !locked && learners.some((l) => gradeOf.get(l.id));

  async function save() {
    const edits = commentEdits(stored, values, canWritePrincipal);
    if (!edits.length) { toast("No comments were changed."); return; }
    setSaving(true);
    try {
      const saved = await apiSaveReportCardComments(tenantId, termId, classId, edits);
      setStored(values);
      setOnCard((m) => { const next = new Map(m); for (const r of saved) next.set(r.learnerId, r.onPublishedCard); return next; });
      onSaved(edits.length);
    } catch (err) {
      toast(err instanceof Error ? err.message : "Could not save the comments.", "error");
    } finally { setSaving(false); }
  }

  return (
    <Modal
      open
      onClose={onClose}
      eyebrow={`${className} · ${termName}`}
      title="Report card comments"
      blurb={teacher
        ? "Write the class teacher's comment for each learner. It goes onto the report cards when the office publishes the class."
        : "Write the class teacher's and the principal's comment for each learner. They go onto the report cards when the class is published; a comment changed afterwards reaches families with the next publication."}
      width={720}
      actions={
        <>
          {!locked && <Button disabled={saving || data.loading || !canSuggest} onClick={suggestMissing}>Suggest missing comments</Button>}
          <Button onClick={onClose}>{locked ? "Close" : "Cancel"}</Button>
          {!locked && <Button variant="accent" disabled={saving || data.loading} onClick={save}>{saving ? "Saving…" : "Save comments"}</Button>}
        </>
      }
    >
      {data.error ? (
        <p role="alert" className="text-[13px] text-warn-ink">Could not load the comments: {data.error.message}</p>
      ) : data.loading && !data.data ? (
        <p className="text-[13px] text-ink-faint">Loading the class…</p>
      ) : (
        <ReportCardCommentsView learners={learners} values={values} onChange={set} canWritePrincipal={canWritePrincipal} locked={locked} />
      )}
    </Modal>
  );
}
