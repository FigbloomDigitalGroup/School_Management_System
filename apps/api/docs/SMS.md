# Text messages (SMS) to parents through Celcom Africa

Owner decisions (23 Dec 2026):

- Provider: **Celcom Africa** (`https://isms.celcomafrica.com/api/services/...`), replacing the Africa's Talking default that
  `docs/handoffs/PHASE0-DECISIONS-AND-HIDDEN-CONTROLS.md` recommended.
- **By default one Figbloom Celcom account** for every school. The app counts each school's texts and stops at a **monthly limit the
  platform sets per school**. Figbloom bills the schools; the app shows counts, not prices. **A school can instead send through its
  OWN account** (Celcom Africa or Onfon Media), set up by Figbloom staff in the platform console: see the section "A school's own
  account" below and `docs/SMS-SCHOOL-ACCOUNTS.md`. The monthly limit and the bill are about Figbloom's account only.
- **One shared sender ID** (for example `FIGBLOOM`) on Figbloom's account (a school's own account uses its own sender name). Every text starts with the school's name.
- Three kinds of text, all to **guardian phone numbers on file** (not to accounts, so parents without the app are reached):
  announcements, fee invoices and balances, and sign-in invitations for parents who only have a phone.
- A fourth, added the same day (migration 207): a **payment receipt** when the office records a fee payment or matches a bank statement
  line to an invoice (not for online M-Pesa prompts, which are switched off on the API). Parents with the app also get it **in the app**.
  Each school has its own **switch, on by default**, to stop receipt texts (they use the school's monthly texts); the in-app notice stays.
- **Default limit: 1,000 texts a month per school** (a school with no settings row is treated as having 1,000). The platform can set any
  value from 0 (the school cannot send) up.
- **Absence notices are not texts.** A parent is told their child was marked absent by an **in-app notification** through the existing
  notification engine (a separate slice, job `attendance.absence_notice`, ~10 minutes after the register is taken). Nothing in this
  document sends an absence text.

Linear: FIG-1876 (SMS half).

## Celcom Africa API (from celcomafrica.com/developers, read 23 Dec 2026)

- Send: `POST https://isms.celcomafrica.com/api/services/sendsms/`, JSON
  `{ "apikey", "partnerID", "message", "shortcode" (the sender ID, required), "mobile" (comma-separated allowed), "pass_type": "plain" }`.
- Bulk: `POST https://isms.celcomafrica.com/api/services/sendbulk`, JSON
  `{ "count": n, "smslist": [ { "partnerID", "apikey", "pass_type": "plain", "clientsmsid", "mobile", "message", "shortcode" } ] }`.
- Balance: `POST .../api/services/getbalance/` `{ "apikey", "partnerID" }` (response shape not documented: read defensively).
- Delivery report: `POST .../api/services/getdlr/` `{ "apikey", "partnerID", "messageID" }` (not used in the first version).
- Send response: `{"responses":[{"respose-code":200,"response-description":"Success","mobile":254712345678,"messageid":8290842,"networkid":"1"}]}`.
  The key is **misspelled `respose-code`** in Celcom's own sample; accept `respose-code` and `response-code`. `mobile` may be a number.
  Bulk responses: one entry per message; match on `clientsmsid` when present, otherwise by position.
- **Seen in the live test (23 Dec 2026, Figbloom's own account, 3 texts to the owner's phone):** real answers spell the key correctly, `response-code`; `messageid` is an alphanumeric string; `mobile` is a number in `sendsms` and a string in `sendbulk`; a UUID `clientsmsid` is accepted and echoed back; one short text costs 1 credit. The balance answer is `{"response-code":200,"credit":"1750.00000","partner-id":"..."}` (`credit` is a string). The sender name showed as FIGBLOOM, but the owner's phone filed the test texts as spam. Open question: if Safaricom adds an opt-out line (`STOP*456*9*5#`) the sender name is registered for marketing; school texts should go as transactional on every network (ask Celcom).
- Codes: 200 success; 1001 invalid sender ID; 1002 network not allowed; 1003 invalid mobile number; 1004 low bulk credits;
  1005 / 1007 system error; 1006 invalid credentials; 1008 no delivery report; 1009 unsupported data type; 1010 unsupported request type;
  4090 internal error, retry after 5 minutes; 4091 no partner ID; 4092 no API key; 4093 details not found.
- Numbers: send `2547XXXXXXXX` / `2541XXXXXXXX` (digits only, no `+`).
- Text: GSM-7 characters only.

## Configuration

| Setting | Where | Meaning |
|---|---|---|
| `CELCOM_SMS_CONFIG` | Secrets Manager `figbloom/schools-api/sms-celcom` (API + worker tasks only) | JSON `{"apiKey":"...","partnerId":"...","senderId":"FIGBLOOM"}`. Created as `{"apiKey":"","partnerId":"","senderId":""}` (SMS off). |
| `CELCOM_API_KEY`, `CELCOM_PARTNER_ID`, `SMS_SENDER_ID` | local `.env` only | Used when `CELCOM_SMS_CONFIG` is absent. |
| `CELCOM_BASE_URL` | local / tests only | Default `https://isms.celcomafrica.com/api/services`. Refused (ignored) outside `local`/`test` unless https. |

SMS is **configured** only when the API key, partner ID and sender ID are all non-empty. Unconfigured, every text is recorded as
`not_configured` and nothing is sent. Values are never logged.

## Data (migration `199_sms_messages.sql`)

- `sms_settings` (one row per school, **seeded for every school** by the migration and by a trigger on `tenants`): `tenant_id` PK,
  `monthly_limit int NOT NULL DEFAULT 1000` (**0 = this school cannot send**), who/when the limit was last set. The runtime roles hold
  only `SELECT` on it: the limit is written solely by the audited platform function `platform_sms_limit_set`, so a school can never
  raise its own limit (this is why there is no `INSERT`/`UPDATE` grant, unlike a plain settings table).
- `sms_messages` (the log, insert + status update only, never deleted by the app): `purpose` (`announcement` | `invoice` |
  `invitation` | `payment`, the last added by migration 207), `source_id` (announcement / invoice / invitation / payment id), `guardian_id`, `phone` (normalised), `body`
  (**invitation texts are stored with the link replaced by `[link]`**: tokens never reach storage), `segments`, `status`
  (`queued` | `sent` | `failed` | `refused_limit` | `not_configured` | `invalid_number`), provider message id, error code, `dedupe_key`
  (unique per school when present), `created_by`, `created_at`, `sent_at`.
- `sms_school_preferences` (migration 207, one row per school once it has chosen; no row = the defaults): `payment_receipts boolean
  DEFAULT true`, who/when it was last changed. The school's own choice (it spends only the school's texts), so the API login may insert
  it and update those three columns; no `DELETE`, and the worker holds nothing on it.
