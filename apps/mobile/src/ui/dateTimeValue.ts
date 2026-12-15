/**
 * Pure helpers for DateTimeField, kept free of React Native imports so they can be unit-tested on their own.
 *
 * A field's value is an ISO instant (what `Date.toISOString()` gives), shown and picked on this phone's clock. The
 * conversions to and from the phone's local date and time reuse `lib/dateInput` (`splitDateTime`, `joinDateTime`) and
 * `fromLocalInput` from the shared package, so a time that does not exist (the hour a clock skips) is refused, not rolled over.
 */
import { fromLocalInput } from "@figbloom/shared";
import { joinDateTime, splitDateTime } from "../lib/dateInput";

export type DateTimeMode = "date" | "time" | "datetime";

const DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

const pad = (n: number) => String(n).padStart(2, "0");
const localDate = (d: Date) => `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
const localTime = (d: Date) => `${pad(d.getHours())}:${pad(d.getMinutes())}`;
const startOfDayMs = (ms: number) => { const d = new Date(ms); return new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime(); };

/** The instant an ISO string names, or null for nothing or for text that is not a date. */
export function momentToDate(iso: string | null | undefined): Date | null {
  if (!iso) return null;
  const ms = Date.parse(iso);
  return Number.isNaN(ms) ? null : new Date(ms);
}

/**
 * What a field shows for a value, on this phone's clock and in a fixed English layout (not the phone's locale, so a
 * screen looks the same everywhere and tests do not depend on the machine): "Mon 9 Nov 2026", "08:30", or
 * "Mon 9 Nov 2026, 08:30" (24-hour, as the picker is). "" for no value.
 */
export function formatMoment(iso: string | null, mode: DateTimeMode): string {
  if (!momentToDate(iso)) return "";
  const { date, time } = splitDateTime(iso);
  const [y = 0, m = 1, d = 1] = date.split("-").map(Number);
  const day = `${DAYS[new Date(y, m - 1, d).getDay()]} ${d} ${MONTHS[m - 1]} ${y}`;
  return mode === "date" ? day : mode === "time" ? time : `${day}, ${time}`;
}

/**
 * The value after a person has picked in the native dialogs. `date` and `time` are what the date and the time dialogs
 * handed back (only their local year-month-day and hour-minute are read; null when that dialog was not shown).
 * - date mode: the start of the picked day.
 * - time mode: the picked time on the day of `current`, or on today's date when there is no value yet.
 * - datetime mode: the picked day at the picked time.
 * Null when that moment does not exist on this phone's clock.
 */
export function momentFromPicks(mode: DateTimeMode, current: string | null, date: Date | null, time: Date | null, now: Date = new Date()): string | null {
  const currentDate = momentToDate(current) ? splitDateTime(current).date : "";
  const day = mode === "time" ? currentDate || localDate(now) : date ? localDate(date) : "";
  const clock = mode === "date" ? "00:00" : time ? localTime(time) : "";
  if (!day || !clock) return null;
  const joined = joinDateTime(day, clock);
  return joined ? fromLocalInput(joined) : null;
}

/**
 * A pick moved inside the allowed range. In date mode the range is by day (a value is the start of a day, so a `min` of
 * "today at 10:00" still allows today); in the other modes it is by moment. A bound that is not a date is ignored.
 */
export function clampMoment(iso: string, mode: DateTimeMode, min?: string | null, max?: string | null): string {
  const bound = (v: string | null | undefined): number | null => {
    const at = momentToDate(v);
    return at ? (mode === "date" ? startOfDayMs(at.getTime()) : at.getTime()) : null;
  };
  let ms = Date.parse(iso);
  const lo = bound(min);
  const hi = bound(max);
  if (lo !== null && ms < lo) ms = lo;
  if (hi !== null && ms > hi) ms = hi;
  return new Date(ms).toISOString();
}

/** Where the native dialog opens: on the value, or, with none, on now moved inside the range. */
export function startingPoint(value: string | null, mode: DateTimeMode, min: string | null | undefined, max: string | null | undefined, now: Date = new Date()): Date {
  return momentToDate(value) ?? new Date(clampMoment(now.toISOString(), mode, min, max));
}
