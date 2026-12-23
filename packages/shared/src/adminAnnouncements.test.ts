import { describe, expect, it } from "vitest";

import {
  activeChannels, announcementAudience, announcementReach, announcementSmsPhones, AUDIENCE_CHOICES, CHANNEL_OPTIONS, DEFAULT_CHANNELS,
  RECIPIENT_OPTIONS, channelNote, smsComposerSummary, smsCostCents, smsSendPlan, type AnnouncementsData,
} from "./adminAnnouncements";

describe("who a choice reaches", () => {
  // The headcounts of a small school: 10 accounts (3 parents, 2 learners with their own login, 2 teachers, 5 staff); Grade 1 East and
  // Grade 1 West share a year group, Form 2A is another (Grade 1 and Form 1 are both form_level 1, so keys carry the level).
  const data: AnnouncementsData = {
    classes: [],
    byRole: { everyone: 10, parents: 3, students: 2, teachers: 2, staff: 5 },
    reachByClass: new Map([
      ["c1", { guardians: 2, students: 1, both: 3 }],
      ["c2", { guardians: 1, students: 0, both: 1 }],
      ["c3", { guardians: 1, students: 1, both: 2 }],
    ]),
    reachByYear: new Map([
      ["primary:1", { guardians: 2, students: 1, both: 3 }],
      ["secondary:2", { guardians: 1, students: 1, both: 2 }],
    ]),
    years: [
      { key: "primary:1", level: "primary", year: 1 },
      { key: "secondary:2", level: "secondary", year: 2 },
    ],
    recent: [],
  };

  it("is the school's accounts for the school-wide choices", () => {
    expect(announcementReach(data, "whole_school", "both", "", "")).toBe(10);
    expect(announcementReach(data, "parents", "both", "", "")).toBe(3);
    expect(announcementReach(data, "students", "both", "", "")).toBe(2);
    expect(announcementReach(data, "teachers", "both", "", "")).toBe(2);
    expect(announcementReach(data, "staff", "both", "", "")).toBe(5);
  });

  it("is a class's or year group's parents, learners or both, as chosen", () => {
    expect(announcementReach(data, "class", "guardians", "", "c1")).toBe(2);
    expect(announcementReach(data, "class", "students", "", "c1")).toBe(1);
    expect(announcementReach(data, "class", "both", "", "c1")).toBe(3);
    expect(announcementReach(data, "year", "both", "primary:1", "")).toBe(3);
  });

  it("is nobody for a class or year group it does not know", () => {
    expect(announcementReach(data, "class", "both", "", "nope")).toBe(0);
    expect(announcementReach(data, "year", "both", "", "")).toBe(0);
  });
});

describe("the audience a choice stores", () => {
  const year = { key: "primary:1", level: "primary" as const, year: 1 };
  it("is the school, one role, or the staff roles for the school-wide choices", () => {
    expect(announcementAudience("whole_school", "both", null, "")).toEqual({ kind: "whole_school" });
    expect(announcementAudience("parents", "both", null, "")).toEqual({ kind: "role", role: "parent" });
    expect(announcementAudience("students", "both", null, "")).toEqual({ kind: "role", role: "student" });
    expect(announcementAudience("teachers", "both", null, "")).toEqual({ kind: "role", role: "teacher" });
    expect(announcementAudience("staff", "both", null, "")).toEqual({ kind: "roles", roles: ["school_admin", "teacher", "driver", "staff"] });
  });
  it("is a class, or a year group in its level, with who in it gets it", () => {
    expect(announcementAudience("class", "guardians", null, "c1")).toEqual({ kind: "class", class_id: "c1", recipients: "guardians" });
    expect(announcementAudience("year", "students", year, "")).toEqual({ kind: "form_level", form_level: 1, level: "primary", recipients: "students" });
  });
  it("falls back to year 1 when a school has no year groups yet", () => {
    expect(announcementAudience("year", "both", null, "")).toEqual({ kind: "form_level", form_level: 1, recipients: "both" });
  });
});

describe("how many phones a text reaches", () => {
  const data: AnnouncementsData = {
    classes: [],
    byRole: { everyone: 10, parents: 3, students: 2, teachers: 2, staff: 5 },
    reachByClass: new Map(),
    reachByYear: new Map(),
    years: [],
    recent: [],
    sms: { wholeSchool: 40, byClass: new Map([["c1", 12]]), byYear: new Map([["primary:1", 25]]) },
  };

  it("is the guardians' phones: the whole school and all parents are the same number, a class and a year group their own", () => {
    expect(announcementSmsPhones(data, "whole_school", "", "")).toBe(40);
    expect(announcementSmsPhones(data, "parents", "", "")).toBe(40);
    expect(announcementSmsPhones(data, "class", "", "c1")).toBe(12);
    expect(announcementSmsPhones(data, "year", "primary:1", "")).toBe(25);
  });
  it("is nobody for staff, teachers and learners, who are never texted, and for a class or year group with no phones", () => {
    expect(announcementSmsPhones(data, "teachers", "", "")).toBe(0);
    expect(announcementSmsPhones(data, "staff", "", "")).toBe(0);
    expect(announcementSmsPhones(data, "students", "", "")).toBe(0);
    expect(announcementSmsPhones(data, "class", "", "c-unknown")).toBe(0);
    expect(announcementSmsPhones(data, "year", "secondary:2", "")).toBe(0);
  });
  it("is unknown, not zero, when the server did not say", () => {
    expect(announcementSmsPhones({ ...data, sms: null }, "whole_school", "", "")).toBeNull();
    const { sms: _sms, ...without } = data;
    expect(announcementSmsPhones(without, "class", "", "c1")).toBeNull();
  });
});