- **Usage** = the sum of `segments` of rows `queued` or `sent` created in the current calendar month in Africa/Nairobi. Failed,
  refused and unconfigured rows do not count.
- **Limit check**: in one transaction, take a per-school advisory lock (`pg_advisory_xact_lock(hashtext('sms:' || tenant_id))`: the
  runtime roles have no `FOR UPDATE` on `sms_settings`), compute usage, insert `queued` rows while they fit and `refused_limit` rows for
  the rest; commit; call Celcom **outside any transaction**; then update each row to `sent` / `failed` (a trigger lets a row move only
  from `queued`, so a sent text cannot be turned into a failed one to free up the limit). A school can never go over its limit, even
  with two senders at once. A text that crashes between the first and last step stays `queued` and keeps counting (the safe side).
- A text is counted in **segments**: up to 160 GSM-7 characters is 1; longer messages are 153 characters per segment. Messages are
  capped at **3 segments (459 characters)**; longer bodies are cut with `...`.

## Who sees and changes what

- School: `GET /v1/tenants/{tenantId}/sms` (status: configured, monthly limit, used, remaining) for anyone holding one of
  `resource.announcement.write`, `resource.finance.write`, `identity.accounts.manage`.
  `GET /v1/tenants/{tenantId}/sms/messages` (the log, newest first, cursor paging, filter by purpose) for full school administrators
  (`identity.accounts.manage`). Phone numbers in the log are masked except the last 3 digits.
  `GET /v1/tenants/{tenantId}/sms/preferences` (`{ payment_receipts }`, same readers as the status) and `PUT` with the same body (full
  school administrators, `identity.accounts.manage`; audited as `sms.preferences.updated` with the old and new value; the same value
  answers `changed: false` and writes nothing).
