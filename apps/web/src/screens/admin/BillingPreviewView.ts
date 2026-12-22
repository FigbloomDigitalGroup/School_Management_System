import type { ApiBillingPreview } from "@figbloom/shared";

/**
 * The logic of the Bill-a-term window on the API build (FeeCollection.tsx), free of React so it can be tested on its own. Every amount here
 * is the server's: `GET /terms/{termId}/billing-preview` runs the same planner the billing run uses, so the window only orders, labels
 * and words what the server says. Nothing is worked out from fee items or learners in the browser. Amounts are minor units (cents).
 */

export interface PreviewFeeRow {
  feeId: string;
  name: string;
  learners: number;
  totalMinor: number;
}

/** One heading of the school's fee sheet with what billing would charge under it, and its fees. */
export interface PreviewSection {
  key: string;
  title: string;
  /** Null (and the total too) only for a heading the server's by-heading list did not carry: its fees are shown, no figure is invented for it. */
  learners: number | null;
  totalMinor: number | null;
  fees: PreviewFeeRow[];
}

export interface PreviewProblem { code: string; message: string; count: number }

export type PreviewState =
  /** The server could not price something: the run would be refused, so billing is blocked. */
  | "problems"
  /** Nobody would get an invoice. */
  | "nothing"
  /** At least one invoice would be created. */
  | "ready";

export interface PreviewView {
  state: PreviewState;
  wouldCreate: number;
  alreadyBilled: number;
  nothingToBill: number;
  totalMinor: number;
  newComers: number;
  /** The waiting uniform orders the run would bill, inside `totalMinor` (migration 191). */
  uniform: { learners: number; orders: number; totalMinor: number };
  sections: PreviewSection[];
  problems: PreviewProblem[];
  /** Whether the Bill button may be pressed. */
  canBill: boolean;
  /** Why it may not, in the office's words; null when it may. */
  blockedReason: string | null;
}

const OTHER = "Other";

/** A heading's order key: the school's order, the null heading (Other) last. */
const orderOf = (categoryId: string | null, order: number) => (categoryId === null ? Number.POSITIVE_INFINITY : order);

const byHeading = (a: { categoryId: string | null; order: number; title: string }, b: { categoryId: string | null; order: number; title: string }) => {
  const x = orderOf(a.categoryId, a.order);
  const y = orderOf(b.categoryId, b.order);
  return x === y ? a.title.localeCompare(b.title) : x < y ? -1 : 1;
};

/**
 * The preview as the window shows it: totals per heading in the school's order (Other last), each with its fees (by name), and the state
 * that decides what the Bill button does. Headings are matched to their fees by the heading's id as the server sends it.
 */
export function previewView(preview: ApiBillingPreview): PreviewView {
  const sections = new Map<string, PreviewSection & { categoryId: string | null; order: number }>();
  const keyOf = (categoryId: string | null) => categoryId ?? "other";

  for (const c of preview.by_category) {
    sections.set(keyOf(c.category_id), {
      key: keyOf(c.category_id), title: c.category_name ?? OTHER, learners: c.learners, totalMinor: c.total_minor, fees: [],
      categoryId: c.category_id, order: c.category_order,
    });
  }
  for (const f of preview.by_fee) {
    const key = keyOf(f.category_id);
    // a fee whose heading the by-heading list does not carry: kept visible under its own heading rather than dropped
    const section = sections.get(key) ?? {
      key, title: f.category_name ?? OTHER, learners: null, totalMinor: null, fees: [], categoryId: f.category_id, order: f.category_order,
    };
    section.fees.push({ feeId: f.fee_id, name: f.name, learners: f.learners, totalMinor: f.total_minor });
    sections.set(key, section);
  }

  const ordered = [...sections.values()]
    .sort(byHeading)
    .map((s): PreviewSection => ({
      key: s.key, title: s.title, learners: s.learners, totalMinor: s.totalMinor,
      fees: [...s.fees].sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()) || a.feeId.localeCompare(b.feeId)),
    }));

  const problems = preview.problems.map((p) => ({ code: p.code, message: p.message, count: p.count }));
  const state: PreviewState = problems.length > 0 ? "problems" : preview.would_create === 0 ? "nothing" : "ready";
  return {
    state,
    wouldCreate: preview.would_create,
    alreadyBilled: preview.already_billed,
    nothingToBill: preview.nothing_to_bill,
    totalMinor: preview.total_minor,
    newComers: preview.new_comers_charged,
    uniform: { learners: preview.uniform.learners, orders: preview.uniform.orders, totalMinor: preview.uniform.total_minor },
    sections: ordered,
    problems,
    canBill: state === "ready",
    blockedReason: state === "problems" ? problemsReason(problems) : null,
  };
}

