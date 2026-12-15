# A school's own M-Pesa connection (Daraja)

Migration 176. Owner decision (2026-12-14): **every school uses its own Safaricom Daraja credentials and its own paybill.** The money a parent
pays goes straight to the school's paybill; the platform never holds it and never pays a school out.

## What a school enters

Its **paybill** (5 to 7 digits) and, from its own Daraja app, the **consumer key**, the **consumer secret** and the **passkey** Safaricom
issued for that paybill, plus the **environment** (`sandbox` or `production`). Paybill only for now: a till needs a store number and a
different Daraja transaction type (`CustomerBuyGoodsOnline`), which is not built.

The paybill entered here is the school's *Daraja* shortcode. It is not read from the school profile's display paybill
(`payment_paybill`, `SCHOOL-PAYMENT-DETAILS.md`), which only tells parents where to pay by hand; the two are normally the same number but
nothing makes them so.

## Operations (all `resource.finance.administer`, the school's finance administrator)

| Operation | What it does |
|---|---|
| `GET /v1/tenants/{id}/finance/mpesa/connection` | `connected`, `verified`, the paybill, the environment, the last test. Never a secret. |
| `PUT .../finance/mpesa/connection` | Connect or replace. Needs a recent sign-in (`reauth_required`). Encrypts the three secrets. **Any save clears the proof** (`verified_at` is set to NULL), so the connection must be tested again. |
| `POST .../finance/mpesa/connection/test` | Asks Safaricom for an access token with the stored key and secret, and nothing else: **no money moves**. `ok` sets `verified_at`; `auth_failed` (Safaricom answered 400 or 401) clears it; `unreachable` changes nothing. |
| `DELETE .../finance/mpesa/connection` | Disconnect. Needs a recent sign-in. The three secrets are set to NULL; the row stays (finance tables are never deleted from) with the paybill and who and when. |

Refused with 409 while a payment prompt is still in progress: changing the paybill or the environment, and disconnecting (its status could no
longer be asked of Safaricom). `environment: production` is refused (400) unless the API itself runs with `APP_ENV=production`.
A deployment with no `MPESA_CREDENTIALS_KEY` (or with `PAYMENT_PROVIDER=payhero`) answers `available: false`, and saving or testing answers
`503` with the code `not_configured`.
Every member's `GET /v1/tenants/{id}` also says `mpesaPromptAvailable` (a plain boolean): true only for a connected, tested school. That is
what the phone and web use to decide between "Pay with M-Pesa" and "How to pay".

## What the platform does with it

