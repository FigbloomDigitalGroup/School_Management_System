/**
 * What to send when someone has been editing report card comments (W2.9, apps/api/docs/REPORT-CARDS-OPTIONS.md): pure, so the rules
 * are tested without a screen. A class teacher's request names the class teacher's text and nothing else (the API answers 403 to a
 * request that names the principal's, even to clear it), so a class teacher's edit never carries `principal`. A blank text clears.
 */

/** The longest a comment can be; the API refuses more (400) and never cuts. */
export const REPORT_CARD_COMMENT_MAX = 600;

export interface CommentTexts {
  teacher: string;
  principal: string;
}

export interface CommentEdit {
  learnerId: string;
  /** Present only when the person changed it. Null clears the stored text. */
  teacher?: string | null;
  principal?: string | null;
}

const tidy = (t: string): string | null => {
  const v = t.trim();
  return v === "" ? null : v;
};

/**
 * The learners whose texts changed, and for each only the field(s) that changed. `before` is what is stored, `after` what is in the boxes.
 * `canWritePrincipal` is false for a class teacher: the principal's text is then never read from `after`.
 */
export function commentEdits(
  before: ReadonlyMap<string, CommentTexts>,
  after: ReadonlyMap<string, CommentTexts>,
  canWritePrincipal: boolean,
): CommentEdit[] {
  const out: CommentEdit[] = [];
  for (const [learnerId, now] of after) {
    const was = before.get(learnerId) ?? { teacher: "", principal: "" };
    const edit: CommentEdit = { learnerId };
    if (tidy(now.teacher) !== tidy(was.teacher)) edit.teacher = tidy(now.teacher);
    if (canWritePrincipal && tidy(now.principal) !== tidy(was.principal)) edit.principal = tidy(now.principal);
    if (edit.teacher !== undefined || edit.principal !== undefined) out.push(edit);
  }
  return out;
}

/** Learners whose boxes hold more than the API accepts, for a plain message before anything is sent. */
export function overlongComments(after: ReadonlyMap<string, CommentTexts>): string[] {
  const ids: string[] = [];
  for (const [id, t] of after) {
    if (t.teacher.trim().length > REPORT_CARD_COMMENT_MAX || t.principal.trim().length > REPORT_CARD_COMMENT_MAX) ids.push(id);
  }
  return ids;
}
