import { apiFetchAnnouncementsData, apiInsertAnnouncement } from "./api/announcementsApi";
import { NotOnApiError } from "./capabilities";
import { STAFF_ROLES, type AudienceRecipients } from "./audience";
import { type YearGroup } from "./levels";
import type { Audience, ClassGroup } from "./types";

/**
 * The school's announcement composer: who a notice can go to and how many people that reaches, how it goes out
 * and what the SMS part costs, and the insert and the push that send it. It was inline in the web's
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
  { key: "sms", label: "SMS", note: "Charged per recipient. Reaches parents with no smartphone." },
  { key: "email", label: "Email", note: "Free, but many parents have no working address." },
];

/** The channels switched on, as the database stores them. */
export function activeChannels(flags: ChannelFlags): (keyof ChannelFlags)[] {
  return (Object.keys(flags) as (keyof ChannelFlags)[]).filter((k) => flags[k]);
}

/** What one SMS costs the school, in the school's currency. SMS costs real money per recipient, so the sender sees the total first. */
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

export interface AnnouncementsData {
  classes: Pick<ClassGroup, "id" | "name" | "level" | "form_level">[];
  /** Accounts at the school, by role. */
  byRole: { everyone: number; parents: number; students: number; teachers: number; staff: number };
  /** Keyed by yearGroupKey(level, form_level) — Grade 1 and Form 1 are both form_level 1. */
  reachByYear: Map<string, Reach>;
  /** Year groups that actually have classes, youngest first. */
  years: YearGroup[];
  reachByClass: Map<string, Reach>;
  recent: RecentAnnouncement[];
  /**
   * False when the headcounts could not be read (the API build, when the reach read is refused or fails): the composer then shows no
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
export async function deleteAnnouncement(announcementId: string): Promise<void> {
  // Only a screen that attaches files saves a draft first, and the API build has none (announcementsCapabilities().attachments).
  throw new NotOnApiError("Deleting an announcement draft");
}
