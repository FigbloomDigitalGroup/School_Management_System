import { apiFetchAnnouncementsData, apiInsertAnnouncement } from "./api/announcementsApi";
import { NotOnApiError } from "./capabilities";
import { STAFF_ROLES, type AudienceRecipients } from "./audience";
import { type YearGroup } from "./levels";
import type { Audience, ClassGroup } from "./types";

/**
 * The school's announcement composer: who a notice can go to and how many people that reaches, how it goes out
 * and how many phones a text reaches, and the insert and the push that send it. It was inline in the web's
 * Announcements screen; it lives here so the phone's composer sends the same way. The database decides who an
 * audience reaches (20261026030000); the counts here only tell the sender what to expect.
 */

/** The composer's choices. Each maps to one Audience. */
export type AudienceChoice = "whole_school" | "parents" | "students" | "teachers" | "staff" | "year" | "class";

export const AUDIENCE_CHOICES: { id: AudienceChoice; label: string; hint?: string }[] = [
  { id: "whole_school", label: "Whole school", hint: "Staff, parents and students" },
  { id: "parents", label: "All parents" },
  { id: "students", label: "All students", hint: "Learners with their own login" },
  { id: "teachers", label: "All teachers" },
  { id: "staff", label: "All staff", hint: "Office, teachers and drivers" },
  { id: "year", label: "One year group" },
  { id: "class", label: "One class" },
];

/** Whether a year group's or a class's notice goes to the parents, the learners with their own login, or both. */
export const RECIPIENT_OPTIONS: { value: AudienceRecipients; label: string }[] = [
  { value: "both", label: "Parents and students" },
  { value: "guardians", label: "Parents only" },
  { value: "students", label: "Students only" },
];

export interface ChannelFlags { in_app: boolean; push: boolean; sms: boolean; email: boolean }

/** In the app and push are free, so they start on; SMS costs money and email often has no working address. */
export const DEFAULT_CHANNELS: ChannelFlags = { in_app: true, push: true, sms: false, email: false };

export const CHANNEL_OPTIONS: { key: keyof ChannelFlags; label: string; note: string }[] = [
  { key: "in_app", label: "In the app", note: "Free. Everyone with an account sees it." },
  { key: "push", label: "Push notification", note: "Free. Android only for now — reaches the phone even if the app is closed." },
  { key: "sms", label: "SMS", note: "Texts each parent's phone number on file, so it reaches parents with no smartphone. Counts toward the school's texts this month." },
  { key: "email", label: "Email", note: "Free, but many parents have no working address." },
];

/**
 * The note beside the SMS choice. On the school's own SMS account (`limit_applies` false) the texts are not counted against Figbloom's limit
 * and Figbloom does not charge for them: the school's own provider does.
 */
export function channelNote(option: { key: keyof ChannelFlags; note: string }, status: { limit_applies?: boolean } | null | undefined): string {
  if (option.key !== "sms" || !status || status.limit_applies !== false) return option.note;
  return "Texts each parent's phone number on file, so it reaches parents with no smartphone. Charged by the school's own SMS provider, not counted against Figbloom's limit.";
}

/** The channels switched on, as the database stores them. */
export function activeChannels(flags: ChannelFlags): (keyof ChannelFlags)[] {
  return (Object.keys(flags) as (keyof ChannelFlags)[]).filter((k) => flags[k]);
}

/**
 * What one SMS cost per recipient in the old composer's cost line. The web composer no longer shows a price (Figbloom bills each school
 * for its texts; the app shows counts: apps/api/docs/SMS.md), but the phone composer still calls this.
 */
export const SMS_COST_PER_RECIPIENT = 0.8;

/** The bill for texting this many people, in cents. */
export function smsCostCents(reach: number): number {
  return Math.round(reach * SMS_COST_PER_RECIPIENT * 100);
}

export interface RecentAnnouncement {
  id: string;
  subject: string;
  published_at: string | null;
}

/** How many people, per side, a class or year group reaches. */
export interface Reach { guardians: number; students: number; both: number }

/**
 * How many distinct guardian phone numbers a text reaches (one text per phone, however many children): the whole school, each class, and each
 * year group (keyed like `reachByYear`; the server matches the year number only, in the current academic year).
 */
export interface SmsReach {
  wholeSchool: number;
  byClass: Map<string, number>;
  byYear: Map<string, number>;
}

export interface AnnouncementsData {
  classes: Pick<ClassGroup, "id" | "name" | "level" | "form_level">[];
  /** Accounts at the school, by role. */
  byRole: { everyone: number; parents: number; students: number; teachers: number; staff: number };
  /** Keyed by yearGroupKey(level, form_level) — Grade 1 and Form 1 are both form_level 1. */
  reachByYear: Map<string, Reach>;
  /** Year groups that actually have classes, youngest first. */
  years: YearGroup[];
  reachByClass: Map<string, Reach>;
  /** Phones a text reaches. Null or absent when the server did not say (the reach could not be read, or an older server). */
  sms?: SmsReach | null;
  recent: RecentAnnouncement[];
  /**
   * False when the headcounts could not be read (when the reach read is refused or fails): the composer then shows no
   * number rather than a zero. Absent means known.
   */
  reachKnown?: boolean;
}

/** What the composer needs before it can say who a notice reaches: the classes, the headcounts, and what was sent lately. */
export async function fetchAnnouncementsData(tenantId: string): Promise<AnnouncementsData> {
  return apiFetchAnnouncementsData(tenantId);




}

