import { apiClient } from "./client";
import { API_PAGE_LIMIT, listAllPages } from "./paging";
import type { components } from "./schema";

/**
 * Text messages (SMS) to parents through Figbloom's one Celcom Africa account (apps/api/docs/SMS.md, migration 199).
 * Each school can send up to its monthly limit (1,000 unless the platform console sets another); the platform console
 * sees every school's limit and use, and the Celcom balance.
 */
export type SmsStatus = components["schemas"]["SmsStatus"];
export type SmsMessage = components["schemas"]["SmsMessage"];
export type SmsPurpose = SmsMessage["purpose"];
export type PlatformSmsOverview = components["schemas"]["PlatformSmsOverview"];
export type PlatformSmsSchool = components["schemas"]["PlatformSmsSchool"];
/** A school's own SMS account on the platform page (apps/api/docs/SMS-SCHOOL-ACCOUNTS.md, migration 211); null on `PlatformSmsSchool.own_account` for Figbloom's account. */
export type PlatformSmsOwnAccountSummary = components["schemas"]["PlatformSmsOwnAccountSummary"];
/** The provider of a school's own SMS account. */
export type SmsProviderName = components["schemas"]["PlatformSmsConnectionRequest"]["provider"];
/** A school's own SMS account as the platform sees it. It never holds a key. */
export type PlatformSmsConnection = components["schemas"]["PlatformSmsConnection"];
export type PlatformSmsConnectionState = components["schemas"]["PlatformSmsConnectionState"];
export type PlatformSmsConnectionTestResult = components["schemas"]["PlatformSmsConnectionTestResult"];
/** The school's own text choices (migration 207): `payment_receipts`, on unless a school administrator turned it off. */
export type SmsPreferences = components["schemas"]["SmsPreferences"];
/** What the parents were told when a payment was recorded (the `receipt` of the record-payment and bank-match answers). */
export type PaymentReceipt = components["schemas"]["FinancePaymentReceipt"];

/** `GET /sms`: is SMS on, the school's monthly limit, texts used this month and texts left. */
export async function apiSmsStatus(tenantId: string): Promise<SmsStatus> {
  return apiClient().get("/v1/tenants/{tenantId}/sms", { path: { tenantId }, tenantId });
}

/** `GET /sms/preferences`: whether a receipt is texted to the parents when a payment is recorded. */
export async function apiSmsPreferences(tenantId: string): Promise<SmsPreferences> {
  return apiClient().get("/v1/tenants/{tenantId}/sms/preferences", { path: { tenantId }, tenantId });
}

/** Turns payment receipt texts on or off (full school administrators only). */
export async function apiSetSmsPreferences(tenantId: string, input: { paymentReceipts: boolean }): Promise<{ changed: boolean; paymentReceipts: boolean }> {
  const r = await apiClient().put("/v1/tenants/{tenantId}/sms/preferences", {
    path: { tenantId },
    body: { payment_receipts: input.paymentReceipts },
    tenantId,
  });
  return { changed: r.changed, paymentReceipts: r.payment_receipts };
}

/** One page of the school's text log, newest first (full school administrators; phone numbers masked). */
export async function apiSmsMessagesPage(
  tenantId: string,
  input: { purpose?: SmsPurpose; cursor?: string; limit?: number } = {},
): Promise<{ messages: SmsMessage[]; nextCursor: string | null }> {
  const r = await apiClient().get("/v1/tenants/{tenantId}/sms/messages", {
    path: { tenantId },
    query: { purpose: input.purpose, cursor: input.cursor, limit: input.limit ?? API_PAGE_LIMIT },
    tenantId,
  });
  return { messages: r.messages, nextCursor: r.page.next_cursor ?? null };
}

/** `GET /v1/platform/sms`: whether SMS is on, the Celcom balance (null when it cannot be read) and every school's limit and use. */
export async function apiPlatformSms(): Promise<{ configured: boolean; balance: number | null; schools: PlatformSmsSchool[] }> {
  let configured = false;
  let balance: number | null = null;
  const schools = await listAllPages(async (cursor) => {
    const r = await apiClient().get("/v1/platform/sms", { query: { cursor, limit: API_PAGE_LIMIT }, tenantId: null });
    configured = r.configured;
    if (!cursor) balance = r.balance;
    return { items: r.schools, page: r.page };
  });
  return { configured, balance, schools };
}

/** Sets one school's monthly text limit (0 = the school cannot send). Needs a recent sign-in; the client asks for the password. */
export async function apiSetSchoolSmsLimit(schoolId: string, monthlyLimit: number): Promise<{ changed: boolean; monthlyLimit: number }> {
  const r = await apiClient().put("/v1/platform/schools/{schoolId}/sms-limit", {
    path: { schoolId },
    body: { monthly_limit: monthlyLimit },
    tenantId: null,
  });
  return { changed: r.changed, monthlyLimit: r.monthly_limit };
}

/** `GET /v1/platform/schools/{schoolId}/sms-connection`: whether this server can keep schools' SMS keys, and the school's own account (null = Figbloom's). */
export async function apiPlatformSmsConnection(schoolId: string): Promise<PlatformSmsConnectionState> {
  return apiClient().get("/v1/platform/schools/{schoolId}/sms-connection", { path: { schoolId }, tenantId: null });
}

/** What Figbloom staff type to connect a school's own SMS account. Every field is needed on every save: the API never gives a saved key back. */
export interface SmsConnectionInput {
  provider: SmsProviderName;
  senderId: string;
  apiKey: string;
  /** Celcom's partner ID or Onfon's client ID. */
  accountId: string;
}

/**
 * `PUT /v1/platform/schools/{schoolId}/sms-connection`: connects (or replaces) the school's own SMS account. It is saved NOT tested: the school's
 * texts are not sent until `apiTestSchoolSmsConnection` passes. Needs a recent sign-in; the client asks for the password and retries.
 * The keys go only in the body; no error built here ever contains them.
 */
export async function apiSetSchoolSmsConnection(schoolId: string, input: SmsConnectionInput): Promise<PlatformSmsConnection> {
  const r = await apiClient().put("/v1/platform/schools/{schoolId}/sms-connection", {
    path: { schoolId },
    body: { provider: input.provider, sender_id: input.senderId, api_key: input.apiKey, account_id: input.accountId },
    tenantId: null,
  });
  if (!r.connection) throw new Error("The server did not say what it saved.");
  return r.connection;
}

/** `POST .../sms-connection/test`: asks the provider for the account's balance with the saved keys (no text is sent). `ok` turns the account on. */
export async function apiTestSchoolSmsConnection(schoolId: string): Promise<PlatformSmsConnectionTestResult> {
  return apiClient().post("/v1/platform/schools/{schoolId}/sms-connection/test", { path: { schoolId }, tenantId: null });
}

/** `DELETE .../sms-connection`: the school's texts go through Figbloom's account again, under its monthly limit. Needs a recent sign-in. */
export async function apiDisconnectSchoolSmsConnection(schoolId: string): Promise<{ disconnected: boolean }> {
  const r = await apiClient().delete("/v1/platform/schools/{schoolId}/sms-connection", { path: { schoolId }, tenantId: null });
  return { disconnected: r.disconnected };
}
