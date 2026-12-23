import { isApiError, isRetryableApiError, smsCount, smsProviderLabel, textsPhrase, type DeliveryChannel, type SmsStatus } from "@figbloom/shared";

/**
 * The words of the "send invoices to parents" window (SendInvoicesModal): what a whole term's send says before it goes, and what is said when the
 * server does not answer. No I/O here, so the sentences are tested alone (SendInvoicesView.test.ts).
 */

/** The most invoices the API sends in one term send (apps/api/src/http/routes/finance.ts reads the term's unpaid invoices with LIMIT 500). */
export const TERM_SEND_MAX = 500;

const CHANNEL_ORDER: readonly DeliveryChannel[] = ["email", "sms", "whatsapp", "push", "in_app"];

const CHANNEL_WORDS: Record<DeliveryChannel, string> = {
  email: "e-mail with the PDF invoice",
  sms: "text message",
  whatsapp: "WhatsApp",
  push: "phone notification",
  in_app: "app notification",
};

/** "a", "a and b", "a, b and c". */
function joined(words: readonly string[]): string {
  if (words.length <= 1) return words[0] ?? "";
  return `${words.slice(0, -1).join(", ")} and ${words[words.length - 1]}`;
}

/** The ticked ways of sending in words, always in the same order: "e-mail with the PDF invoice, text message and app notification". */
export function channelsPhrase(channels: Iterable<DeliveryChannel>): string {
  const chosen = new Set(channels);
  return joined(CHANNEL_ORDER.filter((c) => chosen.has(c)).map((c) => CHANNEL_WORDS[c]));
}

const invoicesPhrase = (n: number) => `${smsCount(n)} ${n === 1 ? "invoice" : "invoices"}`;

export interface TermSendPlan {
  /** The question the window asks. */
  title: string;
  /** What will happen, one sentence each. */
  lines: string[];
  /** What the person should think twice about. */
  warnings: string[];
  /** There is something to send and a way to send it. */
  canSend: boolean;
  /** What the button says: "Send 120 invoices". */
  confirmLabel: string;
}

/**
 * What to say before a whole term's invoices go to parents: how many invoices, by which ways of sending, and, when texts are ticked, about how many
 * texts that is and how many the school has left this month. The API sends the term's unpaid invoices only, at most `TERM_SEND_MAX` at a time, and
 * one text to each parent phone number of each invoice, so the text figure is an estimate and is said to be one.
 *
 * `invoices` is the number of unpaid invoices the term has (null when it is not known). `sms` is the school's text status (`GET /sms`); texts are
 * only ticked when it was read, so it is null here only when they are not ticked.
 */
export function termSendPlan(input: {
  invoices: number | null;
  termName?: string;
  channels: Iterable<DeliveryChannel>;
  sms: SmsStatus | null;
  note?: string;
}): TermSendPlan {
  const channels = new Set(input.channels);
  const term = input.termName ? ` for ${input.termName}` : "";
  const warnings: string[] = [];

  if (input.invoices === 0) {
    return { title: "Nothing to send", lines: [`${input.termName ?? "This term"} has no unpaid invoices. Paid invoices are not sent.`], warnings, canSend: false, confirmLabel: "Send" };
  }
  if (channels.size === 0) {
    return { title: "Choose how to send", lines: ["Tick at least one way of sending."], warnings, canSend: false, confirmLabel: "Send" };
  }

  const known = input.invoices !== null;
  const going = known ? Math.min(input.invoices!, TERM_SEND_MAX) : null;
  const title = going === null ? "Send this term's unpaid invoices?" : `Send ${invoicesPhrase(going)} to parents?`;
  const lines: string[] = [
    going === null
      ? `Every unpaid invoice${term} will go to parents. Paid invoices are not sent.`
      : `${smsCount(going)} unpaid ${going === 1 ? "invoice" : "invoices"}${term} will go to parents. Paid invoices are not sent.`,
    `Sent by: ${channelsPhrase(channels)}.`,
  ];

  if (known && input.invoices! > TERM_SEND_MAX) {
    warnings.push(
      `Only ${smsCount(TERM_SEND_MAX)} invoices can be sent at a time, so ${smsCount(input.invoices! - TERM_SEND_MAX)} will not be sent this time. They can be sent one at a time from each learner's invoice.`,
    );
  }

  if (channels.has("sms")) {
    if (!input.sms) {
      lines.push("Texts: we could not check how many your school has left.");
    } else {
      // On the school's own SMS account there is no limit from Figbloom: no "texts left", and no warning about going over.
      const provider = smsProviderLabel(input.sms.provider);
      const left = input.sms.limit_applies
        ? `Your school has ${textsPhrase(Math.max(input.sms.remaining, 0))} left this month.`
        : `They go through your school's own ${provider ? `${provider} ` : "SMS "}account, which has no limit from Figbloom.`;
      lines.push(going === null ? `Texts: one to each parent phone number on file. ${left}` : `Texts: about ${smsCount(going)}, one to each parent phone number on file. ${left}`);
      if (input.sms.limit_applies && going !== null && going > input.sms.remaining) {
        warnings.push("That is more than your school has left. Texts over the limit are not sent. The other ways of sending still go.");
      }
    }
  }

  if (input.note?.trim()) {
    lines.push(channels.has("email") || channels.has("whatsapp") ? "Your note is added to the e-mail and WhatsApp message. Texts do not carry it." : "Your note is only added to e-mail and WhatsApp, which are not ticked, so it will not be sent.");
  }

  return { title, lines, warnings, canSend: true, confirmLabel: going === null ? "Send invoices" : `Send ${invoicesPhrase(going)}` };
}

/** The confirmation panel of a whole term's send: the plan as it reads on the screen. */
export function TermSendConfirmation({ plan }: { plan: TermSendPlan }) {
  return (
    <div className="space-y-3">
      <h3 className="text-[14px] font-semibold text-ink">{plan.title}</h3>
      <ul className="space-y-1.5 text-[13px] leading-relaxed text-ink">
        {plan.lines.map((line) => <li key={line}>{line}</li>)}
      </ul>
      {plan.warnings.map((w) => (
        <p key={w} role="alert" className="rounded-lg border border-warn-ink/30 bg-warn-ink/5 px-3 py-2 text-[12.5px] leading-relaxed text-warn-ink">{w}</p>
      ))}
    </div>
  );
}

/**
 * What to say when a send got no clear answer (the server was slow, unreachable or failed): a send is not safe to repeat, because every text counts
 * against the month's limit, so it says so. Null for any other failure, which is shown as it is (a refusal means nothing was sent).
 */
export function sendNotConfirmed(err: unknown): string | null {
  if (!isApiError(err) || !(isRetryableApiError(err) || err.status >= 500)) return null;
  return "We did not get a clear answer from the server, so we cannot say what was sent. Some parents may already have been sent their invoices. Do not send again yet: a school administrator can check the Text messages page first.";
}
