import type { PlatformSmsOwnAccountSummary, PlatformSmsSchool, SmsAccountChoice } from "@figbloom/shared";
import type { SmsAccountDialogState } from "./SmsAccountDialogView";

/**
 * The steps of the "SMS account" dialog as plain functions, so the rule that matters is tested: the keys typed into the dialog are cleared the
 * moment they are saved, and when the choice changes. (Cancel and close drop the whole state, so there is nothing left to clear there.)
 */

/** A dialog for one school. Nothing is filled in from the server except the sender name, which is not a secret: the API never gives a key back. */
export function openSmsAccountDialog(school: Pick<PlatformSmsSchool, "school_id" | "name" | "monthly_limit" | "own_account">): SmsAccountDialogState {
  const own = school.own_account;
  return {
    schoolId: school.school_id,
    schoolName: school.name,
    monthlyLimit: school.monthly_limit,
    current: own,
    available: null,
    choice: own ? own.provider : "figbloom",
    senderId: own?.sender_id ?? "",
    apiKey: "",
    accountId: "",
    problems: {},
    error: null,
    step: "form",
    confirmDisconnect: false,
    busy: null,
    test: null,
  };
}

/** A different choice starts the keys again: what was typed for one provider is not kept for another. */
export function withChoice(state: SmsAccountDialogState, choice: SmsAccountChoice): SmsAccountDialogState {
  return { ...state, choice, apiKey: "", accountId: "", error: null, problems: {}, test: null };
}

/** One field typed into; its own complaint goes away. */
export function withField(state: SmsAccountDialogState, field: "senderId" | "apiKey" | "accountId", value: string): SmsAccountDialogState {
  const problems = { ...state.problems };
  delete problems[field];
  return { ...state, [field]: value, problems, error: null };
}

/** The keys were saved on the server: they leave this page's memory now, and the dialog moves on to "Test connection". */
export function afterKeysSaved(state: SmsAccountDialogState, current: PlatformSmsOwnAccountSummary | null): SmsAccountDialogState {
  return { ...state, current, apiKey: "", accountId: "", step: "saved", busy: null, test: null, error: null, problems: {} };
}

/**
 * What the server said about this school's account when the dialog opened: whether it can keep keys, and the account as it is now (null = none;
 * the page may have been out of date). If the person has already started saving or has saved, only `available` is taken: what the dialog shows
 * then comes from their own save and test.
 */
export function withServerState(state: SmsAccountDialogState, available: boolean, connection: PlatformSmsOwnAccountSummary | null): SmsAccountDialogState {
  if (state.step !== "form" || state.busy !== null) return { ...state, available };
  return { ...state, available, current: connection };
}
