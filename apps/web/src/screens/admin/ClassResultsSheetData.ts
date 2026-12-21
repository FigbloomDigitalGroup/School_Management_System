import { fetchMarkAbsences, fetchMarksForExamSubject, type MarkAbsence } from "@figbloom/shared";
import type { SheetMark } from "./ClassResultsSheetView";

/** Papers read at once: the API has no read for a whole class, so each subject's marks are read on their own, a few at a time. */
const READS_AT_ONCE = 3;

/**
 * The stored marks of one class for one exam, subject by subject, through the same reads the Gradebook uses. A learner with no row has no entry; a
 * row with no score carries its reason (missed or excused). The first read that fails stops the whole load: a sheet missing a subject would be
 * a wrong sheet, so the page shows the refusal instead (nothing is skipped quietly).
 */
export async function loadClassMarks(
  examId: string, classId: string, subjectIds: readonly string[], learnerIds: string[],
): Promise<Map<string, Map<string, SheetMark>>> {
  const out = new Map<string, Map<string, SheetMark>>();
  let next = 0;
  const worker = async () => {
    while (next < subjectIds.length) {
      const subjectId = subjectIds[next++]!;
      const scores = await fetchMarksForExamSubject(examId, subjectId, learnerIds, classId);
      const blank = Object.keys(scores).filter((id) => scores[id] === null);
      // the reason for a blank score is only asked for when there is one
      const reasons: Record<string, MarkAbsence> = blank.length > 0 ? await fetchMarkAbsences(examId, subjectId, blank, classId) : {};
      const bySubject = new Map<string, SheetMark>();
      for (const [learnerId, score] of Object.entries(scores)) bySubject.set(learnerId, { score, absence: reasons[learnerId] ?? null });
      out.set(subjectId, bySubject);
    }
  };
  await Promise.all(Array.from({ length: Math.min(READS_AT_ONCE, subjectIds.length) }, worker));
  return out;
}
