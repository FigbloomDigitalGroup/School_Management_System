/**
 * What the Fees page's header offers, worked out without React so it can be tested: the term's invoice actions (who may use each one and
 * why one cannot be used yet), the fee set-up pages, and the finance reports, plus how a figure card writes an amount.
 */

/** A choice in one of the header's menus. `disabledReason` set means it is shown greyed out, with the reason under it. */
export interface FeesMenuEntry<K extends string = string> {
  key: K;
  label: string;
  hint?: string;
  disabledReason?: string;
}

export type InvoiceActionKey = "bill" | "missed" | "uniform-orders" | "take-off" | "put-back" | "carry-forward" | "import-arrears" | "send";

export interface InvoiceMenuState {
  /** The school has a current term. */
  hasTerm: boolean;
  /** The current term is still being read (so "no current term" would not be true yet). */
  termLoading?: boolean;
  /** Reading the current term failed (a refusal or a lost connection: "no current term" would not be true either). */
  termFailed?: boolean;
  /** The term's fee items have been read (billing needs them). */
  itemsReady: boolean;
  /** Reading the term's fee items failed. */
  itemsFailed?: boolean;
  /** The term's invoices, or null while they are being counted. */
  invoices: number | null;
  /** Invoices with something still owing, or null while they are being counted. */
  owing: number | null;
  /** A school administrator: Take a fee off and Put a fee back lower what families owe, so only they are offered them (as Change total is). */
  administer: boolean;
  /** The API lets this person send invoices to parents (Fees write permission). */
  maySend: boolean;
}

const NO_TERM = "There is no current term yet";
const NO_INVOICES = "No invoices this term yet: bill learners first";

/**
 * The Invoices menu, in groups: making invoices, correcting them, arrears, sending them. The same actions, permissions and conditions as the
 * buttons the header used to show one by one, with the reason a greyed-out one cannot be used yet.
 */
export function invoiceMenuGroups(s: InvoiceMenuState): FeesMenuEntry<InvoiceActionKey>[][] {
  const noTerm = s.termLoading ? "Reading the current term" : s.termFailed ? "The current term could not be read" : NO_TERM;
  const noInvoices = !s.hasTerm ? noTerm : s.invoices === null ? "Counting this term's invoices" : s.invoices === 0 ? NO_INVOICES : undefined;
  const billing: FeesMenuEntry<InvoiceActionKey>[] = [
    { key: "bill", label: "Bill learners", hint: "One invoice per learner, from the fee structure", disabledReason: !s.hasTerm ? noTerm : s.itemsReady ? undefined : s.itemsFailed ? "This term's fee items could not be read" : "Reading this term's fee items" },
    { key: "missed", label: "Add missed fees", hint: "Fees that came after the invoices were made", disabledReason: noInvoices },
    { key: "uniform-orders", label: "Uniform orders", hint: "Uniform chosen for a learner, before it is billed" },
  ];
  const corrections: FeesMenuEntry<InvoiceActionKey>[] = s.administer
    ? [
        { key: "take-off", label: "Take a fee off", hint: "A fee that was billed by mistake", disabledReason: noInvoices },
        { key: "put-back", label: "Put a fee back", hint: "Bill again a fee that was taken off", disabledReason: noInvoices },
      ]
    : [];
  const arrears: FeesMenuEntry<InvoiceActionKey>[] = [
    { key: "carry-forward", label: "Carry forward arrears", hint: "Unpaid balances from an earlier term", disabledReason: s.hasTerm ? undefined : noTerm },
    { key: "import-arrears", label: "Import arrears (CSV)", hint: "Opening balances from a spreadsheet", disabledReason: s.hasTerm ? undefined : noTerm },
  ];
  const sending: FeesMenuEntry<InvoiceActionKey>[] = s.maySend
    ? [{
        key: "send", label: "Send invoices to parents", hint: "To the families who still owe",
        disabledReason: noInvoices ?? (s.owing === null ? "Counting who owes" : s.owing === 0 ? "Nobody owes anything this term" : undefined),
      }]
    : [];
  return [billing, corrections, arrears, sending].filter((g) => g.length > 0);
}

export type SetupPageKey = "fee-structure" | "optional-fees" | "transport-prices" | "uniform-prices";

/** The pages where the school sets up what it charges, each an address under /s/<slug>/admin/. */
export const SETUP_PAGES: readonly FeesMenuEntry<SetupPageKey>[] = [
  { key: "fee-structure", label: "Fee structure", hint: "Every fee, its amount each term and who pays it" },
  { key: "optional-fees", label: "Optional fees", hint: "Who takes each optional fee" },
  { key: "transport-prices", label: "Transport prices", hint: "Fare bands and which stop is in each" },
  { key: "uniform-prices", label: "Uniform prices", hint: "What the school sells, by item and size" },
];

/**
 * What Largest outstanding balances says when it has no rows. "Every balance is cleared" only when it is true: the old card said it, and told
 * the reader to tell the board, before anyone was billed and when the term's figures could not be read at all.
 */
export function balancesEmptyState(s: { failed: boolean; hasTerm: boolean; invoices: number | null }): { title: string; body: string } {
  if (s.failed) return { title: "Balances not shown", body: "This term's figures could not be read." };
  if (!s.hasTerm) return { title: "No current term", body: "Balances show here once the school has a current term." };
  if (s.invoices === 0) return { title: "No invoices yet", body: "Bill learners to see who owes what." };
  return { title: "Every balance is cleared", body: "Nothing outstanding this term. That is rare — worth telling the board." };
}

/** A report as the All reports library lists it. */
export interface ReportLink { path: string; title: string; group: string }

/** The finance reports for the Reports menu: the library's Finance group by title, without the Fees page itself. */
export function financeReports(entries: readonly ReportLink[], self = "admin/fees"): ReportLink[] {
  const seen = new Set<string>();
  return entries
    .filter((e) => e.group === "Finance" && e.path !== self && (seen.has(e.path) ? false : (seen.add(e.path), true)))
    .sort((a, b) => a.title.localeCompare(b.title));
}

/**
 * An amount as formatMoney writes it ("KSh 5,090,000") split into its currency and its figure, so a figure card can set the currency small
 * and keep the figure on one line; anything that does not start with a currency and a space is kept whole as the figure.
 */
export function splitMoney(text: string): { unit: string; figure: string } {
  const m = /^(\D+?)\s(-?\d.*)$/.exec(text);
  return m ? { unit: m[1]!, figure: m[2]! } : { unit: "", figure: text };
}
