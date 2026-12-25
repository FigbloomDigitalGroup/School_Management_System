/**
 * One flat glyph set. Deliberately typographic rather than illustrated — the
 * console is dense and pictorial icons add noise at 14px.
 *
 * Every name a sidebar menu uses has a glyph of its own, and no two entries of one menu share one (Icon.test.ts): collapsed to icons,
 * the glyph is all a person has to tell the pages apart. Where a character has an emoji form (U+FE0E asks for the plain one), the
 * text form is asked for, so it is drawn in the sidebar's colour and not as a coloured picture.
 */
export const GLYPH: Readonly<Record<string, string>> = {
  table: "\u25A4", pulse: "\u2665\uFE0E", gauge: "\u2299", flag: "\u2691", cycle: "\u25CD",
  receipt: "\u25A6", mask: "\u25D0", gear: "\u2699", home: "\u25C8", people: "\u25CE",
  grid: "\u2593", megaphone: "\u25C9", chart: "\u259F", check: "\u2713", clock: "\u25F7",
  chat: "\u25CB", pencil: "\u270E", bell: "\u2726", back: "\u2039", forward: "\u203A",
  warn: "!", tick: "\u2713", search: "\u2315", close: "\u2715", signout: "\u23FB",
  text: "A", book: "▥", trophy: "★", box: "▣", help: "?", external: "↗",
  // One for each kind of page that used to borrow another's: invitations, approvals, behaviour, subjects, courses, exam papers, report
  // cards, the Bloom study helper, the visitor log, the sick bay, buses, school reports, access, HR, the account, messages and expenses.
  invite: "\u2295", approve: "\u2611\uFE0E", behaviour: "\u2696\uFE0E", subjects: "\u2630", courses: "\u25A7",
  papers: "\u25AF", reportcard: "\u25A9", bloom: "\u273F", visitors: "\u21E5", medical: "\u271A",
  bus: "\u25B7", reports: "\u25EB", access: "\u26BF", hr: "\u265F\uFE0E", account: "\u263A\uFE0E",
  messages: "\u2709\uFE0E", expenses: "\u00A4",
};

export function Icon({ name, size = 14 }: { name: string; size?: number }) {
  return (
    <span aria-hidden style={{ fontSize: size, lineHeight: 1, width: size + 4, textAlign: "center", display: "inline-block" }}>
      {GLYPH[name] ?? "\u25A1"}
    </span>
  );
}
