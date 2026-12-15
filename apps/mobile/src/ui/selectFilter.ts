/** Pure helpers for SearchableSelect, kept free of React Native imports so they can be unit-tested on their own. */

export interface SelectOption {
  value: string;
  label: string;
  /** A second line under the label, and searched too: a class's teacher, a learner's admission number. */
  hint?: string;
}

/**
 * Text as it is compared when searching: lower case, with accents taken off ("José" and "jose" are the same word, as
 * are "Zoë" and "ZOE") and the ends trimmed. Names in a school are typed on phone keyboards that often lack the accent.
 */
export function fold(text: string): string {
  return text.normalize("NFD").replace(/[̀-ͯ]/g, "").toLowerCase().trim();
}

/**
 * The options that match what was typed, in their original order. Every word typed has to be found, in any order,
 * somewhere in the label or the hint ("4b mwangi" finds the class "4B" with the hint "Ms Mwangi"). Nothing typed means all of them.
 */
export function filterOptions<T extends { label: string; hint?: string }>(options: readonly T[], query: string): T[] {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (words.length === 0) return [...options];
  return options.filter((o) => {
    const text = fold(`${o.label} ${o.hint ?? ""}`);
    return words.every((w) => text.includes(w));
  });
}
