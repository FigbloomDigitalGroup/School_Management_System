import { apiClient } from "./client";
import type { components } from "./schema";

/**
 * A school's own M-Pesa (Safaricom Daraja) connection on apps/api (migration 176, apps/api/docs/MPESA-SCHOOL-CONNECTION.md): the school's finance
 * administrator enters its paybill and the secrets of its own Daraja app; parents' payments then go straight to that paybill.
 *
 * Only the API build has it. The secrets go up on a save and never come back: no answer holds one. Saving and disconnecting need a recent sign-in;
 * the client's reauth handler asks for the password and retries the call, so nothing here deals with it.
 */
export type MpesaConnection = components["schemas"]["FinanceMpesaConnection"];
export type MpesaConnectionInput = components["schemas"]["FinanceMpesaConnectionRequest"];
export type MpesaTestOutcome = "ok" | "auth_failed" | "unreachable";

const PATH = "/v1/tenants/{tenantId}/finance/mpesa/connection" as const;

/** `GET .../finance/mpesa/connection`: whether the school is connected and tested. The school's finance administrator only (403 otherwise). */
export async function apiGetMpesaConnection(tenantId: string): Promise<MpesaConnection> {
  const r = await apiClient().get(PATH, { path: { tenantId }, tenantId });
  return r.connection;
}

/** `PUT`: connect or replace. Any save clears the proof, so the connection has to be tested again. */
export async function apiSaveMpesaConnection(tenantId: string, input: MpesaConnectionInput): Promise<MpesaConnection> {
  const r = await apiClient().put(PATH, { path: { tenantId }, body: input, tenantId });
  return r.connection;
}

/** `POST .../connection/test`: asks Safaricom for an access token with the stored key and secret, and nothing else. No money moves. */
export async function apiTestMpesaConnection(tenantId: string): Promise<{ outcome: MpesaTestOutcome; connection: MpesaConnection }> {
  const r = await apiClient().post("/v1/tenants/{tenantId}/finance/mpesa/connection/test", { path: { tenantId }, tenantId });
  return { outcome: r.outcome, connection: r.connection };
}

/** `DELETE`: wipes the stored secrets. Refused (409) while a payment prompt is in progress. */
export async function apiDisconnectMpesaConnection(tenantId: string): Promise<MpesaConnection> {
  const r = await apiClient().delete(PATH, { path: { tenantId }, tenantId });
  return r.connection;
}
