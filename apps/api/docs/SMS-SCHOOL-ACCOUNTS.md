# A school's own SMS account (migration 211)

By default every school's texts go through **Figbloom's Celcom account** (docs/SMS.md): Figbloom pays Celcom, the platform sets
each school's monthly limit, and Figbloom bills the schools. A school can instead send through **its own account** with
**Celcom Africa** or **Onfon Media**. The school pays its provider directly; the texts still start with the school's name and
still go through the one SMS service, log and screens.

## Owner decisions (23 Dec 2026)

The owner asked "what if for a certain school I want to use another SMS provider like Onfon", was given six questions with a
recommended answer each, and said "start". The recommended answers are therefore the rules (he can change any of them):

1. **No Figbloom limit on a school's own account.** The monthly limit is about Figbloom's credit; it does not apply to texts sent
   on the school's own account. The platform can still stop a school's own account by disconnecting it.
2. **Own-account texts are not billed by Figbloom.** They are counted separately (the platform page shows both counts).
3. **Texts still start with "<School name>: "**, whatever the sender name.
4. **Figbloom staff enter the keys** in the platform console (super administrator, recent password confirmation). A school
   cannot see, enter or change its keys.
5. **No silent fallback.** While a school has an own account (saved, not disconnected) its texts go ONLY through it. If it is
   not tested yet, or its keys are refused or unreadable, the texts are recorded `not_configured` / `failed`; they are never
   sent through Figbloom's account instead. Disconnecting puts the school back on Figbloom's account (and its limit).
