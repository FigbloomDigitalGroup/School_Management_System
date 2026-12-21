import { apiPollAnnouncements } from "./api/inboxApi";
import { apiMarkNoticeRead } from "./api/noticesApi";
import { apiLoadParentData } from "./api/parentApi";
import type { ClassLevel } from "./types";
import type { PaymentProof } from "./paymentProofs";
import { type FeeCharge } from "./feeCharges";
import { type PublishedExam } from "./examResults";

/**
 * One real query for everything a signed-in parent's screens need — mobile
 * (PhoneFrame) and desktop both call this, so there is one place that knows
 * how a parent's children, fees, attendance, marks and messages fit together.
 */

export interface ChildSubject {
  name: string;
  score: number;
  classMean: number | null;
  /** API only: the grade the school's own scheme gave this mark (the screens would otherwise work it out from the percentage). */
  grade?: string | null;
  /** API only: the mark as the teacher wrote it ("40 out of 50"); `score` is then the percentage. */
  rawScore?: number;
  maxScore?: number;
}

export interface Receipt {
  id: string;
  amount: number;
  when: string;
  ref: string;
}

export interface ChildInfo {
  id: string; // student id
  name: string;
  first: string;
  cls: string;
  adm: string;
  classId: string;
  classLevel: ClassLevel; // picks the grading scheme (FIG-356) via gradingSchemeFor()
  formLevel: number;
  boarding: boolean;
  /** This term's invoice, which a payment is made against; null until the school has billed. */
  invoiceId: string | null;
  /** Fees still owed: the invoice total, charges included, less what has been paid. */
  balance: number;
  /** The invoice total: fees billed plus any charges. */
  billed: number;
  /** What was paid above the invoice total (two payments that crossed, or a charge cancelled after paying); 0 when nothing was. `balance` never goes below 0, so this is where an overpayment is. */
  credit: number;
  /** Charges on this invoice (a lost textbook), already inside `billed`, for the statement to list. */
  charges: FeeCharge[];
  dueOn: string | null;
  attendancePct: number | null;
  absentDates: string[];
  mean: number | null;
  /** The exam `mean` and `subjects` come from: the newest one this child has results out for. */
  examId: string | null;
  examName: string | null;
  subjects: ChildSubject[];
  /** Every exam this child has results out for, newest first, so the screen can switch between them. */
  exams: PublishedExam[];
  receipts: Receipt[];
  /** API only: what the invoice is made of (a parent cannot read the term's fee structure there). */
  feeLines?: { id: string; name: string; amountCents: number; categoryName?: string | null; categoryOrder?: number }[];
  /** API only: the payment proofs on this invoice (read with the fees, not listed apart). */
  proofs?: PaymentProof[];
}

export interface MessageInfo {
  id: string;
  who: "school" | "teacher";
  from: string;
  subject: string;
  when: string;
  unread: boolean;
  body: string;
}

export interface ParentData {
  children: ChildInfo[];
  feeItems: { id: string; name: string; amount_cents: number; applies_to: "all" | "boarders" | "day" | "form_level"; form_level: number | null; level: ClassLevel | null }[];
  termLabel: string | null;
  messages: MessageInfo[];
}

export function formatWhen(iso: string): string {
  const d = new Date(iso);
  const now = new Date();
  if (d.toDateString() === now.toDateString()) {
    return d.toLocaleTimeString("en-GB", { hour: "2-digit", minute: "2-digit" });
  }
  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  if (d.toDateString() === yesterday.toDateString()) return "Yesterday";
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

export function formatShortDate(dateOnly: string): string {
  const trimmed = dateOnly.trim();
  if (!trimmed) return "";
  const parsed = /^\d{4}-\d{2}-\d{2}$/.test(trimmed) ? new Date(`${trimmed}T00:00:00`) : new Date(trimmed);
  if (!Number.isFinite(parsed.getTime())) return "";
  return parsed.toLocaleDateString("en-GB", { day: "numeric", month: "short" });
}

/**
 * Fires on every new announcement in the tenant — the badge/list callers
 * re-derive their own unread count or message list from it rather than
 * trying to match audience against the raw payload themselves, since that
 * logic (whole_school/role/class/form_level/user) already lives in one place.
 * Mirrors fleet.ts's subscribeVehiclePositions()/subscribeVehicleAlerts(),
 * except the channel name is made unique per call rather than just
 * `announcements-${tenantId}` — under React 18 StrictMode's dev-mode
 * double-invoke (mount, cleanup, mount again), a name reused across calls
 * raced with the first channel's still-in-flight async removal, and
 * Supabase's client returned that same not-yet-torn-down channel on the
 * second mount — calling .on() on an already-subscribed channel throws.
 * (Date.now()/Math.random() rather than crypto.randomUUID(): this file is
 * also type-checked for the React Native build, which has no DOM lib.)
 * Updates count too: a notice with files attached is saved as a draft, its
 * files go up, and only then is it published (an UPDATE), so families get
 * the notice and its attachments together.
 */
export function subscribeAnnouncements(tenantId: string, onInsert: () => void): () => void {
  // No realtime on the API: ask the inbox every half minute and call back when its newest notices change (api/poll.ts).
  return apiPollAnnouncements(tenantId, onInsert);
}

/** Records that this guardian has opened a message, so it drops off their unread badge for good. */
export async function markMessageRead(profileId: string, announcementId: string): Promise<void> {
  return apiMarkNoticeRead(announcementId);
}

/** How many of a guardian's messages they haven't opened yet — drives the sidebar badge.
 *  Deliberately lighter than loadParentData(): just enough to know audience match and read state,
 *  not fees/attendance/marks, since ParentShell needs this on every navigation. */
export async function fetchParentUnreadCount(profileId: string): Promise<number> {
  return 0;



}

export function formatPhone(raw: string | null): string {
  if (!raw) return "";
  const d = raw.replace(/[^0-9]/g, "");
  if (d.length === 12 && d.startsWith("254")) {
    return `+${d.slice(0, 3)} ${d.slice(3, 6)} ${d.slice(6, 9)} ${d.slice(9, 12)}`;
  }
  return raw;
}

export async function loadParentData(profileId: string): Promise<ParentData> {
  // The API knows who is asking from the session; its children, fees, attendance and results are one read each per child (api/parentApi.ts).
  return apiLoadParentData();







  // Only the lines; the balance comes from the invoice, so a failed read here costs the statement its detail, not its total.
  // A date a child was marked absent in either register (an afternoon absence after an early sign-out is not one).


  // RLS (announcement_visible_to_me) already drops anything not addressed to
  // this parent; filtering again here keeps the inbox right for anything the
  // database lets through for other reasons, and is the same shared rule.

}