| Call | Which credentials |
|---|---|
| `POST .../finance/mpesa/prompts` (a parent or learner pays) | The school's, and only if it is connected **and tested**; otherwise `503 M-Pesa payments are not set up for this school yet`, and Safaricom is not called. |
| `POST .../finance/payments/{id}/mpesa-reconciliation` (the office checks a prompt) | The school's, if it is still connected. |
| `POST /v1/mpesa/callback` | The callback is one platform URL (`MPESA_CALLBACK_URL`, with the secret `MPESA_CALLBACK_SECRET` in it: ours, not the school's). The school is found from the `CheckoutRequestID`, and the result is **confirmed with that school's credentials** (STK query) before anything is credited. A forged callback therefore still credits nothing. |
| The `mpesa.stk_settle` worker job | The school's, read by `figbloom_worker` under row security (SELECT only). |

The Daraja call is made **between** database transactions, never inside one. Only the short read of the school's row happens inside the
school's own transaction.

## Storage and encryption

`finance_mpesa_connections`, one row per school, forced RLS, `figbloom_app` SELECT/INSERT plus column-level UPDATE, `figbloom_worker`
SELECT only, no DELETE for anyone. See `RLS-CATALOGUE.md`.

The three secrets are AES-256-GCM sealed (`v1.<iv>.<tag>.<ciphertext>`):

- the key is derived (HKDF-SHA-256, label `mpesa-connection-secret:v1`) from **`MPESA_CREDENTIALS_KEY`**, which is not in the database;
- each value is bound (additional authenticated data) to its school and its column, so a value copied to another school or column does not
  open; that school's M-Pesa then stays off rather than failing open;
- the secrets are never returned, logged, put in an audit event, or put in an error. Validation errors never echo a submitted value.

Audit kinds (all shown in the school's own audit log under *financial*, with no secret in them): `finance.mpesa.connection_saved`,
`finance.mpesa.connection_tested`, `finance.mpesa.connection_removed`.

## Configuration and deploy

| Variable | Where | Notes |
|---|---|---|
| `MPESA_CREDENTIALS_KEY` | API **and worker**, the same value | At least 32 characters. Optional: unset means no school can connect (`available: false`, connecting answers 503) and nothing else changes. **Losing or changing it makes every school's saved credentials unreadable**: each school must enter them again. |
| `MPESA_CALLBACK_URL`, `MPESA_CALLBACK_SECRET` | API | Needed for any prompt. `MPESA_CALLBACK_URL` must be https outside local and test. |
| `MPESA_CONSUMER_KEY`, `MPESA_CONSUMER_SECRET`, `MPESA_SHORTCODE`, `MPESA_PASSKEY`, `MPESA_ENV` | | **No longer read** by the Daraja gateway. A school that has not connected can never send a prompt through someone else's paybill. (`PAYMENT_PROVIDER=payhero` is unchanged: one PayHero account for every school.) |

**In `infra/`:** `SchoolsApiData-<stage>` provisions `figbloom/schools-api/mpesa-credentials-key` and `figbloom/schools-api/mpesa-callback-secret` (both retained on stack deletion), and `SchoolsApi-<stage>` passes `MPESA_CREDENTIALS_KEY` to both the API and worker tasks alongside `MPESA_CALLBACK_SECRET` and `MPESA_CALLBACK_URL` (`https://<apiDomain>/v1/mpesa/callback`) to the API task. Deploy the stacks so production receives these values.

## Not verified

- **No run against Safaricom's sandbox yet.** Everything here is tested against a stubbed Safaricom (`test/mpesaConnection.test.ts`). The
  end-to-end run (prompt, PIN on a phone, callback, balance) is still to do. The sandbox has taken **real money** from a real phone in testing:
  never describe it as free.
- That Safaricom answers a refused key or secret with 400 or 401 on the token request is from Daraja's documentation, not from a call.
- The passkey and the paybill are **not** proved by "Test connection"; only a real prompt proves them. A wrong passkey shows up as a refused
  prompt (502, `finance.mpesa.prompt_failed` with the response code). A first prompt of KES 1 to the bursar's own phone is the practical check.
- The callback's rate and retry behaviour under Daraja are still unmeasured (`MPESA_CALLBACK_RATE_*` in `config.ts`).

## Not built

Till (Buy Goods) numbers; a platform-console way for Figbloom staff to enter a school's credentials (the school's own finance administrator
does it); retrying the STK query on a Daraja 429 (the Supabase functions do); the phone screen.

## The screen

The web build's **Connect M-Pesa** page is `admin/mpesa` (`apps/web/src/screens/admin/MpesaConnection.tsx`), opened from a line at the top of Fees.
It never shows a saved secret: the form is always empty, and replacing a connection means entering the paybill and all three secrets again (the
paybill and environment are filled in, being public). A save runs "Test connection" at once. The secrets live only in the form's state and are
cleared when a save is accepted.

## What parents and learners see

The "Pay with M-Pesa" button on the web (parent Home, parent Fees, student Fees) and on the phone (Fees, parent Home) follows the school's own
`mpesaPromptAvailable` (`packages/shared` `fetchMpesaPromptAvailable`): true only for a connected, tested school. Until the answer arrives, and for any
school without one, the family sees "How to pay" and the school's own paybill, till and bank details. The capability `mpesaPrompt` is `true` on the API
build (the API can send a prompt); the school decides.