- Platform (Figbloom): `GET /v1/platform/sms` (configured, Celcom balance when it can be read, every school's limit and this month's
  usage; `platform.billing.read`) and `PUT /v1/platform/schools/{schoolId}/sms-limit` `{ monthly_limit }` (`platform.billing.manage`,
  recent sign-in, audited).

## The four texts

1. **Fee invoices** (`POST .../invoices/{id}/send`, `POST .../terms/{termId}/invoices/send`): the SMS channel goes through the SMS
   service (limit, log, Celcom). The response's `external_outcomes` keeps its shape; SMS outcomes say `sent`, `failed`,
   `not_configured` or `refused_limit`. The web window reports what really happened and only ticks SMS when SMS is available.
2. **Announcements**: publishing with the `sms` channel enqueues job `announcement.sms`; the worker sends to the guardians of the
   audience (whole school, parents, class, year group; staff and learners are never texted), one text per distinct phone, and writes a
   `communications_announcement_deliveries` row with the counts. The composer shows how many phones it reaches and how many texts the
   school has left this month. Built in slice S2 (migration `200_announcement_sms.sql`): `src/modules/communications/announcementSms.ts` is the
   job, the composer's count is the additive `sms` part of `GET .../communications/announcements/reach`
   (`communications_announcement_sms_reach()`), and a guardian is texted at `guardians.phone` only (`alt_phone` is not used, like the fee invoice).
