import { REPORT_CARD_COMMENT_MAX, type CommentTexts } from "@figbloom/shared";

/**
 * The boxes of the report card comments dialog on the API build (W2.9): one fieldset per learner. Presentation only, so it renders on its
 * own in tests; the dialog (ReportCardCommentsDialog.tsx) holds the state, reads and saves.
 */

export interface CommentLearner {
  id: string;
  name: string;
  admissionNo: string;
  /** null: nothing published yet; true: the newest card holds these texts; false: changed since the card was sent. */
  onPublishedCard: boolean | null;
}

export const CHANGED_SINCE_SENT = "Changed since the last card was sent. It reaches families with the next publication.";
export const LOCKED_AFTER_PUBLISH =
  "The report cards of this class have already been published, so only the school office can change a comment now. Ask the office to change it.";

/** The id of one learner's box, so the dialog can focus it. */
export const commentBoxId = (learnerId: string, who: "teacher" | "principal") => `rc-${who}-${learnerId}`;

/** The boxes, one fieldset per learner. Presentation only: the dialog holds the state. */
export function ReportCardCommentsView({
  learners, values, onChange, canWritePrincipal, locked,
}: {
  learners: CommentLearner[];
  values: ReadonlyMap<string, CommentTexts>;
  onChange: (learnerId: string, who: "teacher" | "principal", text: string) => void;
  /** The office writes both texts; a class teacher the class teacher's only. */
  canWritePrincipal: boolean;
  /** A class teacher after a publication: the boxes are read only. */
  locked: boolean;
}) {
  if (!learners.length) return <p className="text-[13px] text-ink-faint">No learners are in this class yet.</p>;
  return (
    <div className="space-y-4">
      {locked && <p role="note" className="rounded-md border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[12.5px] leading-relaxed text-warn-ink">{LOCKED_AFTER_PUBLISH}</p>}
      {learners.map((l) => {
        const v = values.get(l.id) ?? { teacher: "", principal: "" };
        return (
          <fieldset key={l.id} className="min-w-0 rounded-lg border border-line px-3 pb-3 pt-1">
            <legend className="px-1 text-[13px] font-semibold">
              {l.name}{l.admissionNo && <span className="ml-2 font-mono text-[11px] font-normal text-ink-faint">ADM {l.admissionNo}</span>}
            </legend>
            {(["teacher", ...(canWritePrincipal ? ["principal"] : [])] as ("teacher" | "principal")[]).map((who) => (
              <div key={who} className="mt-2">
                <label htmlFor={commentBoxId(l.id, who)} className="mb-1 block text-[12px] font-medium text-ink-soft">
                  {who === "teacher" ? "Class teacher's comment" : "Principal's comment"}
                  <span className="sr-only"> for {l.name}</span>
                </label>
                <textarea
                  id={commentBoxId(l.id, who)}
                  rows={3}
                  maxLength={REPORT_CARD_COMMENT_MAX}
                  value={v[who]}
                  readOnly={locked}
                  onChange={(e) => onChange(l.id, who, e.target.value)}
                  className="w-full resize-y rounded-md border border-[#D3DAD5] px-3 py-2 font-sans text-[13px] outline-none focus:border-forest read-only:bg-[#F4F6F4]"
                />
                <div className="mt-0.5 text-right text-[11px] text-ink-faint">{v[who].length} of {REPORT_CARD_COMMENT_MAX}</div>
              </div>
            ))}
            {l.onPublishedCard === false && <p role="note" className="mt-2 text-[12px] leading-snug text-warn-ink">{CHANGED_SINCE_SENT}</p>}
          </fieldset>
        );
      })}
    </div>
  );
}
