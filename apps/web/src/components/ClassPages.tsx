import { classNeighbours, type ClassPage } from "../lib/classPages";
import { Button } from "./ui/Button";

/**
 * A list of learners a class at a time: a button per class (with how many learners it has) above the list, and "All classes" first unless
 * the screen always shows one class. The class shown is the pressed one. Pair it with ClassStep under the list to go from class to class.
 */
export function ClassPages({ pages, value, onChange, total, allLabel = "All classes", showAll = true, label = "Classes" }: {
  pages: readonly ClassPage[];
  /** The class shown (a page key), or null for all classes. */
  value: string | null;
  onChange: (key: string | null) => void;
  /** How many rows the whole list has, beside "All classes". */
  total?: number;
  allLabel?: string;
  /** False on a screen that always shows one class. */
  showAll?: boolean;
  /** What the buttons are, for a screen reader. */
  label?: string;
}) {
  if (pages.length === 0) return null;
  return (
    <div role="group" aria-label={label} className="flex flex-wrap items-center gap-1.5">
      {showAll && <Page text={allLabel} count={total} pressed={value === null} onClick={() => onChange(null)} />}
      {pages.map((p) => <Page key={p.key} text={p.label} count={p.count} pressed={value === p.key} onClick={() => onChange(p.key)} />)}
    </div>
  );
}

function Page({ text, count, pressed, onClick }: { text: string; count?: number; pressed: boolean; onClick: () => void }) {
  return (
    <button
      type="button"
      aria-pressed={pressed}
      onClick={onClick}
      className={`inline-flex items-center gap-1.5 rounded-full border px-3 py-1 text-[12.5px] transition-colors ${pressed ? "border-[#17402A] bg-[#17402A] font-semibold text-white" : "border-[#D3DAD5] bg-white hover:bg-page"}`}
    >
      <span>{text}</span>
      {count !== undefined && <span className={`font-mono text-[11px] ${pressed ? "text-white/80" : "text-ink-faint"}`}>{count.toLocaleString("en-US")}</span>}
    </button>
  );
}

/** Under a list shown a class at a time: the class before and the class after, and where this one is ("Class 3 of 12"). Nothing on all classes. */
export function ClassStep({ pages, value, onChange }: { pages: readonly ClassPage[]; value: string | null; onChange: (key: string) => void }) {
  const { at, previous, next } = classNeighbours(pages, value);
  if (at < 0 || pages.length < 2) return null;
  return (
    <nav aria-label="Other classes" className="flex flex-wrap items-center justify-between gap-2">
      {previous ? <Button onClick={() => onChange(previous.key)}>← {previous.label}</Button> : <span />}
      <span className="text-[12px] text-ink-muted">Class {(at + 1).toLocaleString("en-US")} of {pages.length.toLocaleString("en-US")}</span>
      {next ? <Button onClick={() => onChange(next.key)}>{next.label} →</Button> : <span />}
    </nav>
  );
}
