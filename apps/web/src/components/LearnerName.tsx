/**
 * A learner's name in a list that opens what the list is about for them (their fees on a fee list): a button that looks like a link, with the
 * admission number or class under it as in a two-line Cell. A click or Enter on it never reaches a clickable row it sits in.
 */
export function LearnerName({ name, sub, onOpen, hint, small }: {
  name: string;
  sub?: string;
  onOpen: () => void;
  /** What opening does, for the tooltip and a screen reader: "See Akinyi's fees". */
  hint: string;
  /** The report tables' size (12.5px) instead of a console list's. */
  small?: boolean;
}) {
  return (
    <div className="min-w-0">
      <button
        type="button"
        onClick={(e) => { e.stopPropagation(); onOpen(); }}
        onKeyDown={(e) => e.stopPropagation()}
        title={hint}
        aria-label={hint}
        // a light dotted underline says the name opens something without making a column of names look like a page of links
        className={`block max-w-full truncate text-left font-medium text-forest underline decoration-[#9DB5A6] decoration-dotted underline-offset-[3px] hover:decoration-current hover:decoration-solid focus-visible:decoration-solid ${small ? "text-[12.5px]" : "text-body"}`}
      >
        {name}
      </button>
      {sub && <div className="mt-0.5 truncate font-mono text-[10.5px] text-ink-faint">{sub}</div>}
    </div>
  );
}

/** The tooltip of a learner's name on a fee list. */
export const feesHint = (name: string): string => `See ${name}'s fees`;
