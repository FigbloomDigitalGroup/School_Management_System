import type { ChannelCounts, ExternalChannel, InvoiceSendResult } from "./api/invoiceDeliveryApi";
import type { PaymentReceipt, PlatformSmsSchool, SmsMessage, SmsPurpose, SmsStatus } from "./api/smsApi";

/**
 * The words and rules of the text-message screens (apps/api/docs/SMS.md): the school's "Text messages" page, the text option of the fee
 * invoice window and the platform console's "SMS" page. No I/O here, so the web and the phone say the same things and the rules are
 * tested alone. The app shows counts, never prices: Figbloom bills the schools.
 */

const NUMBER = new Intl.NumberFormat("en-US");

/** 1234 -> "1,234". */
export function smsCount(n: number): string {
  return NUMBER.format(n);
}

/** "1 text" / "588 texts". */
export function textsPhrase(n: number): string {
  return `${smsCount(n)} ${n === 1 ? "text" : "texts"}`;
}

// ---------------------------------------------------------------- the school's status card

/** "412 of 1,000 texts used this month". */
export function smsUsageLine(status: Pick<SmsStatus, "used_this_month" | "monthly_limit">): string {
  return `${smsCount(status.used_this_month)} of ${smsCount(status.monthly_limit)} texts used this month`;
}

/** "588 texts left this month", "1 text left this month" or "No texts left this month". */
export function smsLeftLine(status: Pick<SmsStatus, "remaining">): string {
  return status.remaining <= 0 ? "No texts left this month" : `${textsPhrase(status.remaining)} left this month`;
}

/** What the status card says about whether texts are on: a label, a tone for its badge and one sentence of detail. */
export function smsStatusCard(status: SmsStatus): { label: string; tone: "ok" | "warn" | "muted"; detail: string } {
  if (!status.configured) {
    return { label: "Not set up", tone: "muted", detail: "Text messages are not set up yet. Figbloom switches them on for every school together, and nothing is sent until then." };
  }
  if (status.monthly_limit <= 0) {
    return { label: "Off for your school", tone: "muted", detail: "Figbloom has not given your school any texts this month, so none can be sent. Ask Figbloom if you need some." };
  }
  if (status.remaining <= 0) {
    return { label: "Limit reached", tone: "warn", detail: "Your school has used all its texts this month. Texts start again at the beginning of next month, or ask Figbloom to raise your limit." };
  }
  return { label: "On", tone: "ok", detail: "Texts go to parents' phone numbers, so parents without the app are reached too." };
}

/** The plain note under the status card. */
export const SMS_LIMIT_NOTE =
  "A text of up to 160 letters counts as 1 text. A longer message counts as 2 or 3 texts, and nothing longer than 3 is sent in full. Figbloom sets your school's limit for each month.";

// ---------------------------------------------------------------- the text log

export const SMS_PURPOSE_FILTERS: ReadonlyArray<{ value: SmsPurpose | ""; label: string }> = [
  { value: "", label: "All texts" },
  { value: "announcement", label: "Announcements" },
  { value: "invoice", label: "Fee invoices" },
  { value: "invitation", label: "Sign-in invitations" },
  { value: "payment", label: "Payment receipts" },
];

const PURPOSE_LABEL: Record<SmsPurpose, string> = {
  announcement: "Announcement",
  invoice: "Fee invoice",
  invitation: "Sign-in invitation",
  payment: "Payment receipt",
};

export function smsPurposeLabel(purpose: SmsPurpose): string {
  return PURPOSE_LABEL[purpose] ?? purpose;
}

export type SmsMessageStatus = SmsMessage["status"];

const STATUS_VIEW: Record<SmsMessageStatus, { label: string; tone: "ok" | "warn" | "info" | "muted" }> = {
  queued: { label: "Sending", tone: "info" },
  sent: { label: "Sent", tone: "ok" },
  failed: { label: "Not sent", tone: "warn" },
  refused_limit: { label: "Over the limit", tone: "warn" },
  not_configured: { label: "Not set up", tone: "muted" },
  invalid_number: { label: "Wrong number", tone: "warn" },
};

/** A text's status in plain words (what the log shows in its Status column). */
export function smsMessageStatus(status: SmsMessageStatus): { label: string; tone: "ok" | "warn" | "info" | "muted" } {
  return STATUS_VIEW[status] ?? { label: status, tone: "muted" };
}

