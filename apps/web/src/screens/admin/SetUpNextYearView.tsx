import { CLASS_NAME_MAX, yearLabel, type NewClassProposal, type NextYearRow, type NextYearTarget } from "@figbloom/shared";

/** The words under the title of the "Set up next year" window: what it does, and what it leaves alone. */
export const NEXT_YEAR_BLURB =
  "Makes next year's classes now so you can move learners into them. Nothing changes for this year. Teachers, subjects and timetables are not copied.";

/**
 * The short label on a class proposed for the SAME year-group as the class it is made from (the others carry none). "New intake": no year-group
 * below this one is taught here, so this is where new learners join (Form 1, PP1). "For learners who repeat": the learners come from the year-group
 * below, and this class is for the ones who stay in their year-group.
 */
export const NEXT_YEAR_INTAKE_LABEL = "New intake";
export const NEXT_YEAR_REPEAT_LABEL = "For learners who repeat";
export const nextYearPurposeLabel = (purpose: NewClassProposal["purpose"]): string | null =>
  purpose === "intake" ? NEXT_YEAR_INTAKE_LABEL : purpose === "repeat" ? NEXT_YEAR_REPEAT_LABEL : null;

/** What to do once the classes exist (said in the window after Apply, and nowhere before). */
export const NEXT_YEAR_NEXT_STEPS = "Next: open each class and press Promote. Start next year's term when everyone has moved.";

/**
 * The setup checklist's "Roll learners forward" panel on the API build. A class there belongs to one academic year, an administrator promotes it
 * (a class teacher cannot), and a learner who repeats is moved to the next year's class at the same level or left in the class: so it names the real
 * steps, in order, and not "who repeats".
 */
export const ROLL_FORWARD_NOTE_API =
  "There's no blanket \"bump everyone\". Under Classes, press Set up next year to make next year's classes, then open each class and press Promote to "
  + "move its learners up or take them off the roll. Start next year's term when everyone has moved.";

/** One row of the window: the proposal, the name as it stands now, and whether it is ticked. */
export interface NextYearViewRow { row: NextYearRow; name: string; checked: boolean; problem: string | null }

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];

/** "2027-01-01" as "1 January 2027", without a Date (no time zone can move it). */
export function plainDate(iso: string): string {
  const [y, m, d] = iso.split("-").map(Number);
  return `${d} ${MONTHS[(m ?? 1) - 1] ?? ""} ${y}`;
}

/**
 * The body of the "Set up next year" window (SetUpNextYear). It only draws: the plan, the edited names and ticks, and what Apply sends are the
 * parent's. A class that is already made is shown and cannot be ticked; a class with no class above is listed greyed with the reason.
 */
export function SetUpNextYearView({ currentLabel, target, madeCount, rows, disabled, onName, onTick }: {
  /** The current academic year's label, or null while no year is current (then there is no next year to set up). */
  currentLabel: string | null;
  target: NextYearTarget | null;
  madeCount: number;
  rows: NextYearViewRow[];
  disabled?: boolean;
  /** `key` is the row's `NextYearRow.key`: a class can have two rows (the year-group above, and the same one again). */
  onName: (key: string, name: string) => void;
  onTick: (key: string, checked: boolean) => void;
}) {
  if (!currentLabel || !target) {
    return (
      <p role="note" className="rounded-lg border border-line-soft bg-sunken px-3 py-2.5 text-[12.5px] text-ink-muted">
        This school has no current academic year yet, so there is no next year to set up. Start a term under School settings first.
      </p>
    );
  }
  const toMake = rows.filter((r) => r.row.kind === "new" && r.checked).length;
  const already = rows.filter((r) => r.row.kind === "already").length;
  const graduating = rows.filter((r) => r.row.kind === "graduating").length;
  const anyNew = rows.some((r) => r.row.kind === "new");

  return (
    <div className="grid gap-3">
      <p className="rounded-lg bg-sunken px-3 py-2.5 text-[12.5px] text-ink-muted">
        {target.yearId === null ? (
          <>
            Next year is <strong className="text-ink">{target.label}</strong>. It will be made now, from {plainDate(target.startsOn)} to {plainDate(target.endsOn)}.
            It does not become the current year: {currentLabel} stays current.
          </>
        ) : (
          <>
            Next year is <strong className="text-ink">{target.label}</strong>, which this school already has ({madeCount} class{madeCount === 1 ? "" : "es"} in it).
            It is not made the current year: {currentLabel} stays current.
          </>
        )}
      </p>

      {rows.length === 0 ? (
        <p role="note" className="rounded-lg border border-line-soft px-3 py-2.5 text-[12.5px] text-ink-muted">
          {currentLabel} has no classes yet, so there is nothing to carry forward. Add this year&apos;s classes first.
        </p>
      ) : (
        <>
          {!anyNew && (
            <p role="note" className="rounded-lg border border-line-soft px-3 py-2.5 text-[12.5px] text-ink-muted">
              Nothing is left to make for {target.label}: every class below that can have one already does.
            </p>
          )}
          <div className="flex flex-wrap items-center gap-4 text-[12px] text-ink-muted">
            <span><strong className="text-ink">{toMake}</strong> to make</span>
            <span><strong className="text-ink">{already}</strong> already made</span>
            <span><strong className="text-ink">{graduating}</strong> with no class above</span>
          </div>
          <div className="max-h-[360px] overflow-auto rounded-lg border border-line-soft">
            <table className="w-full min-w-[560px] text-left text-[13px]">
              <thead>
                <tr className="border-b border-line-soft text-[11.5px] text-ink-muted">
                  <th scope="col" className="w-9 px-3 py-2"><span className="sr-only">Make</span></th>
                  <th scope="col" className="px-2 py-2 font-semibold">{currentLabel}</th>
                  <th scope="col" className="px-2 py-2 font-semibold">{target.label}</th>
                  <th scope="col" className="px-2 py-2 font-semibold">Year</th>
                  <th scope="col" className="px-2 py-2 font-semibold">Stream</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((r) => <NextYearTableRow key={r.row.key} r={r} disabled={disabled} onName={onName} onTick={onTick} />)}
              </tbody>
            </table>
          </div>
        </>
      )}
    </div>
  );
}

