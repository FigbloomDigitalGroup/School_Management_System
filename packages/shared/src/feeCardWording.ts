import { formatMoney } from "./fees";

/**
 * What a parent's fee card says, worked out from the child's current invoice (`ChildInfo`): the school has not billed anything, a balance
 * is owed, the invoice is paid up, or it is paid above its total. The card used to say "Cleared ... All KSh 0 paid" for a child nobody had
 * billed, and "Cleared" for a child who had paid too much; both were untrue.
 *
 * `balance` is what is still owed (never below 0), `billed` the invoice total (0 until the school bills), `credit` what was paid above
 * the total (0 when nothing was). Amounts are minor units.
 */
export interface FeeCardWording {
  /** The big line. */
  headline: string;
  /** The sentence under it. */
  detail: string;
  /** "owing" is the accent colour and offers to pay; "settled" is green; "pending" is grey (nothing to pay, nothing paid off). */
  tone: "owing" | "settled" | "pending";
}

export function feeCardWording(child: { billed: number; balance: number; credit?: number }, country: string): FeeCardWording {
  const money = (cents: number) => formatMoney(cents, country);
  const credit = child.credit ?? 0;
  if (child.balance > 0) {
    return { headline: money(child.balance), detail: `Of ${money(child.billed)} billed. Part payment is fine — many families pay across the term.`, tone: "owing" };
  }
  if (credit > 0) {
    return {
      headline: `${money(credit)} credit`,
      detail: `You have paid ${money(credit)} more than was billed this term. Ask the school office how the credit will be used.`,
      tone: "settled",
    };
  }
  if (child.billed <= 0) {
    return { headline: "Not billed yet", detail: "The school has not sent a fee bill for this term yet. It will show here once it does.", tone: "pending" };
  }
  return { headline: "Cleared", detail: `All ${money(child.billed)} paid. Nothing due until the next term.`, tone: "settled" };
}