/** The reason in words when a text did not go, from its status and the error code the log keeps; "" when there is nothing to add. */
export function smsErrorText(status: SmsMessageStatus, code: string | null): string {
  if (status === "refused_limit") return "Over this month's limit.";
  if (status === "not_configured") return "Text messages were not set up.";
  if (status === "invalid_number") return "Not a valid Kenyan mobile number.";
  if (status === "sent" || status === "queued") return "";
  switch (code) {
    case "low_credit": return "Figbloom's text credit has run out. Figbloom has been told.";
    case "provider_busy": return "The text service was busy. Try again later.";
    case "invalid_number": return "Not a valid Kenyan mobile number.";
    case "network_not_allowed": return "The phone's network does not accept these texts.";
    case "configuration": return "The text service is not set up correctly. Figbloom has been told.";
    case "network_error":
    case "no_response": return "The text service did not answer. Try again later.";
    case null: return "";
    default: return "The text service refused it.";
  }
}

/** "23 Dec, 14:05" in Nairobi time (the schools are in Kenya), or "" for a time that is missing or not a date. */
export function formatSmsTime(iso: string | null | undefined): string {
  if (!iso) return "";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "";
  return new Intl.DateTimeFormat("en-GB", { timeZone: "Africa/Nairobi", day: "numeric", month: "short", hour: "2-digit", minute: "2-digit", hour12: false }).format(d);
}

// ---------------------------------------------------------------- payment receipts (migration 207)

/** The school's switch on the "Text messages" page. */
export const PAYMENT_RECEIPTS_SWITCH = {
  title: "Payment receipts",
  label: "Text parents a receipt for each payment",
  detail:
    "When the office records a fee payment or matches a bank deposit to an invoice, each parent phone number on file gets a receipt " +
    "with the amount paid and the balance left. Each receipt uses 1 of your school's texts. Parents who use the app also get the receipt " +
    "in the app, whether this is on or off.",
} as const;

function phonesPhrase(n: number): string {
  return `${smsCount(n)} ${n === 1 ? "phone" : "phones"}`;
}

/**
 * What to add after "KES 5,000 recorded for Jane": what the parents were told about the payment, in one or two sentences, for example
 * "Receipt texted to 2 phones and sent in the app to 1 parent." Only what really went is called sent. "" when there is no receipt
 * (a replayed request, or a bank line tied to an existing payment).
 */
export function paymentReceiptSummary(receipt: PaymentReceipt | null | undefined): string {
  if (!receipt) return "";
  const s = receipt.sms;
  const went: string[] = [];
  if (s.sent > 0) went.push(`texted to ${phonesPhrase(s.sent)}`);
  if (receipt.in_app_queued > 0) went.push(`sent in the app to ${smsCount(receipt.in_app_queued)} ${receipt.in_app_queued === 1 ? "parent" : "parents"}`);
  const notTexted = [
    { n: s.refused_limit, reason: "over this month's text limit" },
    { n: s.not_configured, reason: "text messages are not set up" },
    { n: s.invalid_number, reason: "not a valid phone number" },
    { n: s.failed, reason: "the text service did not take it" },
  ]
    .filter((r) => r.n > 0)
    .map((r) => `${phonesPhrase(r.n)} (${r.reason})`);
  const note = !receipt.texts_on ? "Receipt texts are turned off" : s.phones === 0 ? "No parent phone number on file" : "";

  if (went.length === 0 && notTexted.length === 0) return note ? `No receipt sent: ${note.charAt(0).toLowerCase()}${note.slice(1)}.` : "No receipt sent.";
  const parts: string[] = [];
  if (went.length > 0) parts.push(`Receipt ${went.join(" and ")}.`);
  if (notTexted.length > 0) parts.push(`${went.length > 0 ? "Not texted to" : "Receipt not texted to"} ${notTexted.join(", ")}.`);
  if (note) parts.push(`${note}.`);
  return parts.join(" ");
}

// ---------------------------------------------------------------- the fee invoice window

export interface SmsOffer {
  /** The box may be ticked. */
  available: boolean;
  /** Said beside the box: why it cannot be ticked, or how many texts are left. */
  note: string;
}

/**
 * Whether the fee invoice window offers "text message". `status` is null while it is being read; `failed` is true when it could not be read.
 * A text is never offered when it cannot go: not set up, or no texts left this month.
 */
export function smsInvoiceOffer(status: SmsStatus | null, failed: boolean): SmsOffer {
  if (failed) return { available: false, note: "Could not check text messages" };
  if (!status) return { available: false, note: "Checking text messages…" };
  if (!status.configured) return { available: false, note: "Text messages are not set up yet" };
  if (status.remaining <= 0) return { available: false, note: "No texts left this month" };
  return { available: true, note: smsLeftLine(status) };
}

// ---------------------------------------------------------------- what a send really did

const CHANNEL_NOUN: Record<ExternalChannel, string> = { email: "e-mail", sms: "text", whatsapp: "WhatsApp" };