function NextYearTableRow({ r, disabled, onName, onTick }: {
  r: NextYearViewRow; disabled?: boolean; onName: (key: string, name: string) => void; onTick: (key: string, checked: boolean) => void;
}) {
  const row = r.row;
  if (row.kind === "graduating") {
    return (
      <tr data-kind="graduating" className="border-b border-line-soft text-ink-faint last:border-0">
        <td className="px-3 py-2"><input type="checkbox" disabled checked={false} readOnly aria-label={`${row.sourceName}: no class above`} /></td>
        <td className="px-2 py-2">{row.sourceName}</td>
        <td className="px-2 py-2 italic">
          {row.reason === "top" ? "Graduating, no class above" : `No class above here: ${row.aboveLabel} is not taught at this school`}
        </td>
        <td className="px-2 py-2">—</td>
        <td className="px-2 py-2">—</td>
      </tr>
    );
  }
  if (row.kind === "already") {
    return (
      <tr data-kind="already" className="border-b border-line-soft text-ink-faint last:border-0">
        <td className="px-3 py-2"><input type="checkbox" disabled checked={false} readOnly aria-label={`${row.sourceName}: already made`} /></td>
        <td className="px-2 py-2">{row.sourceName}</td>
        <td className="px-2 py-2">
          {row.name} <span className="ml-1.5 rounded-full border border-line-soft px-2 py-0.5 text-[11px]">Already made</span>
        </td>
        <td className="px-2 py-2 font-mono text-[12px]">{yearLabel(row.level, row.formLevel)}</td>
        <td className="px-2 py-2">{row.stream ?? "—"}</td>
      </tr>
    );
  }
  // The year-group above is the plain case; a class made for the SAME year-group says why, and is named for a screen reader by that.
  const purposeLabel = nextYearPurposeLabel(row.purpose);
  return (
    <tr data-kind="new" data-purpose={row.purpose} className="border-b border-line-soft align-top last:border-0">
      <td className="px-3 py-2">
        <input
          type="checkbox"
          checked={r.checked}
          disabled={disabled}
          onChange={(e) => onTick(row.key, e.target.checked)}
          aria-label={purposeLabel ? `${purposeLabel}: make a class like ${row.sourceName}` : `Make next year's class for ${row.sourceName}`}
          style={{ accentColor: "#17402A" }}
        />
      </td>
      <td className="px-2 py-2">{row.sourceName}</td>
      <td className="px-2 py-1.5">
        <input
          value={r.name}
          disabled={disabled || !r.checked}
          maxLength={CLASS_NAME_MAX}
          onChange={(e) => onName(row.key, e.target.value)}
          aria-label={purposeLabel ? `${purposeLabel}: name of the class like ${row.sourceName}` : `Name of next year's class for ${row.sourceName}`}
          aria-invalid={r.problem ? true : undefined}
          className="w-full rounded-md border border-[#D3DAD5] px-2.5 py-1.5 text-[13px] outline-none disabled:bg-sunken disabled:text-ink-faint"
        />
        {purposeLabel && <span data-testid="purpose" className="mt-1 inline-block rounded-full border border-line-soft px-2 py-0.5 text-[11px] text-ink-muted">{purposeLabel}</span>}
        {r.problem && <span role="alert" className="mt-1 block text-[11.5px] text-warn-ink">{r.problem}</span>}
      </td>
      <td className="px-2 py-2 font-mono text-[12px]">{yearLabel(row.level, row.formLevel)}</td>
      <td className="px-2 py-2">{row.stream ?? "—"}</td>
    </tr>
  );
}

/** What the window says once the classes are made. */
export function SetUpNextYearDone({ label, made, yearMade }: { label: string; made: number; yearMade: boolean }) {
  return (
    <div className="grid gap-2 text-[13px]">
      <p>
        <strong>{label}</strong>: {made} class{made === 1 ? "" : "es"} made{yearMade ? `, and the year ${label} was made` : ""}. {label} is not the current year, and no learner, teacher or timetable was changed.
      </p>
      <p className="text-ink-muted">{NEXT_YEAR_NEXT_STEPS}</p>
    </div>
  );
}