6. **Any school, two providers:** `celcom` (the school's own Celcom account) or `onfon`.

## Data: `211_sms_school_accounts.sql`

### `public.sms_connections` (one row per school that ever had an own account)

| column | |
|---|---|
| `tenant_id uuid PK` | `REFERENCES tenants (id) ON DELETE RESTRICT` |
| `provider text NOT NULL` | `celcom` or `onfon` |
| `sender_id text NOT NULL` | 1-11 characters, `^[A-Za-z0-9 ._-]+$` (no leading/trailing space) |
| `api_key_enc text`, `account_id_enc text` | AES-256-GCM (below). `account_id` = Celcom partner ID / Onfon client ID |
| `verified_at timestamptz` | the keys passed a test since they were last saved; NULL after every save |
| `last_test_outcome text`, `last_tested_at timestamptz` | `ok`, `rejected`, `unreachable` |
| `disconnected_at timestamptz`, `disconnected_by uuid` | set by a disconnect; the two secrets are then NULL |
| `created_by`, `updated_by uuid` (`users`, `ON DELETE SET NULL`), `created_at`, `updated_at timestamptz` | `updated_at::text` is the row version |

CHECKs: connected (`disconnected_at IS NULL`) rows have both secrets, disconnected rows have neither; `verified_at` only on a
connected row.

RLS ENABLE + FORCE; tenant policies (`tenant_id = app_current_tenant_id()` on USING and WITH CHECK, as the RLS catalogue tests require) for `figbloom_app` and `figbloom_worker` (the worker
sends announcement texts); the owner-only policy (as in 199). **Grants: `SELECT` only** for both runtime roles. Every write goes
through the definer functions below, which check the actor is a platform `super_admin` (as `platform_sms_limit_set` does) and
write `security_audit_events` (tenant_id NULL, `detail.tenantId`; provider and sender name only, never a key, never ciphertext).

| function (SECURITY DEFINER, `search_path = pg_catalog, pg_temp`, EXECUTE to `figbloom_app` only) | |
|---|---|
| `platform_sms_connection_get(p_tenant_id uuid)` | 0 or 1 row: provider, sender_id, api_key_enc, account_id_enc, connected, verified_at, last_test_outcome, last_tested_at, updated_at, version. P0002 unknown school |
| `platform_sms_connection_save(p_tenant_id, p_provider, p_sender_id, p_api_key_enc, p_account_id_enc) → text` | upsert, clears verified/test/disconnected fields, `updated_at = now()`; returns the version; audit `platform.sms.connection_saved` `{tenantId, provider, senderId, previousProvider}`. 22023 bad input, P0002 unknown school |
| `platform_sms_connection_tested(p_tenant_id, p_version text, p_outcome text) → boolean` | false (nothing written) unless the row is connected and still at `p_version`. Writes `last_test_*`; `ok` sets `verified_at = now()`, `rejected` clears it, `unreachable` leaves it. Does NOT change `updated_at`. Audit `platform.sms.connection_tested` `{tenantId, provider, outcome}` |
| `platform_sms_connection_disconnect(p_tenant_id) → boolean` | false when not connected; nulls the secrets and `verified_at`, sets `disconnected_*`, `updated_at`; audit `platform.sms.connection_disconnected` |
| `platform_sms_connections(p_tenant_ids uuid[])` | for the platform SMS page (at most 201 ids): connected rows only: tenant_id, provider, sender_id, verified, last_test_outcome, used_this_month (segments, `account = 'school'`, queued/sent, this Nairobi month) |

### `sms_messages`

- `account text NOT NULL DEFAULT 'figbloom' CHECK (account IN ('figbloom','school'))` (every older row is Figbloom's).
- `provider text CHECK (provider IS NULL OR provider IN ('celcom','onfon'))` (NULL for older rows and when nothing was set up).
- `platform_sms_overview` is replaced (`CREATE OR REPLACE`, **same arguments and columns**) so `used_this_month` counts only
  `account = 'figbloom'` texts (what Figbloom bills).

## Code (`apps/api/src/modules/sms/`)

- `credentials.ts`: `encryptSmsSecret` / `decryptSmsSecret`, the same scheme as `finance/mpesaCredentials.ts` (AES-256-GCM,
  `v1.iv.tag.ct`, AAD `<tenantId>|<field>` with field `api_key` or `account_id`) but its own HKDF label (salt
  `figbloom-sms-connections`, info `sms-connection-secret:v1`), so an M-Pesa value never decrypts as an SMS value. The key is
  **`MPESA_CREDENTIALS_KEY`** (already given to the API and the worker by infra; no infra change). Fewer than 32 characters or
  unset = own accounts unavailable. Decrypt failures throw a plain Error with no value in it.
- `onfon.ts`: `OnfonSmsProvider implements SmsProvider`, see "Onfon" below.
- `celcom.ts`: `CelcomSmsProvider` unchanged for sending; both providers gain a public `checkConnection(): Promise<{ outcome:
  "ok" | "rejected" | "unreachable"; balance: number | null }>` (not part of the `SmsProvider` interface, so test fakes are
  untouched).
- `source.ts`: `smsForTenant(tx, tenantId)` → `{ provider, account: "figbloom" | "school", providerName: "celcom" | "onfon" | null,
  senderId }`. A connected row → the school's account: a real provider built from the decrypted keys when `verified_at` is set
  (cached per tenant + version, at most 500), else `NotConfiguredSmsProvider` (and a `logWarn("sms_connection_unusable",
  { tenant_id, outcome })` with no secret when the keys cannot be read). No connected row → `getSmsProvider()` (Figbloom's,
  which still honours `setSmsProviderForTesting`). Test hook `setSmsConnectionFetchForTesting(fetch | null)` for the providers
  built from a row.
- `service.ts`: `reserveSms` resolves the account inside its tenant transaction (unless `opts.provider` is given: then it is
  Figbloom's account, for the existing tests), skips the limit for `account = 'school'`, writes `account` and `provider` on every
  row, and puts `{ provider, account, providerName }` on the reservation; `deliverQueuedSms(reservation, provider =
  reservation.provider)`; `sendSms` no longer picks the provider up front. `usageThisMonth` counts `account = 'figbloom'` only.
  `SmsItemOutcome` and `SmsSendResult` gain `account` and `provider`. `smsStatus` returns the `SmsStatus` of openapi
  (`account`, `provider`, `sender_id`, `limit_applies`; on the school's own account `remaining = 10000000` so an older client
  that only tests `remaining > 0` keeps working, and `used_this_month` = own-account segments this month).
- Callers that asked `getSmsProvider().configured` (Figbloom's account only) now ask per school: `guardianInvitationSms.ts`
  (`guardianInviteSmsAvailable`, the two send paths), `staffInvitationSms.ts`. `invoiceDelivery.ts` records the real provider
  name instead of the hard-coded `"celcom"`.

## HTTP (openapi is the contract)

- `GET /v1/platform/schools/{schoolId}/sms-connection` (`platform.billing.read`) → `PlatformSmsConnectionState`.
- `PUT` same path (`platform.billing.manage` + recent password) body `PlatformSmsConnectionRequest` → state. 503 when the key is
  not configured. Values are trimmed; nothing from the body is ever echoed in an error.
- `DELETE` same path (`platform.billing.manage` + recent password) → `{ disconnected }`.
- `POST .../sms-connection/test` (`platform.billing.manage`) → `PlatformSmsConnectionTestResult`. Read the row (definer
  function), decrypt (unreadable → 409), call `checkConnection()` **outside any transaction**, then record with the version read.
- `GET /v1/platform/sms`: each school gains `own_account`; `used_this_month` is Figbloom's account only. `balance` stays
  Figbloom's Celcom credit.
- `GET /v1/tenants/{tenantId}/sms`: the new `SmsStatus` fields. `GET .../sms/messages`: each row gains `account` and `provider`.

## Onfon

Onfon's documentation site (docs.onfonmedia.co.ke) served an **expired TLS certificate** on 23 Dec 2026, so this was built from
search-engine extracts of those pages and one unofficial client library. **Test with a real Onfon account before a school
relies on it** (Test connection, then one text to a staff phone).

- Send: `POST https://api.onfonmedia.co.ke/v1/sms/SendBulkSMS`, headers `Content-Type: application/json`, `AccessKey: <api
  key>`, body `{ "SenderId", "MessageParameters": [{ "Number": "2547XXXXXXXX", "Text" }], "ApiKey", "ClientId" }` (only these
  fields; texts are GSM-7 already). Chunks of 100.
- Answer: `{ "ErrorCode": 0, "ErrorDescription": "Success", "Data": [{ "MessageErrorCode": 0, "MessageErrorDescription",
  "MobileNumber", "MessageId" }] }`. Codes may come as numbers or strings (`0`, `"000"`): compare as integers. A non-zero
  `ErrorCode` fails the whole chunk. `Data` is matched by position when it has one entry per text, else by `MobileNumber`
  (each entry used once); a text with no entry is `no_response`.
- Codes: 0 ok; 7 (invalid credentials) and 15 (invalid sender ID) → `configuration`; 13 (invalid number) → `invalid_number`;
  a description mentioning credit/balance → `low_credit`; anything else `onfon_<code>`. HTTP 429/5xx, timeouts (15 s) and network
  errors → retryable `http_<status>` / `network_error`, as for Celcom. A failed text is never retried automatically.
- Balance / test: `GET https://api.onfonmedia.co.ke/v1/sms/Balance?ApiKey=…&ClientId=…` with the `AccessKey` header → `{
  "ErrorCode": 0, "Data": [{ "PluginType": "SMS", "Credits": "KSh1234.5600" }] }`; the number is read from `Credits`.
  `checkConnection`: `ErrorCode` 0 → `ok`; 7 or an HTTP 401/403 → `rejected`; no answer / 5xx / timeout → `unreachable`;
  anything else → `rejected`.
- The key is sent only in the header, the body and the balance query string; it is never logged, stored in plain text or
  returned.