describe("what a text comes to against the school's texts left", () => {
  it("texts everybody when the school has enough left", () => {
    expect(smsSendPlan(40, 1000)).toEqual({ texts: 40, skipped: 0, short: false });
    expect(smsSendPlan(40, 40)).toEqual({ texts: 40, skipped: 0, short: false });
    expect(smsSendPlan(0, 0)).toEqual({ texts: 0, skipped: 0, short: false });
  });
  it("texts only the first M phones when M is all that is left", () => {
    expect(smsSendPlan(40, 15)).toEqual({ texts: 15, skipped: 25, short: true });
    expect(smsSendPlan(40, 0)).toEqual({ texts: 0, skipped: 40, short: true });
    expect(smsSendPlan(40, -3)).toEqual({ texts: 0, skipped: 40, short: true });
  });
});

describe("what the composer says before a text goes out", () => {
  const status = (remaining: number, monthly_limit = 1000) => ({ remaining, monthly_limit });

  it("says how many phones and how many texts are left, with no warning when it fits", () => {
    expect(smsComposerSummary(412, status(880))).toEqual({
      headline: "Texts 412 phones · the school has 880 texts left this month", warning: null, note: null, texts: 412,
    });
    expect(smsComposerSummary(1, status(1)).headline).toBe("Texts 1 phone · the school has 1 text left this month");
  });
  it("warns that only the first M phones will get it when M < N", () => {
    const s = smsComposerSummary(412, status(100, 1000));
    expect(s.headline).toBe("Texts 412 phones · the school has 100 texts left this month");
    expect(s.warning).toBe("Only the first 100 phones will get the text. The other 312 are over the school's limit of 1,000 texts a month.");
    expect(s.texts).toBe(100);
  });
  it("says so when no texts are left, and when nobody would be texted", () => {
    expect(smsComposerSummary(12, status(0)).warning).toBe("The school has no texts left this month, so nobody would get the text.");
    const none = smsComposerSummary(0, status(500));
    expect(none.note).toMatch(/Nobody would be texted/);
    expect(none.warning).toBeNull();
  });
  it("still shows the texts left when the number of phones is unknown, and never warns on a guess", () => {
    const s = smsComposerSummary(null, status(50));
    expect(s.headline).toBe("Texts go to parents' phone numbers · the school has 50 texts left this month");
    expect(s.warning).toBeNull();
  });
  describe("on the school's own SMS account (limit_applies false)", () => {
    // `remaining` is the API's "no limit" number; it is never shown and never compared with the phones
    const own = (remaining = 10_000_000, monthly_limit = 1000) => ({ remaining, monthly_limit, limit_applies: false });

    it("says the texts go through the school's own account, with no 'texts left' and no warning", () => {
      expect(smsComposerSummary(412, own())).toEqual({
        headline: "Texts 412 phones · sent through the school's own SMS account", warning: null, note: null, texts: 412,
      });
      expect(smsComposerSummary(1, own()).headline).toBe("Texts 1 phone · sent through the school's own SMS account");
      expect(smsComposerSummary(null, own())).toMatchObject({ headline: "Texts go to parents' phone numbers · sent through the school's own SMS account", texts: 0, warning: null });
    });
    it("never cuts the audience, even when remaining or the stored limit would be smaller than the phones", () => {
      const s = smsComposerSummary(412, own(5, 100));
      expect(s.warning).toBeNull();
      expect(s.texts).toBe(412);
      expect(s.headline).not.toMatch(/left|limit/);
    });
    it("still says when nobody would be texted", () => {
      expect(smsComposerSummary(0, own()).note).toMatch(/Nobody would be texted/);
    });
    it("is unchanged on Figbloom's account, with limit_applies true or not given", () => {
      expect(smsComposerSummary(412, { remaining: 100, monthly_limit: 1000, limit_applies: true })).toEqual(smsComposerSummary(412, status(100)));
    });
    it("says the texts are charged by the school's own provider, not counted against Figbloom's limit", () => {
      const sms = CHANNEL_OPTIONS.find((c) => c.key === "sms")!;
      expect(channelNote(sms, { limit_applies: false })).toContain("Charged by the school's own SMS provider");
      expect(channelNote(sms, { limit_applies: false })).toContain("not counted against Figbloom's limit");
      expect(channelNote(sms, { limit_applies: true })).toBe(sms.note);
      expect(channelNote(sms, null)).toBe(sms.note);
      const push = CHANNEL_OPTIONS.find((c) => c.key === "push")!;
      expect(channelNote(push, { limit_applies: false })).toBe(push.note);
    });
  });
  it("never shows a price", () => {
    const s = smsComposerSummary(412, status(100));
    expect(`${s.headline} ${s.warning} ${s.note}`).not.toMatch(/KES|Ksh|cost|\$/i);
    expect(CHANNEL_OPTIONS.find((c) => c.key === "sms")!.note).not.toMatch(/charged|cost|KES|Ksh/i);
  });
});

describe("how it goes out", () => {
  it("starts with the app and push on, and SMS and email off", () => {
    expect(activeChannels(DEFAULT_CHANNELS)).toEqual(["in_app", "push"]);
    expect(activeChannels({ in_app: true, push: false, sms: true, email: true })).toEqual(["in_app", "sms", "email"]);
  });
  it("prices SMS at 80 cents a person, in cents", () => {
    expect(smsCostCents(0)).toBe(0);
    expect(smsCostCents(412)).toBe(32_960);
    expect(smsCostCents(3)).toBe(240);
  });
  it("offers seven audiences and three ways to address a class or year group", () => {
    expect(AUDIENCE_CHOICES.map((a) => a.id)).toEqual(["whole_school", "parents", "students", "teachers", "staff", "year", "class"]);
    expect(RECIPIENT_OPTIONS.map((r) => r.value)).toEqual(["both", "guardians", "students"]);
  });
});