3. **Sign-in invitations by text** (migration 202, built): a guardian invitation by `sms` (single or bulk) is texted to the guardian's phone
   with the link `${ACCOUNT_LINK_BASE_URL}/accept-invite?token=...` when SMS is configured, that web address is set and the school has texts
   left (purpose `invitation`, `dedupeKey` `invitation:<id>`, stored with `[link]`, one `sendSms` call per bulk batch, 2 segments each).
   A text Celcom accepted marks the invitation delivered and NO code is returned (`delivery: "sms_sent"`, `phone_hint`); otherwise the
   one-time code is shown to the issuer as before, with `sms_reason`. A texted link may make an account with no session (e-mail NULL,
   parent `PT-` login ID, password chosen by the parent); the accept answer carries `login_id` and `school_code`, and the login ID is texted
   (`dedupeKey` `invitation-login:<id>`, never the password). A code handed over by hand still needs a signed-in person.
   **Drivers too** (migration 204): a driver invited by phone (`POST .../invitations` with `phone`, `docs/ACCOUNT-LIFECYCLE.md` "Drivers
   invited by text") gets the same kind of link text (`dedupeKey` `staff-invitation:<id>`, `guardian_id` NULL) and, on acceptance, a
   `DR-` login ID text (`staff-invitation-login:<id>`). A driver's text that does not go revokes the invitation instead of handing a code
   over. These are the only texts to staff: a sign-in invitation, never announcements or invoices.

4. **Payment receipts** (migration 207, `src/modules/finance/paymentReceipt.ts`): `POST .../finance/payments` (a payment recorded by hand,
   including one that confirms a parent's proof) and `POST .../finance/bank-reconciliation/lines/{lineId}/match` with an `invoice_id`
   (records a bank payment). Inside the payment's own transaction the receipt is prepared: the text, one item per distinct guardian phone
   (`guardians.phone` of the learner's live guardians; two guardians sharing a number get one text), and an in-app notice
   (`finance.payment.received`, category `finance`, channels in-app and push) to each live parent account found by
   `finance_invoice_notice_users` (203), which commits with the payment. After the commit the texts go through `sendSms`
   (purpose `payment`, `source_id` = the payment, `dedupeKey` `payment:<payment id>:<phone>`). Nothing is texted when the school's
   switch is off. The answer carries `receipt` (`texts_on`, `in_app_queued`, `guardians_without_phone`, and the text counts); a text that
   cannot go never fails the payment. A replayed request (same `Idempotency-Key`) and a bank line tied to an existing payment tell nobody.
   The text, after "<School>: ": `Payment of KES 5,000 received for Jane Wanjiru (Adm 1234), M-Pesa QWE12ABC34. Term 1 2027 balance:
   KES 12,000. Thank you.` (`... Term 1 2027 fees are fully paid. Thank you.` when the invoice is cleared; a reference is cut to 24
   characters). Online M-Pesa prompts (`finance_worker_settle_payment`) do not send a receipt yet.

## Not in the first version

Delivery reports (`getdlr`), replies, opt-out handling, texts to staff (other than a driver's sign-in invitation, migration 204),
phone-app screens for the SMS pages, and a retention rule for `sms_messages`.

## Code

`apps/api/src/modules/sms/` (import everything from `modules/sms/index.js`). Slices S2-S5 build on this interface; it is meant to stay stable.

| Export | What it is |
|---|---|
| `sendSms(run, items, opts?)` | The one call most features need: reserve, deliver, record. Returns `{ outcomes, counts, segmentsSent }`; `outcomes[i]` is the answer for `items[i]` (`status`: `sent`, `failed`, `refused_limit`, `not_configured`, `invalid_number`, `duplicate`; plus `messageId` (the log row, null for a duplicate), `segments`, `errorCode`, `providerMessageId`). Never throws for a provider problem; throws only for a database error or an empty text. |
| `reserveSms(tx, items, opts?)` / `deliverQueuedSms(reservation, provider?)` / `recordSmsResults(tx, results)` | The three steps of `sendSms`, for a caller that wants its own flow. `reserveSms` and `recordSmsResults` run inside a tenant transaction; `deliverQueuedSms` must run with none open. |
| `smsStatus(tx, tenantId, figbloomProvider?)` | `{ configured, monthly_limit, used_this_month, remaining, account, provider, sender_id, limit_applies }` (what `GET /sms` returns; on a school's own account `limit_applies` is false and `remaining` is 10000000). Use it for "this reaches N phones, the school has M texts left". |
| `listSmsMessages(tx, ...)` | The log page behind `GET /sms/messages` (phones masked). |
| `smsRunnerForRoute(pool, tenantId, userId)` | The `TenantRunner` a route passes to `sendSms`. |
| `type TenantRunner = <T>(fn: (tx: Tx) => Promise<T>) => Promise<T>` | Opens one tenant transaction per call. `sendSms` calls it twice, never while Celcom is being called. |
| `getSmsProvider()` / `setSmsProviderForTesting(p \| null)` / `SmsProvider` / `CelcomSmsProvider` / `NotConfiguredSmsProvider` | The configured provider (from `CELCOM_SMS_CONFIG`, else the three variables; `NotConfiguredSmsProvider` when unset). Tests install a fake and **never call the real Celcom API**. |
| `normaliseKenyaPhone`, `maskPhone`, `prepareSmsBody`, `segmentCount`, `cleanToGsm7` | Phone and text helpers (GSM-7 cleaning, 160 / 153 segments, cap at 3 with `...`). |
| `DEFAULT_SMS_MONTHLY_LIMIT` (1000) | Used when a school has no settings row. |

An item is `{ purpose, phone, text, logBody?, prefixSchool?, guardianId?, sourceId?, dedupeKey? }`; `opts` is `{ createdBy?, provider? }`.

- `phone` is the guardian's number as stored (any Kenyan format); anything unusable becomes `invalid_number` and is never sent.
- `text` gets "`<School name>: `" in front unless `prefixSchool: false` (the fee invoice text already starts with it).
- `logBody` is what is stored instead of `text` (same prefix): a sign-in invitation passes its text with the link replaced by `[link]`, so the one-time token is sent but never stored.
- `dedupeKey`: at most one text per key in a school, ever (also across failures: a `failed` or `refused_limit` row keeps its key, so a caller that wants a retry uses a new key). A repeat gets outcome `duplicate`, no row, no send. Build it from what makes the text unique, for example `announcement:<id>:<phone>`.
- Order of refusal: `invalid_number`, then `not_configured`, then `refused_limit`. Only `queued` and `sent` rows count toward the limit.

**From a route** (as the invoice send does):

```ts
const result = await sendSms(smsRunnerForRoute(pool, tenantId, auth.user.id), items, { createdBy: auth.user.id });
```
Do the permission check and any other database work in the request's own transaction first, then call `sendSms` after it has committed (it opens its own short transactions).

**From a worker job** (`announcement.sms`):

```ts
async function handler(ctx: JobContext) {
  const items = await ctx.inTenant((tx) => buildItems(tx, ctx.payload)); // read guardians, classes, ... (worker has SELECT)
  const result = await sendSms(ctx.fenced, items, { createdBy: ctx.enqueuedByUserId });
  await ctx.fenced((tx) => writeDeliveryRow(tx, result.counts));
}
```
`ctx.fenced` proves the job still holds its lease before each of the two transactions. A job that is retried after a crash is safe if every item has a `dedupeKey`: texts already reserved come back as `duplicate`. A text that crashed between reservation and delivery stays `queued` and keeps counting against the month (the safe side); no sweeper exists yet.

**Database objects** (migration 199; 207 adds the `payment` purpose and `sms_school_preferences`): `sms_settings` (read-only for the app and worker), `sms_messages` (insert and `queued` -> `sent`/`failed` only), `sms_tenant_display_name()`, `platform_sms_overview(uuid, integer)`, `platform_sms_limit_set(uuid, integer)`, job types `announcement.sms` and `attendance.absence_notice`. The worker already reads `guardians`, `guardian_links`, `class_memberships`, `classes`, `learners` and `attendance` (091, 194): nothing more is needed for the announcement job.

**Deviations from the first draft of this document** (all deliberate): the settings row is seeded for every school and the runtime roles have only `SELECT` on it (so a school can never raise its own limit by inserting or updating a row); there is no `FOR UPDATE` (a per-school advisory lock does the serialising); a trigger stops a sent text being turned into a failed one; the default limit is 1,000, not 0; absence notices are in-app, not texts.

## A school's own account (migration 211)

A school can send through its own Celcom or Onfon account instead of Figbloom's: the design, the owner decisions, the data, the code and
the HTTP contract are in `docs/SMS-SCHOOL-ACCOUNTS.md`. In short:

- Figbloom staff (super administrators, recent password) save the provider, sender name and keys in the platform console
  (`PUT /v1/platform/schools/{schoolId}/sms-connection`); the keys are stored encrypted (`MPESA_CREDENTIALS_KEY`) and never returned.
  `POST .../sms-connection/test` asks the provider for its balance; only after an `ok` are the school's texts sent through it.
- While a school has an own account (saved, not disconnected) its texts go ONLY through it: untested or unreadable keys mean the texts
  are recorded `not_configured` / `failed`, never sent through Figbloom's account. Disconnecting puts the school back on Figbloom's
  account and its monthly limit.
- Figbloom's monthly limit does not apply to a school's own account, and its texts are not counted in `platform_sms_overview` or billed
  (`sms_messages.account` is `figbloom` or `school`, `provider` is `celcom` or `onfon`); `GET /v1/platform/sms` shows each school's
  `own_account` and its own-account use this month.
- The sending code asks per school (`smsForTenant`, `src/modules/sms/source.ts`) inside the reservation transaction, so Figbloom's
  provider (`getSmsProvider()`) is only ever used for a school with no connected row.
