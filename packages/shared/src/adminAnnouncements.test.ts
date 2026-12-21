import { describe, expect, it } from "vitest";

import {
  activeChannels, announcementAudience, announcementReach, AUDIENCE_CHOICES, DEFAULT_CHANNELS,
  RECIPIENT_OPTIONS, smsCostCents, type AnnouncementsData,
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