/** How many people this choice reaches. `yearKey` is a year group's key, `classId` a class's id; both only matter for their own choice. */
export function announcementReach(data: AnnouncementsData, choice: AudienceChoice, recipients: AudienceRecipients, yearKey: string, classId: string): number {
  switch (choice) {
    case "whole_school": return data.byRole.everyone;
    case "parents": return data.byRole.parents;
    case "students": return data.byRole.students;
    case "teachers": return data.byRole.teachers;
    case "staff": return data.byRole.staff;
    case "year": return data.reachByYear.get(yearKey)?.[recipients] ?? 0;
    case "class": return data.reachByClass.get(classId)?.[recipients] ?? 0;
  }
}

/**
 * How many phones a text to this choice reaches, or null when that is not known. Texts go to guardians' phone numbers only: staff and
 * learners are never texted, so an audience of teachers, staff or students reaches none. `yearKey` is a year group's key, `classId` a class's id.
 */
export function announcementSmsPhones(data: AnnouncementsData, choice: AudienceChoice, yearKey: string, classId: string): number | null {
  const sms = data.sms;
  if (!sms) return null;
  switch (choice) {
    case "whole_school":
    case "parents": return sms.wholeSchool;
    case "students":
    case "teachers":
    case "staff": return 0;
    case "year": return sms.byYear.get(yearKey) ?? 0;
    case "class": return sms.byClass.get(classId) ?? 0;
  }
}

/**
 * What a text to `phones` phones comes to when the school has `remaining` texts left this month. The texts go out in order and stop at the
 * limit, so only the first `remaining` phones are texted.
 */
export function smsSendPlan(phones: number, remaining: number): { texts: number; skipped: number; short: boolean } {
  const left = Math.max(0, remaining);
  const texts = Math.min(Math.max(0, phones), left);
  return { texts, skipped: Math.max(0, phones) - texts, short: phones > left };
}

const phoneWord = (n: number) => (n === 1 ? "phone" : "phones");
const textWord = (n: number) => (n === 1 ? "text" : "texts");

export interface SmsComposerSummary {
  /** "Texts 412 phones · the school has 880 texts left this month". */
  headline: string;
  /** Said when part of the audience would not get the text (the monthly limit): the sender must see it before sending. */
  warning: string | null;
  /** Said when nobody would be texted at all. */
  note: string | null;
  /** How many phones would really be texted. */
  texts: number;
}

/**
 * What the composer says about a text before the send button. `phones` is how many phones the audience reaches (null when unknown);
 * `status` is the school's `GET /sms` answer: the texts it has left this month and its monthly limit. Counts only, never a price.
 */
export function smsComposerSummary(phones: number | null, status: { remaining: number; monthly_limit: number; limit_applies?: boolean }): SmsComposerSummary {
  const lead = phones === null ? "Texts go to parents' phone numbers" : `Texts ${phones.toLocaleString("en-US")} ${phoneWord(phones)}`;
  if (status.limit_applies === false) {
    // the school's own SMS account: Figbloom's monthly limit does not apply, so there is no "texts left" and nothing is cut off
    const none = phones === 0 ? "Nobody would be texted: texts go to parents' phone numbers only, never to staff or learners." : null;
    return { headline: `${lead} · sent through the school's own SMS account`, warning: null, note: none, texts: phones ?? 0 };
  }
  const left = Math.max(0, status.remaining);
  const headline = `${lead} · the school has ${left.toLocaleString("en-US")} ${textWord(left)} left this month`;
  if (phones === null) return { headline, warning: null, note: null, texts: 0 };
  const plan = smsSendPlan(phones, left);
  const note = phones === 0 ? "Nobody would be texted: texts go to parents' phone numbers only, never to staff or learners." : null;
  let warning: string | null = null;
  if (plan.short) {
    warning = plan.texts === 0
      ? "The school has no texts left this month, so nobody would get the text."
      : `Only the first ${plan.texts.toLocaleString("en-US")} ${phoneWord(plan.texts)} will get the text. The other ${plan.skipped.toLocaleString("en-US")} are over the school's limit of ${status.monthly_limit.toLocaleString("en-US")} texts a month.`;
  }
  return { headline, warning, note, texts: plan.texts };
}

/** The Audience the database stores for this choice. */
export function announcementAudience(choice: AudienceChoice, recipients: AudienceRecipients, yearGroup: YearGroup | null, classId: string): Audience {
  switch (choice) {
    case "whole_school": return { kind: "whole_school" };
    case "parents": return { kind: "role", role: "parent" };
    case "students": return { kind: "role", role: "student" };
    case "teachers": return { kind: "role", role: "teacher" };
    case "staff": return { kind: "roles", roles: STAFF_ROLES };
    case "year": return yearGroup
      ? { kind: "form_level", form_level: yearGroup.year, level: yearGroup.level, recipients }
      : { kind: "form_level", form_level: 1, recipients };
    case "class": return { kind: "class", class_id: classId, recipients };
  }
}

export interface AnnouncementDraft {
  subject: string;
  body: string;
  audience: Audience;
  channels: ChannelFlags;
}

/**
 * Writes the announcement. Sent now, it is published at once; otherwise it is kept as a draft (the web does that
 * while a notice's files go up, and publishes it after). Answers its id.
 */
export async function insertAnnouncement(tenantId: string, authorId: string, draft: AnnouncementDraft, publishNow: boolean): Promise<string> {
  return apiInsertAnnouncement(tenantId, draft, publishNow);
}

/** Asks the push service to notify the announcement's audience. The announcement is already sent; a failure here is only the push. */
export async function sendAnnouncementPush(announcementId: string): Promise<void> {
  // On apps/api, POST .../announcements/{id}/publish already enqueues the push job on the server.
  return;
}

/** Removes an unpublished announcement draft (e.g. when its attachment upload fails or is cancelled). */
export async function deleteAnnouncement(_announcementId: string): Promise<void> {
  // Only a screen that attaches files saves a draft first, and the API has none (announcementsCapabilities().attachments).
  throw new NotOnApiError("Deleting an announcement draft");
}