function unsentReasons(counts: ChannelCounts, channel: ExternalChannel | null): Array<{ n: number; reason: string; channel: ExternalChannel | null }> {
  // Over the limit and a wrong number only happen to texts, so they name the channel even when the counts are a whole term's totals.
  return [
    { n: counts.refusedLimit, reason: "over this month's limit", channel: "sms" as const },
    { n: counts.invalidNumber, reason: "not a valid phone number", channel: "sms" as const },
    { n: counts.failed, reason: "could not be sent", channel },
    { n: counts.notConfigured, reason: "not set up", channel },
  ].filter((r) => r.n > 0);
}

export interface InvoiceSendSummary {
  /** "ok": everything asked for went; "warn": some did not; "error": nothing went although something was asked for. */
  tone: "ok" | "warn" | "error";
  text: string;
}

/**
 * What to tell the person after sending: only what was really sent is called sent, and what was not sent is said with its reason, for example
 * "Sent: e-mail 3, text 2. Not sent: text 1 (over this month's limit)". `asked` is the channels they ticked.
 */
export function invoiceSendSummary(result: InvoiceSendResult, asked: readonly string[]): InvoiceSendSummary {
  const where = result.scope === "term" ? `${result.invoices} ${result.invoices === 1 ? "invoice" : "invoices"}` : "this invoice";
  const inApp = asked.includes("in_app") && result.inAppQueued > 0 ? `app notification ${result.inAppQueued}` : null;

  const sent: string[] = [];
  const unsent: string[] = [];

  if (result.byChannel) {
    for (const channel of ["email", "sms", "whatsapp"] as const) {
      const c = result.byChannel[channel];
      if (!c) continue;
      if (c.sent > 0) sent.push(`${CHANNEL_NOUN[channel]} ${c.sent}`);
      for (const r of unsentReasons(c, channel)) unsent.push(`${CHANNEL_NOUN[channel]} ${r.n} (${r.reason})`);
    }
  } else {
    // a whole term: the API adds e-mail, text and WhatsApp together, so a channel is named only when it is the only one that was asked for
    const external = (["email", "sms", "whatsapp"] as const).filter((c) => asked.includes(c));
    const only = external.length === 1 ? external[0]! : null;
    const t = result.total;
    if (t.sent > 0) sent.push(only ? `${CHANNEL_NOUN[only]} ${t.sent}` : `${smsCount(t.sent)} ${t.sent === 1 ? "message" : "messages"}`);
    for (const r of unsentReasons(t, only)) {
      const noun = r.channel ? CHANNEL_NOUN[r.channel] : "message";
      unsent.push(`${noun} ${r.n} (${r.reason})`);
    }
  }
  if (inApp) sent.push(inApp);

  const parts: string[] = [];
  if (sent.length > 0) parts.push(`Sent: ${sent.join(", ")}.`);
  if (unsent.length > 0) parts.push(`Not sent: ${unsent.join(", ")}.`);

  if (parts.length === 0) {
    if (result.scope === "term" && result.invoices === 0) return { tone: "warn", text: "Nothing was sent: this term has no unpaid invoices." };
    if (result.scope === "invoice" && result.recipients === 0) return { tone: "warn", text: "Nothing was sent: this learner has no parent on file to send to." };
    return { tone: "warn", text: `Nothing was sent for ${where}.` };
  }
  const tone = unsent.length === 0 ? "ok" : sent.length === 0 ? "error" : "warn";
  return { tone, text: parts.join(" ") };
}

// ---------------------------------------------------------------- the platform console's SMS page

/** A limit the platform types: a whole number, 0 or more (0 = the school cannot send). */
export function parseSmsLimit(text: string): { ok: true; value: number } | { ok: false; message: string } {
  const t = text.trim().replace(/,/g, "");
  if (t === "") return { ok: false, message: "Enter a number of texts, 0 or more." };
  if (!/^\d+$/.test(t)) return { ok: false, message: "Use a whole number, 0 or more, with no letters or decimals." };
  const value = Number(t);
  if (!Number.isSafeInteger(value) || value > 1_000_000) return { ok: false, message: "That is too many. The most is 1,000,000 a month." };
  return { ok: true, value };
}

/** Schools whose name contains `filter` (case ignored, spaces at the ends ignored); all of them for an empty filter. */
export function filterSmsSchools<T extends Pick<PlatformSmsSchool, "name">>(schools: readonly T[], filter: string): T[] {
  const q = filter.trim().toLowerCase();
  return q === "" ? [...schools] : schools.filter((s) => s.name.toLowerCase().includes(q));
}

/** The Celcom balance in words: a number, or that it cannot be read. */
export function smsBalanceText(balance: number | null | undefined): string {
  return balance === null || balance === undefined ? "Not available" : smsCount(balance);
}
