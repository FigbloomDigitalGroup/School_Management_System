import type { GradingSchemeId, ReportCardOptions } from "@figbloom/shared";
import { TextField } from "../../components/ui/Field";

/**
 * The options under "Exams that count" on the Report cards screen: position, attendance, fees, clubs and achievements, and the next-term date.
 * Presentation only (the screen holds the state), so it can be rendered on its own in tests.
 *
 * On the API build clubs and achievements are not offered (`showActivities` false: the API refuses it), and attendance and fees are offered
 * only to someone who may read them, because the API then refuses a card that carries a figure its maker cannot read.
 */
export function ReportCardOptionsView({
  options, onChange, scheme, showActivities, attendanceAllowed, feesAllowed,
}: {
  options: ReportCardOptions;
  onChange: (next: ReportCardOptions) => void;
  scheme: GradingSchemeId;
  /** Offer "Clubs and achievements". */
  showActivities: boolean;
  /** False: the caller cannot read attendance, so the box is off and says why. */
  attendanceAllowed: boolean;
  /** False: the caller cannot read fees, so the box is off and says why. */
  feesAllowed: boolean;
}) {
  const boxes = ([
    ["showPosition", "Position in class", true, ""],
    ["showAttendance", "Attendance", attendanceAllowed, "Needs Attendance access, which your account does not have."],
    ["showFees", "Fee balance", feesAllowed, "Needs Finance access, which your account does not have."],
    ...(showActivities ? [["showActivities", "Clubs and achievements", true, ""] as const] : []),
  ] as const);
  return (
    <>
      <div className="mt-3 flex flex-wrap items-end gap-x-5 gap-y-2">
        {boxes.map(([key, label, allowed, why]) => (
          <div key={key}>
            <label className="flex items-center gap-2 text-[13px]">
              <input
                type="checkbox"
                style={{ accentColor: "#17402A" }}
                checked={allowed && options[key]}
                disabled={!allowed}
                aria-describedby={allowed ? undefined : `rc-opt-${key}-why`}
                onChange={(e) => onChange({ ...options, [key]: e.target.checked })}
              />
              {label}
            </label>
            {!allowed && <p id={`rc-opt-${key}-why`} className="ml-6 max-w-[220px] text-[11.5px] leading-snug text-ink-faint">{why}</p>}
          </div>
        ))}
        <div className="w-[190px] max-w-full">
          <TextField
            id="rc-next-term"
            label="Next term begins (optional)"
            type="date"
            value={options.nextTermBegins ?? ""}
            onChange={(e) => onChange({ ...options, nextTermBegins: e.target.value || null })}
          />
        </div>
      </div>
      {scheme === "cbc" && options.showPosition && (
        <p className="mt-2 text-[11.5px] text-warn-ink">CBC report cards usually leave out position. It's on for this class.</p>
      )}
    </>
  );
}
