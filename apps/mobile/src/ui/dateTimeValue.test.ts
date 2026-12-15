import { describe, expect, it } from "vitest";
import { clampMoment, formatMoment, momentFromPicks, momentToDate, startingPoint } from "./dateTimeValue";

// Every moment is built from local parts, as the phone's dialogs hand them back, so these hold in any time zone.
const local = (y: number, mo: number, d: number, h = 0, mi = 0) => new Date(y, mo - 1, d, h, mi);
const iso = (y: number, mo: number, d: number, h = 0, mi = 0) => local(y, mo, d, h, mi).toISOString();

describe("momentToDate", () => {
  it("reads an ISO string, and is null for nothing or for text that is not a date", () => {
    expect(momentToDate(iso(2026, 11, 9, 8, 30))?.getTime()).toBe(local(2026, 11, 9, 8, 30).getTime());
    expect(momentToDate(null)).toBeNull();
    expect(momentToDate("")).toBeNull();
    expect(momentToDate("not a date")).toBeNull();
  });
});

describe("formatMoment", () => {
  const v = iso(2026, 11, 9, 8, 5);
  it("shows a date with its weekday, a 24-hour time, or both", () => {
    expect(formatMoment(v, "date")).toBe("Mon 9 Nov 2026");
    expect(formatMoment(v, "time")).toBe("08:05");
    expect(formatMoment(v, "datetime")).toBe("Mon 9 Nov 2026, 08:05");
  });

  it("is empty for no value or an unreadable one, instead of throwing", () => {
    expect(formatMoment(null, "date")).toBe("");
    expect(formatMoment("garbage", "datetime")).toBe("");
  });
});

describe("momentFromPicks", () => {
  const now = local(2026, 11, 5, 15, 0);

  it("date mode is the start of the picked day, whatever time the dialog carried", () => {
    expect(momentFromPicks("date", null, local(2026, 11, 12, 14, 45), null, now)).toBe(iso(2026, 11, 12, 0, 0));
  });

  it("time mode puts the picked time on the day of the current value", () => {
    expect(momentFromPicks("time", iso(2026, 11, 9, 8, 0), null, local(2001, 1, 1, 17, 20), now)).toBe(iso(2026, 11, 9, 17, 20));
  });

  it("time mode with no value yet uses today's date", () => {
    expect(momentFromPicks("time", null, null, local(2001, 1, 1, 17, 20), now)).toBe(iso(2026, 11, 5, 17, 20));
  });

  it("datetime mode is the picked day at the picked time", () => {
    expect(momentFromPicks("datetime", iso(2026, 1, 1, 1, 1), local(2026, 12, 24, 3, 3), local(2001, 1, 1, 9, 15), now)).toBe(iso(2026, 12, 24, 9, 15));
  });

  it("is null when a dialog's answer is missing", () => {
    expect(momentFromPicks("date", null, null, null, now)).toBeNull();
    expect(momentFromPicks("datetime", null, local(2026, 12, 24), null, now)).toBeNull();
    expect(momentFromPicks("time", null, null, null, now)).toBeNull();
  });
});

describe("clampMoment", () => {
  it("leaves a value inside the range alone", () => {
    const v = iso(2026, 11, 9, 8, 0);
    expect(clampMoment(v, "datetime", iso(2026, 11, 1), iso(2026, 11, 30))).toBe(v);
    expect(clampMoment(v, "datetime")).toBe(v);
  });

  it("moves a moment before the minimum up to it, and one after the maximum down to it", () => {
    expect(clampMoment(iso(2026, 11, 9, 9, 0), "datetime", iso(2026, 11, 9, 10, 0), null)).toBe(iso(2026, 11, 9, 10, 0));
    expect(clampMoment(iso(2026, 11, 9, 18, 0), "time", null, iso(2026, 11, 9, 17, 0))).toBe(iso(2026, 11, 9, 17, 0));
  });

  it("in date mode works by the day, so a minimum of 10:00 today still allows today", () => {
    const today = iso(2026, 11, 9, 0, 0);
    expect(clampMoment(today, "date", iso(2026, 11, 9, 10, 0), null)).toBe(today);
    expect(clampMoment(iso(2026, 11, 8), "date", iso(2026, 11, 9, 10, 0), null)).toBe(today);
    expect(clampMoment(iso(2026, 11, 11), "date", null, iso(2026, 11, 10, 23, 0))).toBe(iso(2026, 11, 10, 0, 0));
  });

  it("ignores a bound that is not a date", () => {
    const v = iso(2026, 11, 9, 8, 0);
    expect(clampMoment(v, "datetime", "nope", "")).toBe(v);
  });
});

describe("startingPoint", () => {
  const now = local(2026, 11, 5, 15, 0);
  it("is the value when there is one", () => {
    expect(startingPoint(iso(2026, 11, 9, 8, 0), "datetime", null, null, now).getTime()).toBe(local(2026, 11, 9, 8, 0).getTime());
  });

  it("is now when there is none, moved inside the range", () => {
    expect(startingPoint(null, "datetime", null, null, now).getTime()).toBe(now.getTime());
    expect(startingPoint(null, "datetime", iso(2026, 12, 1), null, now).getTime()).toBe(local(2026, 12, 1).getTime());
  });
});
