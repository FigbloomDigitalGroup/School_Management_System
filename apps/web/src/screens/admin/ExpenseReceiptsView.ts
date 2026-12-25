import { EXPENSE_RECEIPTS_MAX, STORAGE_LIMITS, formatFileSize, mimeForFile, storageUploadProblem, userMessage, type ApiExpenseReceipt } from "@figbloom/shared";
import { countOf } from "./financeReportText";
import { whoDidIt } from "./ExpensesView";

/**
 * The logic of the receipts in the window of an expense (ExpenseReceipts.tsx), free of React so it can be tested on its own: which files may be
 * added, sending them one after the other, and the words. The rules are the API's (apps/api/docs/EXPENSES.md): a photo or a PDF, up to 10 MB, at
 * most five on an expense.
 */

/**
 * What the file chooser offers. The kinds of photo are named one by one: an iPhone then hands over a JPEG, where "any image" would get its own
 * HEIC, which is not accepted.
 */
export const RECEIPT_TYPES = STORAGE_LIMITS.expense_receipt.contentTypes.join(",");

/** What of a file these functions read, so a test needs no browser file. */
export type ChosenFile = Pick<File, "name" | "size" | "type" | "lastModified">;

/** The type a file is sent as: what the browser says it is, or what its name says when the browser does not know. */
export const receiptType = (file: Pick<File, "name" | "type">): string => mimeForFile(file) ?? file.type;

const isSame = (a: ChosenFile, b: ChosenFile) => a.name === b.name && a.size === b.size && a.lastModified === b.lastModified;

/**
 * Puts chosen files with the ones already waiting. A file of another kind or too big is left out, and so is what does not fit beside the receipts
 * the expense has (`kept`); `problem` says which and why. The same file chosen twice waits once.
 */
export function addReceipts<F extends ChosenFile>(waiting: readonly F[], chosen: readonly F[], kept: number): { waiting: F[]; problem: string | null } {
  const next = [...waiting];
  const problems: string[] = [];
  let noRoom = 0;
  for (const file of chosen) {
    if (next.some((f) => isSame(f, file))) continue;
    const bad = storageUploadProblem({ ownerType: "expense_receipt", contentType: receiptType(file), byteSize: file.size });
    if (bad) problems.push(`"${file.name}" was left out. ${bad}`);
    else if (kept + next.length >= EXPENSE_RECEIPTS_MAX) noRoom += 1;
    else next.push(file);
  }
  if (noRoom > 0) problems.push(`An expense keeps at most ${EXPENSE_RECEIPTS_MAX} receipts: ${countOf(noRoom, "file was", "files were")} left out.`);
  return { waiting: next, problem: problems.length > 0 ? problems.join(" ") : null };
}

/** "1 receipt", "3 receipts". */
export const receiptCount = (n: number): string => countOf(n, "receipt", "receipts");

export const removeQuestion = (fileName: string) => ({
  title: `Remove "${fileName}"?`,
  body: "The file is deleted for good. The expense itself stays as it is.",
  confirmLabel: "Remove",
  danger: true,
});

const kindOf = (contentType: string) => (contentType === "application/pdf" ? "PDF" : "Photo");

/** Under a receipt's name: "Photo · 1.2 MB · Added by Bea Bursar on 12 Dec 2026, 14:05". */
export function receiptLine(r: ApiExpenseReceipt, timeZone?: string): string {
  return [kindOf(r.content_type), formatFileSize(r.byte_size), whoDidIt("Added", r.added_by_name, r.added_at, timeZone)].filter(Boolean).join(" · ");
}

// ---------------------------------------------------------------- sending

export interface NotSent<F> {
  file: F;
  why: string;
}

const STOPPED = "You stopped it.";

/**
 * Sends the files one after the other and says which did not go, and why. One that fails does not keep the others from going; once it is stopped,
 * nothing more is sent.
 */
export async function sendReceipts<F>(files: readonly F[], send: (file: F, nth: number) => Promise<void>, stopped: () => boolean): Promise<NotSent<F>[]> {
  const left: NotSent<F>[] = [];
  for (const [i, file] of files.entries()) {
    if (stopped()) {
      left.push({ file, why: STOPPED });
      continue;
    }
    try {
      await send(file, i + 1);
    } catch (err) {
      left.push({ file, why: stopped() ? STOPPED : userMessage(err) });
    }
  }
  return left;
}

/** A refusal in the API's own words has no full stop. */
const sentence = (text: string) => (/[.!?]$/.test(text) ? text : `${text}.`);

/** Someone else cancelled the expense meanwhile (assertExpenseTakesReceipts in the API): sending again is no use then. */
const isOver = (why: string) => why.startsWith("This expense was cancelled");

/** Said when the expense is saved and a receipt is not: that the expense is in comes first, or it might be recorded again. */
export function notSentWords(left: readonly NotSent<Pick<File, "name">>[]): string {
  const one = left.length === 1;
  const what = one ? `the receipt "${left[0]!.file.name}" was not added` : `${receiptCount(left.length)} were not added`;
  const { why } = left[0]!;
  return `The expense is saved, but ${what}. ${sentence(why)}${isOver(why) ? "" : ` Save changes sends ${one ? "it" : "them"} again.`}`;
}