const plural = (n: number, one: string, many: string) => `${n.toLocaleString()} ${n === 1 ? one : many}`;

/** Why billing is blocked when the server found something it cannot price. The server also refuses the run, so this is not only advice. */
export function problemsReason(problems: readonly PreviewProblem[]): string {
  const count = problems.length;
  return `${plural(count, "problem has", "problems have")} to be fixed first. Billing stays off until they are, because the server refuses to bill a term it cannot price in full.`;
}

/** The invoices line: how many learners will be billed. */
export function willBillLine(wouldCreate: number): string {
  return `${plural(wouldCreate, "learner", "learners")} will be billed`;
}

/** The new comers line, or null when no new comer is charged. */
export function newComersLine(newComers: number): string | null {
  if (newComers <= 0) return null;
  return `${plural(newComers, "new comer", "new comers")} will be charged one-off fees. Their new admission tick is cleared once billed.`;
}

/** The uniform line, or null when no uniform is waiting for a learner this run bills. */
export function uniformLine(uniform: PreviewView["uniform"], money: (cents: number) => string): string | null {
  if (uniform.orders <= 0) return null;
  return `${plural(uniform.learners, "learner has", "learners have")} uniform on order (${plural(uniform.orders, "item line", "item lines")}, ${money(uniform.totalMinor)}). It is added to their invoice and is inside the total above.`;
}

/** What to do about a uniform order that stops the run, or null for any other problem. */
export function uniformProblemHint(code: string): string | null {
  if (code === "uniform_item_inactive") return "Cancel or change the order under Uniform orders on the Fees page, or switch the item back on under Uniform prices.";
  if (code === "uniform_item_not_for_learner") return "Change or cancel the order under Uniform orders on the Fees page: the item is not sold to the learner's year group.";
  if (code === "uniform_order_too_large") return "Lower the quantity under Uniform orders on the Fees page.";
  return null;
}

/** The already-billed line, or null when there are none. */
export function alreadyBilledLine(alreadyBilled: number): string | null {
  if (alreadyBilled <= 0) return null;
  return `${alreadyBilled.toLocaleString()} already ${alreadyBilled === 1 ? "has an invoice" : "have an invoice"} for this term and ${alreadyBilled === 1 ? "is" : "are"} left as ${alreadyBilled === 1 ? "it is" : "they are"}.`;
}

/** The nothing-to-bill line: learners with no invoice for whom no fee applies. Null when there are none. */
export function nothingToBillLine(nothingToBill: number): string | null {
  if (nothingToBill <= 0) return null;
  return `${nothingToBill.toLocaleString()} ${nothingToBill === 1 ? "has" : "have"} no fee that applies to them, so ${nothingToBill === 1 ? "gets" : "get"} no invoice.`;
}

/** What to say when nobody would get an invoice (state "nothing"). */
export function nothingMessage(view: Pick<PreviewView, "alreadyBilled" | "nothingToBill">): string {
  if (view.alreadyBilled > 0 && view.nothingToBill === 0) return "Everyone already has an invoice for this term, so there is nothing to bill.";
  return "There is nothing to bill: no fee applies to the learners who have no invoice yet. Check the Fee structure has an amount for this term, and who has opted in to optional fees.";
}

/** The Bill button's words. */
export function billButtonLabel(wouldCreate: number, saving: boolean): string {
  return saving ? "Creating…" : `Create ${wouldCreate.toLocaleString()} invoice${wouldCreate === 1 ? "" : "s"}`;
}
