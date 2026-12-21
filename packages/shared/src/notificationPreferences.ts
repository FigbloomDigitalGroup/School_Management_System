import { apiFetchNotificationPreferences, apiSetNotificationPreferences } from "./api/accountApi";
import type { Role } from "./types";

/**
 * The parent "how we reach you" channel toggles (FIG-872) — real persistence
 * behind what used to be a decorative <Switch> on mobile and web. One row
 * per profile, created lazily: a profile with no row yet reads as these
 * defaults rather than failing.
 */
export interface NotificationPreferences {
  feeReminders: boolean;
  absenceToday: boolean;
  resultsPublished: boolean;
  generalNotices: boolean;
  /** Push for a new chat message (chat-push); on unless turned off. */
  chatMessages: boolean;
}

export const DEFAULT_NOTIFICATION_PREFERENCES: NotificationPreferences = {
  feeReminders: true,
  absenceToday: true,
  resultsPublished: true,
  generalNotices: false,
  chatMessages: true,
};

/** One choice on the account screen: what it is called, and what it covers, in the words a person reads. */
export interface NotificationTopic {
  key: keyof NotificationPreferences;
  label: string;
  note: string;
}

const TOPICS: readonly NotificationTopic[] = [
  { key: "feeReminders", label: "Fee reminders", note: "When a fee is due or overdue." },
  { key: "absenceToday", label: "Absence on the day", note: "When a child is marked absent." },
  { key: "resultsPublished", label: "Results published", note: "When the school publishes exam results." },
  { key: "generalNotices", label: "General school notices", note: "Announcements sent to the whole school." },
  { key: "chatMessages", label: "Chat messages", note: "A push when someone writes to you in a chat." },
];

/** The choices that mean something to a role: a family is told about fees, absences and results; everyone else about notices and chat. */
export function notificationTopicsFor(role: Role): NotificationTopic[] {
  const keys: ReadonlyArray<keyof NotificationPreferences> = role === "parent"
    ? ["feeReminders", "absenceToday", "resultsPublished", "generalNotices", "chatMessages"]
    : ["generalNotices", "chatMessages"];
  return TOPICS.filter((t) => keys.includes(t.key));
}

export async function fetchMyNotificationPreferences(profileId: string): Promise<NotificationPreferences> {
  return apiFetchNotificationPreferences();
}

/** Upserts just the one channel that changed, so two tabs flipping different switches never clobber each other. */
export async function setMyNotificationPreference(
  profileId: string,
  patch: Partial<Record<keyof NotificationPreferences, boolean>>,
): Promise<void> {
  await apiSetNotificationPreferences(patch); return;
}
