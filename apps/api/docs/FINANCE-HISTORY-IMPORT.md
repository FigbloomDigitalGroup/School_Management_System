# Finance history import: design and security-review note

Written 2026-12-06 against `origin/dev-joe` at `eb8bb9cd` (worktree `sms-wt/finance-import-design`). **Design only.** No code, no
migration, no database was run or changed to write this. Nothing here is built, and no human has reviewed it. It answers
`docs/handoffs/REPLACE-SUPABASE-PLAN.md` section 5.3 ("dated finance import", decision R5: approved in shape, security
review first) and is the review that section asks for. It is written to be read by the owner, by Mike, and by a reviewer
who has not seen the earlier work.

No real name, amount or school appears anywhere in this note. There was no real data to read. Every figure about size is an
estimate and is marked as one.

## 0. Read this first: what the reading changed

The brief and the plan assume five things that the real schemas do not support exactly. Each is spelled out below, but the
owner should know them before anything else.

| # | The assumption | What the code says | Consequence |
|---|---|---|---|
| 1 | "Receipt numbers" are a thing to preserve | **Neither system has a receipt-number sequence.** On Supabase a "receipt" is the M-Pesa code (`payments.mpesa_receipt`) or the text `<method> <reference>` (`receiptRef`, `packages/shared/src/fees.ts:127`). The API has the same two fields (`mpesa_receipt`, `reference`) and generates nothing. | The thing to carry is the **code or reference the office typed or Safaricom sent**, plus the payment's own date. No school will "lose a receipt number" because none was ever issued. If schools expect a numbered receipt book, that is a new feature, not part of this import. |
| 2 | An invoice has lines and a "billed on" date | A Supabase invoice is **one total per learner per term**, with **no lines and no created-at column** (`fee_invoices`: total, paid, due date, status, charges total). The family's "breakdown" is recomputed on screen from the term's fee items. | The API's lines must be reconstructed, and the day an invoice was made **cannot be kept** (section 4.2). |
| 3 | "One transaction per school" | The API's HTTP limits (64 KiB body, 30 s request, 5 s identity statement timeout, `API-CONVENTIONS.md`) cannot carry a school with hundreds of thousands of payments in one request. | The unit becomes **one transaction per batch of whole invoices**, one **marker per school** that is open, then closed for good, with a verify step in between (section 5). This is a deviation from the approved shape and needs the owner's yes (question O1). |
| 4 | "Invoices exist only through a term billing run" is a database rule | It is **application code only**. The database has no trigger requiring a billing run; `billing_run_id` is a plain nullable column with no table behind it (`037_finance_core.sql`). The rules the database does enforce are: server stamping of payment times, the balance cap on manual payments, derived totals, lines-before-payments, whole shillings and the unique receipt. | The import does not need to "bypass the billing run". It needs a narrow exception to **one trigger** (`finance_payments_guard`), not a general bypass (section 5.3). |
| 5 | The API's current security model can host this as written | It cannot, in four places (section 6.2): the runtime role, the 300-second re-authentication window against a multi-hour run, the "posted records are never deleted" rule against any discard function, and the copy tool holding the two-step secret next to the password. | Each has a smallest acceptable change in section 6.2. None is optional. |

## 1. Scope and words

- **Money units.** Supabase columns end in `_cents`, the API's in `_minor`. Both are integer hundredths of a shilling (KES 10,000
  is 1,000,000). **No conversion is needed.** Never use floating point; never round (section 4.2).
- **Currency.** The API accepts `KES` only (`CHECK (currency = 'KES')` on every finance table). A Supabase school has a `country`
  (`tenants.country`, default `KE`) and the web formats money by it, so a non-Kenyan school may hold another currency. Such a
  school's money cannot be carried: reason code `school_currency_not_kes`. The inventory must count schools by country.
- **Import actor.** The platform super administrator who runs the import. Where the API requires a user on a row that Supabase
  recorded against a staff profile, the actor is used (section 3).
- **In scope:** school fee history: fee items, invoices (with lines and adjustments), charges, payments. **Adjacent, not part of
  the import function:** a school's payment instructions (`tenants.payment_*`, API migration `142`, `SCHOOL-PAYMENT-DETAILS.md`),
  bursar signatures on invoices and receipts (gated, wait for G1), and **Figbloom's own invoices to schools**
  (`platform_invoices`, `CHANGELOG.md` says they need a separate transfer). These are listed in section 4.1 so nothing is lost
  silently.

## 2. The Supabase side (from the real schema)

Sources read: `supabase/migrations/` (194 files; the finance ones listed below), `supabase/functions/mpesa-callback`,
`mpesa-stk-push` (comments and structure, not every line), `packages/shared/src/fees.ts`, `parentData.ts`. The hosted
production database's applied migration level was **not** checked (section 9).

### 2.1 Tables

| Table | Migration | Columns that matter | Notes |
|---|---|---|---|
| `fee_items` | `20260901000000`, `20260924030000`, `20261104340000` | `id`, `tenant_id`, `term_id`, `name`, `amount_cents` (> 0), `applies_to` (`all`, `boarders`, `day`, `form_level`), `form_level` (1 to 12), `level` (class level, added Sept 24; null means "every class with that year number") | The term's **fee structure**. No creator, no created-at, no active flag. A whole-shillings CHECK was added `NOT VALID`, so **old rows may hold cents**. |
| `fee_invoices` | `20260901000000`, later | `id`, `tenant_id`, `student_id`, `term_id`, `total_cents`, `paid_cents`, `charges_cents`, `due_on`, `status`; `unique (student_id, term_id)` | One per learner per term. `total_cents` already **includes live charges** (`charges_cents` is the part of it that is charges). No lines. **No created-at.** `status` is stored and refreshed nightly (`refresh_invoice_statuses`, pg_cron 21:15 UTC). |
| `payments` | `20260901000000`, `20261022000001` | `id`, `tenant_id`, `invoice_id`, `amount_cents` (> 0), `method` (`mpesa`, `bank`, `cash`, `cheque`), `msisdn`, `checkout_request_id` (unique), `mpesa_receipt` (unique, global), `reference`, `status` (`pending`, `success`, `failed`, `cancelled`, `timeout`), `failure_reason`, `recorded_by` (profile), `created_at`, `completed_at` | One row **is** the M-Pesa transaction, the manual receipt and the failed attempt. Money moves only on `success`. No updated-at, no soft-delete column. |
| `fee_charges` | `20261028200001` | `id`, `invoice_id`, `student_id`, `amount_cents`, `reason` (1 to 200), `issue_id` (inventory issue), `created_by`, `created_at`, `voided_at`, `voided_by`, `void_reason` (1 to 200) | A one-off amount added to a learner's current-term invoice (lost or damaged item). **The only void concept in finance.** |
| `payment_proofs` | `20260903000001`, `20261027100000`, `20261103300001` | `invoice_id`, `uploaded_by`, `file_path`/`file_name` or `sms_text`, parsed `txn_*` fields, `status` (`pending`, `confirmed`, `rejected`), `reviewed_by`, `reviewed_at`, `rejection_reason` | A family's evidence of a payment. Never deleted. A code is unique per school among live proofs and recorded payments. |
| `signature_requests`, `signatures` | `20261027050000`, `20261028200002` | `doc_kind` includes `fee_invoice` and `payment_receipt` | Bursar e-signatures. Not money; see 4.1. |
| `tenants` (payment columns) | `20260907000000` | paybill, till, bank details, notes | How the school asks to be paid. |
| `audit_events` (category `financial`) | `20261104000000` and earlier | event text, `metadata` (invoice id, from/to cents, reason) | The **only** record of an invoice total being adjusted and why. Contains learner names in the text. Owner decision (plan 5.2): audit history is **not imported**. |
| `overpaid_invoices` (view) | `20261103400000` | invoices where `paid_cents > total_cents` | Read model for the office. |

There is **no** table for M-Pesa callbacks, transactions, credits, waivers, discounts, bursaries, refunds, reversals,
statements or balances. The edge function `mpesa-callback` does not store callbacks: it settles the matching `payments` row and
logs a payment id and a result code. Waivers and bursaries "aren't in the app" (comment in `20261103500000`): a school that
waives fees lowers the total with `adjust_invoice_total` and a typed reason, and that reason lives only in the audit log.

### 2.2 How a balance is computed today

1. **Stored, trigger-maintained columns, not recomputed.** `apply_payment` (after insert or update on `payments`) adds a payment's
   amount to `fee_invoices.paid_cents` the first time its status becomes `success`. `apply_fee_charge` adds or removes a charge
   from `total_cents` and `charges_cents`. `adjust_invoice_total(invoice, new total, reason)` sets `total_cents` (never below
   what is paid or charged) and writes an audit event with the old and new figures.
2. **Direct edits are refused for everyone except the service role and the triggers' own nested updates**
   (`guard_invoice_payment_fields`, `guard_invoice_charges`, `guard_invoice_total`). The service role is exempt, so
   **`paid_cents` can in principle disagree with the sum of successful payments**. Whether any live invoice does was not
   checked (section 9).
3. **The balance on every screen is `max(total_cents - paid_cents, 0)`** (`parentData.ts:292`). An overpayment is therefore
   invisible in the balance; it is `paid_cents - total_cents` and is listed by `overpaid_invoices`.
4. **No carry-forward.** Each term has its own invoice. An unpaid balance stays on the term it belongs to. The parent screen shows
   the current term's invoice; older balances are an office matter.
5. **Overpayments** arise when two payments cross (an M-Pesa prompt settles after the balance fell). The payment is applied in
   full and an audit event records the excess (`20261103400000`). A manual payment above the balance is refused
   (`record_payment`).
6. **Whole shillings** since 4 Nov (`20261104340000`): manual payments, charges and total adjustments; a manual payment may be
   cents only if it is exactly the remaining balance. **Older rows may hold cents.**

### 2.3 How receipt numbers are made

They are not made. `receiptRef(p)`: the M-Pesa code if there is one, else `<method label> <reference>`, else the method label.
The M-Pesa code comes from Safaricom (`MpesaReceiptNumber` in the callback) or is typed by the office into `record_payment`
(upper-cased, no format check). Bank slip and cheque references are checked for repeats **on the same invoice only**, since
`20261104300000` (FIG-1328); before that, repeats could exist.

### 2.4 What is soft-deleted, voided or reversed

| Thing | State |
|---|---|
| Fee charge | `voided_at` set, with a reason; the invoice total falls by the amount (refused if already paid for). Rows are never deleted. |
| Payment | Never reversed. Failed, cancelled and timed-out attempts stay as rows with no money effect. A refund done outside the app is invisible. |
| Proof | `rejected` keeps the row. |
| Invoice | Hard delete only, and only while nothing hangs off it (`20261103300000`). **Before that migration an invoice delete cascaded and erased its payments**; whether any school lost history that way is not knowable from the schema (the audit log may show it). |
| Fee item | No archive column; whether the office can delete one was not checked. Invoices keep their totals either way. |

### 2.5 What a school sees

- **Family (Fees page, `screens/parent/Fees.tsx`, `parentData.ts`):** the term's fee items, the balance, the standing
  (unvoided) charges, and a **Receipts** table: Date, Reference, Amount (and "Signed for the school" when signatures are on).
  The date is the first ten characters of the ISO time `completed_at ?? created_at`, i.e. **the UTC date**, formatted short.
  The Home fee card says "KSh N credit" for an overpaid invoice (`credit`, `overpaidCents`).
- **Office (`screens/admin/Fees.tsx`):** invoices per learner with total, paid and balance, payments, the proof queue, charges,
  the overpaid list and the billing run. The office screens were **not read line by line** (section 9); whether they show the
  phone number or "recorded by" is unknown.
- **No PDF statement was found on the Supabase side** (not searched exhaustively). The API has invoice PDF and delivery code
  (`modules/finance/invoicePdf.ts`, `invoiceDelivery.ts`) that has no Supabase counterpart.

### 2.6 What could not be determined

See section 9. In short: nothing about real data, the hosted migration level, whether any school is outside Kenya, whether
`paid_cents` agrees with payments, how many M-Pesa successes lack a valid code, and what the office screens show.

## 3. The API side

### 3.1 Tables and what the database enforces (migrations `037`, `038`, `040`, `044`, `045`, `047`, `061`, `131`)

All tables: composite `(id, tenant_id)` keys and foreign keys, `FORCE ROW LEVEL SECURITY`, one `FOR ALL TO figbloom_app` policy
on `tenant_id = app_current_tenant_id()`, a worker policy, an owner-only `FOR ALL TO PUBLIC` policy
(`current_user` = table owner) so migrations work, and `GRANT SELECT, INSERT` (no delete, truncate, references, trigger) to
`figbloom_app`, plus **column-level** `UPDATE` lists.

| Table | Money and shape rules |
|---|---|
| `finance_fee_items` | `amount_minor` > 0, **multiple of 100 (CHECK)**, scope in the same four values, `form_level` 1 to 12 only (no class `level`), `active` / `archived_at` pair (archive is one-way, trigger). `created_by` nullable. |
| `finance_invoices` | One **live** invoice per learner per term (partial unique index). `lines_minor`, `charges_minor`, `adjustments_minor`, `total_minor`, `paid_minor` are **derived by the `finance_invoices_recompute` trigger** from the child rows; the application cannot set them. `due_on` required. `billing_run_id` free uuid. `created_by` nullable. `created_at` has a default and is **not** stamped by a trigger. |
| `finance_invoice_lines` | One per fee item per invoice, `amount_minor` > 0 (no whole-shilling CHECK), **fee item required** (composite FK). Insert refused once the invoice has any payment (`finance_invoice_lines_guard`). |
| `finance_charges` | `amount_minor` multiple of 100, `reason` 1 to 200, **`created_by` required (a user)**, `voided_by` required with `voided_at`, `void_reason` 3 to 300 (Supabase allows 1 to 200). Optional `inventory_issue_id` (migration 131, composite FK, one active charge per issue). A void is final and refused if it would take the total below what is paid. |
| `finance_invoice_adjustments` | Append-only. `from_total_minor` must equal the current total (`FB409` otherwise), `to_total_minor` >= paid and >= charges, `to_total_minor` multiple of 100, reason 3 to 300, **`created_by` required**, `created_at` **stamped by the guard**. |
| `finance_payments` | `amount_minor` 1 to 1e11; method in the same four; status in the same five; shape CHECKs per method (mpesa with a phone needs amount >= 100 and whole shillings; mpesa without a phone needs a receipt; bank and cheque need a reference; cash may have none); receipt `^[A-Z0-9]{6,20}$`, **unique globally** (partial index); bank or cheque reference unique **per invoice** among successes (normalised); reference 1 to 60; phone `^254[17][0-9]{8}$`; `recorded_by` and `proof_id` nullable; `applied_minor` and generated `unapplied_minor` (migration 044). |
| `finance_payment_proofs` | `submitted_by` **required (a user)**; metadata-only files (no storage object yet); confirmed needs a payment, a reviewer and a review time. |
| `finance_mpesa_events`, `finance_mpesa_unmatched_callbacks`, `jobs` | Provider evidence and the settlement queue. **Nothing here can or should be written by an import** (a receipt is never synthesised: `045` header). |
| `finance_reconciliation_runs`, `_findings` | Reconciliation sweep output (section 3.5). |

### 3.2 The triggers: what is "immutable and stamped"

- `finance_payments_guard` (`037`, replaced in `040` and `044`; current body in `044`). On **insert**: locks the invoice,
  refuses a voided invoice and a currency mismatch; for `success` refuses an M-Pesa payment with no valid receipt, refuses an
  amount above the outstanding balance, refuses cents unless it is exactly the balance, then **overwrites `completed_at`,
  `created_at`, `updated_at` with `now()`** and sets `applied_minor = amount_minor`. On **update**: nothing but the pending
  prompt's own settlement may change, once.
- `finance_invoices_recompute`: totals and `paid_minor = sum(applied_minor)` of successful payments, recomputed on every touch;
  an invoice cannot move learner or term; a voided invoice is final; an invoice with payments or live charges cannot be voided.
- `finance_invoice_lines_guard`, `finance_charges_guard`, `finance_adjustments_guard`, `finance_fee_items_guard`: described above.
- No `DELETE` is granted to the runtime role on any finance table, and every foreign key is `ON DELETE RESTRICT`.
- **Precedent for a history exception:** migration `044` itself runs `ALTER TABLE finance_payments DISABLE TRIGGER
  finance_payments_guard` for one `UPDATE` (the `applied_minor` backfill) and enables it again, **as the migrator, inside a
  migration**. That is the only time the guard is bypassed, and it is not reachable at runtime.
- **What is application code only:** "invoices exist only through a billing run" (`POST .../billing-runs`, `billTerm` in
  `modules/finance/invoices.ts`; there is no `POST /invoices`), and "a payment cannot exceed the balance" **for office payments**
  (also enforced in the guard). The balance cap for an M-Pesa prompt does not exist: a prompt that settles late applies only
  `LEAST(amount, outstanding)` and records the rest as `unapplied_minor` (policy `044`).

### 3.3 Routes and docs

`apps/api/src/http/routes/finance.ts` (fee items, billing run, invoice void/charge/adjust, payments, M-Pesa prompts, proofs,
reconciliation, bank reconciliation, AI-helper settings) and `modules/finance/*`. Permissions: `resource.finance.read`,
`.write`, `.administer` (school administrators only). A **platform super administrator can act inside any school** with
`X-Tenant-Id` and then holds every school-admin permission (`PLATFORM-CONSOLE.md`), but cannot get past the guards above.
The family read (`modules/family/fees.ts`) returns, per invoice: totals, charges, payments with `created_at` and
`completed_at` as ISO times, and proofs. It does **not** return `unapplied_minor`, so an overpaid family sees balance 0 and no
credit (`CHANGELOG.md`, Unreleased, parent Fees entry). This matters for section 4.3.

### 3.4 Receipt numbering, modelling and what the server stamps

- **Receipt numbering:** none. `reference` and `mpesa_receipt` only; the invoice PDF module has no receipt number. A search of
  `modules/finance` finds no sequence generator.
- **Model:** invoice (learner, term) -> lines (fee item snapshot), live charges, adjustments -> total; each payment settles
  **exactly one** invoice (no multi-invoice allocation exists on either side); `applied_minor` is what reached the invoice,
  `unapplied_minor` what could not. There is **no learner-level credit, waiver, discount, refund or carry-forward object**.
- **Stamped by the server today:** payment `created_at`, `completed_at`, `updated_at`; adjustment `created_at`; every derived
  total; `applied_minor`; the audit rows. **Not stamped** (settable by anyone with `INSERT`): invoice `created_at`, charge
  `created_at`, line `created_at`, charge `voided_at`.

### 3.5 What an import must satisfy and what it must relax

| Constraint | Import must |
|---|---|
| Composite tenant FKs, `FORCE RLS` | **Satisfy.** Every id resolves inside the one school. |
| Fee item required on each line | **Satisfy** (fee items are imported first). |
| Lines before payments; lines only while no payments | **Satisfy** by order of insertion. |
| Whole shillings on fee items, charges, adjustments | **Satisfy**; a row with cents is blocked, never rounded (section 4.2). |
| `created_by` / `voided_by` required on charges and adjustments | **Satisfy** with the import actor. |
| Receipt format and global uniqueness; bank reference uniqueness per invoice | **Satisfy**; a failure is a blocked record. |
| Payment `created_at` and `completed_at` stamped `now()` | **Relax**, narrowly: honour the supplied times, in one guard branch (section 5.3). |
| Manual payment must not exceed the balance; cents only for the exact balance | **Relax**, same branch: apply `LEAST(amount, outstanding)` and record the rest as unapplied. |
| Invoice only through a billing run | **Not a database rule.** The import writes invoices through its own function; `billing_run_id` stays null. |
| Immutability after the fact | **Keep.** After the import closes, imported rows are as immutable as any other. |

**Reconciliation sweep interaction** (`modules/finance/reconciliation.ts`): `invoice_total_mismatch` cannot fire (totals are
derived); `overpaid_invoice` cannot fire if payments are applied capped (D6); the M-Pesa-evidence kinds fire only where
`finance_mpesa_events` rows exist (none will); `unapplied_payment` **will** fire once per overpaid payment, which is the
honest outcome. Acceptance test: after an import the sweep returns exactly those and nothing else.

## 4. The mapping: Supabase to the API

Reason codes are stable strings, used in plan output and in the blocked list (source id and code, **never a name**), as the
attendance section of `scripts/supabase-to-api/README.md` does.

### 4.1 Table to table

| Supabase | API | State |
|---|---|---|
| `fee_items` | `finance_fee_items` | **Carried**, per term, in dependency order (first). |
| `fee_invoices` | `finance_invoices` + `finance_invoice_lines` + (when needed) one `finance_invoice_adjustments` | **Carried.** The invoice is the unit of a batch. |
| `fee_charges` | `finance_charges` | **Carried**, voided ones too (D11). |
| `payments` with `status = 'success'` | `finance_payments` | **Carried**, with original times (D7). |
| `payments` with `status` pending | nothing | **Blocks the school** until none is pending (`pending_prompt`): it might still settle. |
| `payments` failed, cancelled, timeout | nothing | **Not carried** (no money moved); counted in the report (D7). |
| `payment_proofs` | nothing | **Not carried** (D5). Pending ones must be settled by the office before the freeze. |
| `signatures` of kind `fee_invoice`, `payment_receipt` | nothing | **Cannot be kept yet** (G1 not built). The import map (4.4) keeps the invoice and payment ids so a later signature copy can find them. |
| `audit_events` | nothing | **Not imported** (owner decision). The import writes its own events. |
| M-Pesa callbacks, transactions | nothing | **Do not exist as tables.** Nothing is invented for `finance_mpesa_events`. |
| `tenants.payment_*` | school payment details | **Adjacent**; the tool README says "not carried"; carry it by the API's own route (slice F12). |
| `platform_invoices` | `platform_invoices` | **Out of scope**, a platform-level copy (CHANGELOG). |

### 4.2 Field by field

**`fee_items` -> `finance_fee_items`**

| Supabase | API | Notes |
|---|---|---|
| `id` | map only | |
| `term_id` | `term_id` | Via the tool's ledger (`mig:term:<id>`). Term not copied: block `term_not_copied`. |
| `name` | `name` | Trimmed; empty or over 120: `fee_item_name`. |
| `amount_cents` | `amount_minor` | Same number. Not a multiple of 100: **blocked** `fee_item_cents` (the API's CHECK; the Supabase CHECK is `NOT VALID`). |
| `applies_to`, `form_level` | same | Same four scopes. |
| `level` (class level) | **not kept** | The API item has no level. If the school has classes of more than one level with the same year number, the item would apply to both: block `fee_item_level_ambiguous`. Otherwise carried and the loss is counted. Whether API classes carry a level was **not checked** (section 9). |
| (none) | `active` / `archived_at` | Items of terms that ended before the import are inserted archived, others active (D10). |
| (none) | `created_by`, `created_at` | `created_by` null; `created_at` is the import time. |

**`fee_invoices` -> `finance_invoices`, lines, adjustment**

| Supabase | API | Notes |
|---|---|---|
| `id` | map only | |
| `student_id` | `learner_id` | Via the ledger (`mig:learner:<id>`). A learner that was not copied (no gender, etc.): block `learner_not_copied`. **This is how a blocked learner blocks the whole school's finance.** |
| `term_id` | `term_id` | As above. |
| `due_on` | `due_on` | Same day. |
| `total_cents` | derived | `lines + live charges + adjustment`, **must equal** `total_cents` exactly; else the invoice is refused `balance_mismatch`. |
| `charges_cents` | derived from charges | Checked equal to the sum of its live charges; else `source_inconsistent_charges`. |
| `paid_cents` | derived from payments | Checked (see 4.3): `applied + unapplied = paid_cents`; else `source_inconsistent_paid`. |
| `status` | derived by the API | Not copied. Compared in the report with the same rule (`finance_invoice_status`); a one-day difference near midnight is possible (Supabase uses the database date, the API the school's). |
| (none) | lines | One `finance_invoice_lines` row per fee item that applies to the learner **by the same rule Supabase's own breakdown uses** (`itemsForStudent`: scope, boarding, class year), sent by the tool as fee-item source ids; the **server takes name and amount from the fee item**, never from the request. |
| (residual) | one `finance_invoice_adjustments` row | `total_cents - sum(lines) - live charges`, when not zero (D4). Reason: a fixed sentence ("carried from the previous system"), never free text from the old audit log. Created only through the import function, `created_at` = import time (the original time is not known). A residual with cents cannot be an adjustment (CHECK): carry it as an extra line instead; never round. |
| (none) | `created_at` | **Cannot be kept**: Supabase has no invoice date. The import time is used (D13). |
| (none) | `billing_run_id`, `created_by` | Null. |

**`fee_charges` -> `finance_charges`**

| Supabase | API | Notes |
|---|---|---|
| `invoice_id` | `invoice_id` | |
| `amount_cents` | `amount_minor` | Cents: block `charge_cents`. |
| `reason` | `reason` | Same bounds. |
| `issue_id` | `inventory_issue_id` | Kept only if that inventory issue was copied (ledger); otherwise null and a warning counted. The charge text keeps the reason. |
| `created_by` | `created_by` | **Cannot be kept** (no API user exists for a staff profile at cutover): the import actor. |
| `created_at` | `created_at` | Kept (the API does not stamp it). |
| `voided_at`, `void_reason` | same | Kept. A reason of 1 or 2 characters is blocked `void_reason_short`, never padded, unless the school supplies one in the overrides file. |
| `voided_by` | `voided_by` | The import actor (required by the API). |

**`payments` (success) -> `finance_payments`**

| Supabase | API | Notes |
|---|---|---|
| `id` | map only | |
| `invoice_id` | `invoice_id` | |
| `amount_cents` | `amount_minor` | Cents are allowed through the history branch (older manual payments may have them). |
| `method` | `method` | Same four values. |
| `mpesa_receipt` | `mpesa_receipt` | Must match `^[A-Z0-9]{6,20}$`: else `mpesa_receipt_format`. An M-Pesa success with **no** receipt: `mpesa_receipt_missing` (the API refuses to credit without one). A repeated code (anywhere in the API): `receipt_duplicate`. |
| `reference` | `reference` | 1 to 60 characters: else `reference_length`. A bank or cheque reference repeated on one invoice: `bank_reference_duplicate`. A non-cash payment with no reference: `reference_missing`. |
| `created_at`, `completed_at` | `created_at`, `completed_at` | **Kept to the second.** `completed_at` null on a success: use `created_at` (the Supabase screen shows `completed_at ?? created_at` too). Completed before it was created, or later than the extract time: `payment_time_implausible`. |
| `status` | `success` | Only successes. |
| `msisdn` | **not kept** | Data minimisation: a payer's phone is not needed for a receipt, and the Supabase receipt table does not show it (D9). |
| `checkout_request_id`, `failure_reason` | **not kept** | A success cannot be inserted with a checkout id; there is no failure. |
| `recorded_by` | **not kept** (null) | Nullable. Attributing history to Figbloom staff would be misleading (D8). |
| (none) | `proof_id` | Null. |
| (none) | `applied_minor` | Computed in order of `completed_at, id`: `LEAST(amount, outstanding)`. |

**Never imported:** `payment_proofs` (D5), pending or failed attempts (D7), the audit trail, signatures (4.1).

### 4.3 The cases the brief asked about

| Case | Handling |
|---|---|
| **Partial payments** | Ordinary: several payments on one invoice, applied in time order. |
| **Overpayment** (`paid_cents > total_cents`) | Payments are carried whole. Applying in time order, `sum(applied) = min(sum of payments, total)`, so the API balance equals Supabase's and the excess lands in `unapplied_minor`, **equal to Supabase's `paid_cents - total_cents`** (checked per invoice). One `unapplied_payment` finding per such payment follows, which is the API's own workflow for an overpayment. Visible gap: the family read does not show a credit (section 3.3). Decision D6 and slice F4. |
| **Credits** | No credit object exists on either side. An overpayment is the only credit and is handled above. |
| **Waivers, discounts, bursaries** | Not objects. Each was an `adjust_invoice_total`; the net effect is the residual adjustment (D4). The reason the office typed is not carried unless the owner asks for the audit rebuild (D4 option B). |
| **Reversals, refunds** | Do not exist on either side. A voided charge is the one reversal and is carried. A payment later refunded outside the app is invisible in both systems. |
| **Failed, cancelled, timed-out attempts** | Not carried; counted. |
| **Pending prompt at extract** | Blocks the school (`pending_prompt`). The freeze must be followed by a drain and a re-check before the final extract (5.2, and T9 in 6.1). |
| **Multi-term balances brought forward** | There is no carry-forward on either side. Each term's invoice is imported on its own term, so each term's balance is preserved. The learner balance in the report is the **sum over that learner's invoices of `max(total - paid, 0)`**, with the credit reported separately. |
| **A learner who moved class** | Invoices belong to learner and term, not class. Lines are computed from the learner's class and boarding **as Supabase shows them now**, which is what the family has seen. Where that differs from what was billed, the residual adjustment carries the difference and is counted. |
| **A learner who left (archived)** | Their invoices are carried (the API's foreign key does not need an active learner). The learner must exist in the API: the copy tool already creates then archives learners last, so finance runs **after** the tool's learner and term steps; it does not matter whether the learner is already archived. |
| **A learner whose copy is blocked** | Their invoices are blocked (`learner_not_copied`) and the school cannot close. The fix is the school's (for example a missing gender), exactly as for the rest of the copy. |
| **A deleted invoice, or one erased before Nov 3** | Gone at the source; cannot be carried or detected. Reported as an unknown, not as zero. |
| **Source inconsistency** (`paid_cents` not equal to the sum of successful payments, or `total_cents` below its charges) | **Blocks** the school: `source_inconsistent_paid`, `source_inconsistent_charges`. The import never invents a payment to make numbers agree (D17). |

### 4.4 The import map (the ledger on the server side)

An owner-only table, `finance_history_import_map`, holds `(tenant_id, kind, source_id) -> target id, content digest`, unique on
`(tenant_id, kind, source_id)` and on the target. It is the **permanent** idempotency record (the 24-hour `Idempotency-Key` of
`API-CONVENTIONS.md` is not enough: a re-run may come days later). It stays after the import closes, so a later copy of
signatures can resolve Supabase document ids. It carries the Supabase id the brief calls `imported_from`; putting a column on the
six finance tables was rejected because `figbloom_app` holds table-level `INSERT` on them, so a client could write the column
(D15 notes the alternative).

Re-send rules: same source id and same digest: `unchanged`. Same source id, different digest: refused `source_changed`, nothing
written. A source id from another school's batch: refused.

### 4.5 Decision list: where two mappings are possible

Each is a recommendation; the owner or Mike decides. Marked (O) owner, (M) Mike, (R) reviewer.

| ID | Question | Options | Recommendation |
|---|---|---|---|
| D1 (R, M) | How history gets past the stamping guard | (a) a narrow owner-only branch inside `finance_payments_guard`, reachable only from import functions; (b) disable the trigger at import time; (c) a general "import mode" setting | **(a).** (b) needs DDL rights at runtime and leaves the table unguarded; (c) is the application-settable bypass the model refuses (`047` finding, `RLS-CATALOGUE.md`). |
| D2 (M) | Which database role runs it | (a) a third role and a short-lived process; (b) `figbloom_app` with the import functions granted | **(a)**, as `DB-ROLES.md` asks ("a separate, audited role ... for any bypass or background/administrative work"). (b) only with the residual signed off (6.2, N1). |
| D3 (O, R) | Transaction unit | (a) one transaction per batch of whole invoices, an open and then closed marker per school; (b) stage everything, then one set-based transaction run by the worker | **(a).** (b) is closer to "one transaction per school" but needs a long job on the worker, whose authority was deliberately narrowed (`047`, `061`). |
| D4 (O) | Invoice lines | (a) reconstruct from fee items by Supabase's own rule, plus a residual adjustment; (b) one synthetic line per invoice; (c) rebuild adjustments from the audit trail | **(a).** The family sees the same breakdown as before and the total is exact. (c) reads names-bearing audit rows the owner said not to import; consider later only if schools rely on the typed reasons. |
| D5 (O) | Payment proofs | (a) not carried; (b) carried with the import actor as submitter | **(a).** `submitted_by` must be a user and no guardian has a login yet; files cannot move until F2. Pending proofs are settled by the office before the freeze. Risk: the "one SMS code per school" check loses the codes of old proofs that are not a payment's receipt (accept, owner). |
| D6 (O) | Overpayment form | (a) applied capped, remainder unapplied; (b) applied in full (paid above total) | **(a).** The API calls (b) "legacy or tampered rows" (`overpaid_minor`) and raises `overpaid_invoice`. |
| D7 (O) | Non-success payments | (a) not carried; (b) carried as failed, cancelled, timeout | **(a).** No money moved, and (b) needs stamping and shape exceptions for rows with no value. |
| D8 (O) | "Who recorded it" | (a) null on payments, the import actor on charges and adjustments (required by the API); (b) a new label column | **(a).** Say so on screen where the API shows a creator. |
| D9 (O) | Payer's phone | (a) not carried; (b) carried | **(a).** |
| D10 (O) | Fee items | (a) active for current and future terms, archived for ended terms; (b) all active; (c) all archived | **(a).** Archived items cannot be edited, which protects old structures; active ones let a learner admitted mid-term be billed. |
| D11 (O) | Voided charges | (a) carried; (b) skipped | **(a).** History, and harmless to totals. |
| D12 (O) | A payment whose code is missing or badly formed | (a) allowed through an overrides file, the code typed from the school's M-Pesa statement by a person, flagged; (b) blocked for good | **(a).** Same pattern as the gender override; the API already has an operator-typed receipt path with a finding. |
| D13 (O) | Invoice "billed on" | (a) the import time; (b) the term start (invented) | **(a)**, stated plainly. The API's family read returns it; whether the web shows it was not checked. |
| D14 (R) | Audit events visible to the school | (a) tenant set, so the school's own audit shows "finance history imported, counts"; (b) no tenant | **(a).** A school should see that Figbloom staff wrote its money history. Needs the classification fixture updated. |
| D15 (R) | Where the Supabase id lives | (a) the owner-only map; (b) a column on each table | **(a).** (b) would need the runtime role's `INSERT` replaced by a column list on six tables and a larger grants-matrix change. |
| D16 (O) | Who closes | (a) a second super administrator confirms; (b) the same one after re-authentication | **(a) if two exist.** Question O8. |
| D17 (O) | `paid_cents` that disagrees with payments | (a) block; (b) invent an "opening payment" | **(a).** Inventing a payment is the one thing the API's evidence rules forbid everywhere. |
| D18 (R) | The door after use | (a) a later migration drops the functions and the role, keeping the map and markers; (b) leave them | **(a).** |

### 4.6 What is carried, blocked, and cannot be kept (summary)

- **Carried:** fee items, invoices, lines, one residual adjustment per invoice where needed, charges (voided too), successful payments with
  original times, code or reference and amount; each learner's balance per term and the credit.
- **Blocked, with a reason code, never fixed by guessing:** `school_currency_not_kes`, `term_not_copied`, `learner_not_copied`,
  `pending_prompt`, `source_inconsistent_paid`, `source_inconsistent_charges`, `fee_item_cents`, `fee_item_level_ambiguous`,
  `fee_item_name`, `charge_cents`, `void_reason_short`, `mpesa_receipt_missing`, `mpesa_receipt_format`, `receipt_duplicate`,
  `bank_reference_duplicate`, `reference_length`, `reference_missing`, `payment_time_implausible`, `balance_mismatch`,
  `source_changed`.
- **Cannot be kept:** the day an invoice was made; who recorded a payment or made a charge or adjustment; the payer's phone
  and the M-Pesa checkout id; the class level on a fee item; failed attempts; proofs and their files; bursar signatures (until
  G1); the old audit trail; the typed reason of an adjustment (unless D4 option c); a numbered receipt (never existed).

## 5. The mechanism (proposed, not built)

### 5.1 Shape

Platform super administrator only. A school passes through three states, once: **open** (rows are being written),
**closed** (final), or **aborted** (discarded by the operator, then it may start again). A school in `closed` can never be
opened again.

```
begin  ->  batch x N (idempotent)  ->  verify  ->  close            (all by the platform super administrator)
                         \--> abort (operator only, not over HTTP; see N10)
```

### 5.2 The flow, step by step

1. **Pre-conditions the tool checks on Supabase (read-only role):** the school is frozen; no pending payment; extract taken **after**
   the drain (T9); the source consistency numbers (4.3) are zero; the school is Kenyan.
2. **`begin`** (re-authentication required): refuses unless the school's finance tables are all empty
   (`school_has_api_finance_records`: fee items, invoices, lines, charges, adjustments, payments, proofs, events,
   findings), no import exists for it that is open or closed, and the school is not archived. A **suspended school is allowed**
   (the freeze suspends it, and super administrators already act in suspended schools). Creates the marker row `open` with an
   expiry (default 12 hours) and the **manifest**: counts and sums per kind and per term, no names. One audit event.
3. **`batch`** (platform session, open marker, same actor as `begin`): first the school's fee items (their own batches, up to 100
   each), then up to 25 invoices with their charges and payments (sized to stay under 64 KiB, so no limit changes). Per invoice, in a savepoint, in this order (the guards require it): invoice row,
   lines, charges, the residual adjustment, payments in `completed_at, id` order. The function then **compares the invoice's
   derived figures to the figures in the request**; a mismatch rolls back that invoice only and reports `balance_mismatch` with the
   source id. Refused invoices are listed with a reason code; the others commit. The response holds source ids, results
   (`written`, `unchanged`, `refused`) and reason codes: **no names, no amounts**. One audit event per batch that wrote
   anything, counts only. The tool sends at most four batches at a time; each batch locks the marker `FOR SHARE`, each invoice
   its own row.
4. **`verify`**: the server recomputes from its own tables and compares to the manifest: counts per kind, sums, a digest of the
   sorted `(source id, amount, completed time)` list, and that **every finance row of the school is in the map** (nothing was
   written by another path). Zero difference sets `verified_at`; anything else lists the differing source ids.
5. **Independent reconciliation (outside the API, section 5.6).** Required before `close`.
6. **`close`** (re-authentication, the school's slug typed, the manifest digest, the independent report's digest; a second
   administrator's confirmation if D16 is yes): sets `closed`. Irreversible. Final audit event. The tool refuses to close if
   Supabase changed since the extract (a final aggregate re-read: count, newest `completed_at`, sum).
7. **After closure:** every import function answers "closed"; the guard branch cannot apply; a second run of the tool reports
   "nothing to do" and changes nothing.

### 5.3 How it fits the API's layers

**Objects (new, owner-only, `FORCE RLS`, owner policy only, no grant to any runtime role):**
`finance_history_imports` (one row per attempt: school, state, opened and closed by and at, expiry, manifest, counters) and
`finance_history_import_map`. One partial unique index allows only one non-aborted import per school. A trigger makes a `closed` row
immutable. Both tables are listed in `RLS-CATALOGUE.md` as owner-only, like `account_tokens` and `finance_unmatched_cases`.

**Functions (all `SECURITY DEFINER`, owner the migrator, `search_path = pg_catalog, pg_temp`, everything schema-qualified,
`EXECUTE` revoked from `PUBLIC` and granted only to the import role of D2):**

| Function | May read | May write | Notes |
|---|---|---|---|
| `finance_import_begin(school, manifest)` | `tenants`, the finance tables (emptiness), the imports table | one imports row, one audit row | Re-checks `app_current_user_id()` against `platform_roles` super admin (`42501`). |
| `finance_import_apply_batch(school, import, batch)` | `academic_terms`, `learners` (existence and school only), the map | **Insert only** into `finance_fee_items`, `finance_invoices`, `finance_invoice_lines`, `finance_charges`, `finance_invoice_adjustments`, `finance_payments`, the map, the counters, one audit row | Takes the school **only** from the import row (not from the request); refuses if the import is not `open`, is expired, belongs to another school, or the caller is not its opener. Items of ended terms are inserted already archived, so it needs **no `UPDATE`** at all. |
| `finance_import_verify(school, import)` | the finance tables, the map, the manifest | the verified flag, one audit row | Read-mostly. |
| `finance_import_close(school, import, digests)` | the same | state `closed`, one audit row | Refuses without `verified_at` and matching digests. |
| `finance_import_is_open(school)` (invoker helper) | the imports table | nothing | Used only by the guard (below). |

**The one trigger change.** `finance_payments_guard` (current body in `044`, redefined forward-only as `040` and `044` did) gets
one branch in its insert path:

```
if current_user = <the finance tables' owner> then          -- true only inside the definer functions above
  if finance_import_is_open(new.tenant_id) then             -- an open, unexpired import for this school
    keep created_at and completed_at as supplied (checked: completed >= created, not in the future)
    applied_minor := least(amount, outstanding)             -- instead of refusing above the balance
    skip the whole-shilling rule
  end if
end if
-- everything else (voided invoice, currency, shape CHECKs, unique receipt, bank reference index) stays in force
```

The two conditions are nested, not combined with `AND`, so for `figbloom_app` the second (which reads an owner-only table) is
never evaluated. **No setting, header or request field is consulted.** `figbloom_app` cannot satisfy `current_user = owner`:
the runtime role may not be, inherit or `SET ROLE` to the owner (`DB-ROLES.md`, `assertRuntimeRole`).
`finance_invoice_adjustments`' `created_at` stays stamped (the original time is not known). No other guard changes.

**Role (D2, recommended):** a new role `figbloom_import`, `NOLOGIN` until the operator enables it for the cutover window,
no table privilege at all, `EXECUTE` on the four functions only. It runs in a **separate short-lived process** of the same image
(as the worker is a second runtime role: `roleAssert` has a purpose-built-role matrix), reachable only from the operator's address, with
its own `DATABASE_URL`. `figbloom_app` and `figbloom_worker` have **no** execute and **no** privilege on the new tables.

**Routes (platform, `src/http/routes/financeImports.ts`):**

| Route | Permission and checks | Body (all `z.strictObject`) |
|---|---|---|
| `POST /v1/platform/finance-imports` | `platform.finance_imports.manage` (super admin only, **checked with no school**, `X-Tenant-Id` ignored, `requirePlatformActor`), MFA (in `requireSessionAuth`), `assertRecentAuth` | `tenant_id`, `manifest` |
| `POST /v1/platform/finance-imports/{importId}/batches` | same permission and MFA; the opener only; **no** per-call re-auth (the 300 s window is shorter than a run) | either `fee_items` (up to 100) or `invoices` (up to 25, each with its charges and payments), never both |
| `POST /v1/platform/finance-imports/{importId}/verify` | same | none |
| `POST /v1/platform/finance-imports/{importId}/close` | same plus `assertRecentAuth` | slug, digests |
| `GET /v1/platform/finance-imports/{importId}` and `?tenant_id=` | same | none: state and counters only |

The write calls use `withIdentityUserScope` (sets only `app.user_id`) with explicit transaction limits (about 20 s statement,
5 s lock; the config allows up to 120 s) so the global 5 s identity default is not raised for anyone else. OpenAPI carries
`x-figbloom-authz: permission`, `x-figbloom-permissions`, `x-figbloom-tenantScope: requestBody.tenant_id`. The new permission is
added by migration to `super_admin` only and is **not delegable**.

**Audit.** New event types (`platform.finance_import.begun`, `.batch_applied`, `.verified`, `.closed`, `.aborted`) are added to
`SecurityEventType` and to the school-audit classification fixture (`financial`, wording with counts only: "Finance history
imported: N invoices, N payments"). `detail` allows only: batch number, counts per kind, counts refused per reason code, digests.
**No names, no amounts, no person ids.** A re-sent batch that changed nothing writes no event (reviewer to confirm that matches
"one event per batch").

**Grants matrix, RLS, definer inventory.** Every new table and function appears in `RLS-CATALOGUE.md` and
`SECURITY-DEFINER-INVENTORY.md`, or the existing catalogue tests fail the suite by design.

### 5.4 Memory, size and the tool side

- **Extract** (read-only role, `extract.mjs` pattern): payments are read by keyset pages (`--page-size`), joined to their invoice, and written as JSON
  lines sorted by school, invoice, `completed_at`, `id`. The loader walks the file **one invoice group at a time**, so memory is
  bounded by a batch, not by the school. A snapshot older than this step has no finance file and the plan says so.
- **Batch size:** a payment is about 200 bytes of JSON, an invoice with charges about 300 bytes; 25 invoices stay under 64 KiB with
  room. (Estimate, not measured.) A school with 300,000 payments in about 100,000 invoices is about 4,000 batches; at four in
  parallel and about one second each, **roughly 20 minutes** (estimate; the rehearsal on staging measures it).
- **The tool's own ledger** keeps one line per **batch** (`mig:finance:batch:<school>:<n>:<digest of the source ids>`), like attendance, not per
  record (hundreds of thousands of lines). The server map is the real idempotency record, so a **lost ledger is harmless**: the tool
  sends again and the server answers `unchanged`.
- **HTTP only, never SQL.** The tool calls the routes above. It already signs in with `API_EMAIL`, `API_PASSWORD`, `API_TOTP_SECRET`;
  for `begin`, `close` the finance mode **must not use a stored TOTP secret**: it prompts a person for a fresh code (N5).
- **Reports and logs:** the tool writes the reconciliation files outside the repository (both scripts already refuse a folder inside
  it), mode 0600. stdout and any ticket get counts and reason codes only. Amounts and admission numbers exist only in the local file that goes to the
  school through the owner.

### 5.5 Abort

Discarding an open import means deleting money rows, which the API's model forbids for the runtime ("posted records are
immutable ... never deleted", `037`). **Recommendation: no abort route and no abort function reachable by any runtime role.** If an open import
must be discarded (rehearsal, or a failed verify), an **operator runs a migrator-only function** (`EXECUTE` revoked from every runtime role, so
it cannot be called over HTTP) that deletes only rows in the map for that school while the state is `open`, refuses if any other finance
row exists, writes an audit row, and marks the import `aborted`. Rehearsals on staging use the same function. After `closed` it refuses
unconditionally. Decision for Mike (M3).

### 5.6 The independent reconciliation

A reconciliation run **separate from the batch run** (different process; ideally a different machine and a different Supabase
credential). It reads Supabase directly and the API through the school's ordinary read routes (a super administrator may act inside the
school with `X-Tenant-Id` for reads). It compares:

| # | Check | Tolerance |
|---|---|---|
| R1 | Counts per kind (fee items, invoices, charges, payments) | exact |
| R2 | Per invoice: total, `paid applied + unapplied` against Supabase `paid_cents`, balance `max(total - paid, 0)`, due date | exact, to the cent |
| R3 | Per learner: sum of balances over all terms, and credit | exact |
| R4 | Per term and per school: sum of totals, paid, balances | exact |
| R5 | Payments as a set of `(receipt or reference, amount, completed time to the second)` | exact |
| R6 | Re-run of the whole tool changes nothing | zero changes |
| R7 | Derived status against Supabase's rule on the same day | informational (one-day edge) |
| R8 | The sweep (`POST .../reconciliation-runs`) returns only `unapplied_payment` findings, one per overpaid payment | exact |
| R9 | A person looks at one family receipt page and one office invoice page per school for the date and reference | manual, at rehearsal |

Output: `finance-reconciliation-<school>-<time>.json` and `.md`, **source ids and cents only** (the school-facing version with admission
numbers is a second local file). **Any difference: exit non-zero, the school is not closed, the school is not moved** (plan 5.3, R10).

## 6. The security review the API's docs require

### 6.1 Threat model

| # | Threat | Who or what | Design answer | Residual |
|---|---|---|---|---|
| T1 | Someone who is not a super administrator calls it | school admin, org admin, teacher, parent, another school | Platform permission, checked with no school; `X-Tenant-Id` ignored; negative tests first | none beyond the permission model |
| T2 | Replay of a batch or of `begin` | a retry, or a captured request | The map (permanent), digest compare, `unchanged`; `begin` refuses a school with an import; a captured token expires with the session | a captured batch replayed during an open window is a no-op |
| T3 | Tenant escape | a batch carrying ids of another school; a definer taking its school from the request | The school comes **only from the import row**; every id resolves through composite `(id, tenant)` FKs and the per-school map; two-school tests | a bug in the definer is cross-school by nature (definers bypass RLS): reviewer reads every statement |
| T4 | Tampering after closure | the runtime role, an SQL-injection bug, the import role | Closed state final (trigger); guard branch needs owner **and** open import; no import function works after `close`; later migration drops them (D18) | the table owner or a superuser can still disable triggers (documented limit, `DB-ROLES.md`): closure protects against the runtime, not against the operator |
| T5 | Stolen platform token | an attacker with a super administrator's bearer token | MFA is in the session; `begin`, `close` need re-authentication (password and a fresh code), so the token cannot open or close; the open window is short and expires | during an open window a stolen token can **write batches** for that school. Mitigation: short expiry, opener-only, verify against an independent reader, optional second administrator to close |
| T6 | Compromised copy tool | the machine holding the tool, the snapshot and the credentials | The tool does not hold the TOTP secret for `begin` and `close`; the independent reconciliation reads Supabase itself; the server checks its own sums against the manifest | **If the tool lies consistently, the API cannot know.** Only an independent re-extraction by a second process and credential catches it |
| T7 | Leak of children's data and money to logs, tickets, PRs | logs, error bodies, the report, an audit row | API log allowlist never logs bodies; the new routes return ids, results and codes only; audit detail is counts and digests; reports go outside the repo, mode 0600; **no amount, name or admission number in stdout, tickets or PRs** | the local report file holds cents and source ids; handled as school data |
| T8 | A second, parallel, or partial import | two operators, a crash | One non-aborted import per school (unique index); a crash mid-batch rolls back that batch; verify refuses a school with unmapped rows | none |
| T9 | Money arriving after the extract | an M-Pesa callback to the Supabase edge function after freeze (it uses the service role) | Drain: no pending prompt at freeze plus a wait longer than the prompt timeout, then extract; a final aggregate re-read before `close` | a payment made at Safaricom after the last re-read is a normal API payment entered by the office |
| T10 | A forged payment among genuine ones | a bad actor who can write the batch | None inside the API (it trusts its sender); the independent reconciliation is the control | see T6 |
| T11 | Denial of service of the school's one chance | an attacker opens an import to burn it | Only a super administrator (re-authenticated) can open one; it expires; `aborted` allows a restart | an abusive super administrator is out of scope |
| T12 | Cross-school receipt collision | the same M-Pesa code in two schools' history | Global unique receipt on both sides; the second school's payment is refused `receipt_duplicate` and is a human matter | rare, visible |
| T13 | Spreadsheet formula injection from old text | fee item names, charge reasons beginning `= + - @` | The copy tool already blocks such names for people; apply the same check to fee item names and charge reasons, **or** confirm exports neutralise them | export behaviour not checked (section 9) |

### 6.2 Where the current security model says NO, and the smallest change that makes it acceptable

| # | The model says | The design needs | Smallest acceptable change |
|---|---|---|---|
| N1 | `DB-ROLES.md`: bypass or administrative work needs "a separate, audited role (not the HTTP-serving one)". `figbloom_app` may run no import. | An import path that can write backdated money | The role of D2: `figbloom_import`, `NOLOGIN` until enabled, `EXECUTE` on four functions, run by a short-lived process. **Fallback (needs written sign-off):** grant the functions to `figbloom_app` and accept that arbitrary SQL as `figbloom_app` (the existing documented residual) could call them with a forged `app.user_id` during an open window for one school |
| N2 | Payments are "immutable and stamped"; the guard overwrites times unconditionally | Original times | One owner-and-open-marker branch in one guard (5.3). It is the first "history" branch in a finance guard; the reviewer must accept it. No setting, no header |
| N3 | No application-settable bypass (`RLS-CATALOGUE.md`; `047` finding: "RLS keyed on a caller-set GUC is not a defence") | Nothing settable | Satisfied by construction: the condition is `current_user` plus an owner-only table, never a setting |
| N4 | Re-authentication is 300 s (`SENSITIVE_REAUTH_WINDOW_SECONDS`) | A run of 20 minutes to hours | `begin`, `close` re-authenticate; batches need only the MFA session, the opener, an open unexpired marker. Do **not** lengthen the window globally |
| N5 | Super administrators must use two-step; the tool holds `API_TOTP_SECRET` beside the password | A second factor that is really second | In finance mode the tool refuses a stored secret for `begin` and `close` and prompts for a code |
| N6 | Identity-path statement timeout 5 s, body limit 64 KiB | Longer calls | Per-call limits to `withIdentityUserScope` for these routes only; keep 64 KiB by sizing batches |
| N7 | Platform definers trust `app_current_user_id()` (a setting set by the API) and re-check `platform_roles` | The same | Acceptable for read and small writes today; for money it is why N1 matters |
| N8 | `security_audit_events` classification is pinned by a fixture; new events must be classified | Five new events | Add to the type union and the fixture in the same PR |
| N9 | Every function must be in `SECURITY-DEFINER-INVENTORY.md`; every RLS table in `RLS-CATALOGUE.md`; every permission in the registry test | New functions, tables, one permission | Same PR; the tests fail otherwise |
| N10 | No runtime `DELETE` on finance tables; "voided, never deleted" | A way to discard a bad open import | No runtime discard. A migrator-only function for an `open` import (5.5). Needs Mike's yes |
| N11 | The 24-hour `Idempotency-Key` is the API's idempotency contract | A permanent one | Do not use it for imports; the owner-only map is the record |

### 6.3 Tests the API half must ship with

Existing suites that must pass and be extended: `fig1605.policyCatalogue`, `securityDefiner`, `stage12_16.securityDefiner.adversarial`,
`grants.matrix`, `roleAssert`, `permissions.registry`, `schoolAudit`, `openapi.global.contract`, `stage11.finance`, `stage11.batch3.overpayment`.

1. **Catalogues.** New tables listed owner-only and `FORCE`d; new functions listed with owner, `search_path`, no `PUBLIC` execute; the grants matrix pins that
   `figbloom_app` and `figbloom_worker` hold **nothing** on the new tables and **no** execute on the functions, and `figbloom_import` holds only the four `EXECUTE`s and no table privilege; search-path hijack attempts with temporary tables against each function fail.
2. **Negative authorisation first, per route.** No token, an expired token, a disabled super administrator; a school administrator of that school; another school's administrator; an organisation administrator with every delegation; teacher, parent, student, driver; a super administrator without two-step; a super administrator with a stale sign-in on `begin` and `close` (403 `reauth_required`); `X-Tenant-Id` of school A with a body naming school B; `X-Tenant-Id` alone changes nothing.
3. **Cross-tenant.** Two schools. A batch for school A carrying an invoice, learner, term or fee item id of school B is refused and writes nothing; the same source id in two schools is two records; a function called with school B and import A is refused; the same M-Pesa code in both schools refuses the second.
4. **Closure.** After `close`: `begin`, `batch`, `verify`, `close` all answer closed; a direct insert of a backdated payment as `figbloom_app` is refused; an insert **as the owner** with the marker closed is stamped now; an insert as `figbloom_app` with the marker open is refused; every plausible setting name set to every plausible value changes nothing; the closed row cannot be updated.
5. **Not-empty refusal.** `begin` refuses a school with a row in **each** finance table separately (fee item, invoice, line, charge, adjustment, payment, proof, event, finding), and a school with an open or closed import.
6. **Idempotent re-run.** The same batch twice: second answer `unchanged` for every record, row counts and totals identical, no second audit event; same source id with different content: `source_changed`, nothing written; a lost tool ledger changes nothing.
7. **Rollback on partial failure.** A failure injected on the last payment of an invoice leaves no trace of that invoice (no line, charge, adjustment or payment) and leaves earlier invoices of the batch intact; a killed connection mid-batch leaves nothing of the batch; a refused invoice does not stop the others and blocks `close` through the manifest.
8. **Derived invariants.** After import: every invoice has `total = lines + live charges + adjustments`; `paid + unapplied` equals the figure sent; the sweep returns no `invoice_total_mismatch` or `overpaid_invoice`; one `unapplied_payment` per overpaid payment and nothing else.
9. **Reconciliation mismatch.** A batch whose declared total is off by one cent is refused `balance_mismatch`; `verify` reports a missing or extra row; a row written by a normal route between `begin` and `close` makes `verify` fail; `close` with a wrong digest is refused.
10. **Receipts and statements.** A golden fixture of Supabase-shaped rows renders the same date, reference and amount on the API family read as `receiptRef` and the Supabase date rule do, including a payment at 23:30 and at 00:30 Nairobi time (the Supabase date is the UTC date); a payment with cents; an overpaid invoice (after slice F4 the credit shows).
11. **Audit and logs.** Every new event's `detail` has only the allowed keys; a test greps the audit rows and the log lines of a full import for names, amounts and admission numbers and finds none.
12. **Size.** The largest accepted batch is under 64 KiB; one invoice more, or an oversized field, is a 400; no loop is unbounded; a synthetic 100,000-payment school imports with bounded memory on the tool side (measured in the rehearsal, not asserted in unit tests).
13. **Mutation checks** (the repo's style): remove the owner test from the guard, remove the open-marker test, remove the emptiness check, remove the digest compare, remove the opener check: each must make a named test fail.
14. **Tool tests** (`scripts/supabase-to-api`): every reason code; the two-invoice-per-batch ordering; the ledger per batch; refusal of a folder inside the repo; refusal of a stored TOTP secret in finance mode; a 429 with `Retry-After` waited out; the report never prints an amount or a name.

### 6.4 Questions a human reviewer must answer

1. Is the owner-and-open-marker branch in `finance_payments_guard` acceptable, and is `current_user` the right test inside a definer-invoked trigger on the hosted database (not only on the local Docker)?
2. Does any path let the runtime role reach `current_user = owner`? (Confirm no membership, no `SET ROLE`, on the hosted role set.)
3. Is a separate role and process (D2) proportionate, or is the fallback with a signed residual accepted?
4. Read every statement of `finance_import_apply_batch`: does any statement use a school id from the request, or a join without the school?
5. Is a `FOR SHARE` lock on the marker with per-invoice savepoints enough to keep concurrent batches and a concurrent `close` apart?
6. Is the manifest comparison meaningful when the same actor sends both the manifest and the batches? (Answer: only with the independent reconciliation. Is that sufficient, and who runs it?)
7. Is the open-window expiry (12 hours) right, and what happens to an expired open import (only the operator's abort)?
8. Do the audit events belong in the school's own audit view (D14)?
9. Is an operator-run abort acceptable as the only discard (N10)?
10. Are reason texts safe to store: the residual adjustment uses a fixed sentence; do any carried free texts (fee item names, charge reasons) need the formula check (T13)?
11. Is removing the functions after the cutover (D18) enough, or should the guard branch go too?
12. Is the 25-invoice batch size safe against lock timeouts under the rehearsal's real numbers?

## 7. The plan

Each row is its own PR into `dev-joe`. No migration numbers are assigned here. Sizes: S small, M medium, L large.

| Slice | What | Size | Needs first |
|---|---|---|---|
| F0 | The owner's answers to section 8 and Mike's to section 8 (this note is the input) | - | nothing |
| F1 | **Tool, no API needed:** a finance readiness block in `inventory.mjs`: counts only (invoices where `paid_cents` differs from the sum of successful payments, successful M-Pesa rows with a missing or badly formed code, pending payments, fee items and charges with cents, invoices below their charges, duplicate bank references per invoice, successes with no `completed_at`, overpaid invoices, charges with a 1 or 2 character void reason, schools by country) | S | read-only role (R3) |
| F2 | **Tool, no API needed:** finance extract (JSON lines, keyset, bounded memory), the mapping, the **plan run** with every reason code, the overrides file | M | F1 |
| F3 | **API migration A:** owner-only tables (imports, map), permission, the import role (if D2 a), catalogue entries | M | D1, D2, D3 |
| F4 | **API (small, additive):** family fee read exposes `unapplied_minor` (or credit) so an overpaid family sees the credit as on Supabase | S | O6 |
| F5 | **API migration B:** the guard branch, `begin`, `apply_batch`, `verify`, `close`, the operator-only abort, audit types; all of 6.3 items 1, 4 to 9, 13 | L | F3 |
| F6 | **API routes and OpenAPI:** the five platform routes, validation, limits, negative-first tests (6.3 items 2, 3, 11, 12) | L | F5 |
| F7 | **Tool:** apply (begin, batches, verify, close), interactive re-authentication, per-batch ledger, 429 handling | L | F2, F6 |
| F8 | **Tool:** independent reconciliation report (R1 to R9), school-facing local file | M | F2 |
| F9 | **Ops:** provisioning of the import role and a short-lived import process (infrastructure as code, in staging first), network limited to the operator | M | M1 |
| F10 | **Rehearsal on staging:** a synthetic school of production-like size to measure batch time and memory; then a copy of each real school, one at a time, then all together, timed; abort and redo at least once | M | F7, F8, F9 |
| F11 | **After the cutover:** a migration dropping the import functions and role, keeping the map and markers | S | D18 |
| F12 | **Adjacent:** school payment details copy (migration 142's route); bursar signatures copy waits on G1 | S, then L | G1 |

Order: F0, then F1 and F2 (no API) in parallel with F3 and F4; F5 after F3; F6 after F5; F7 after F2 and F6; F8 after F2; F9
alongside F5 and F6; F10 last; F11 after all schools are closed. The reconciliation tool (F8) can be built and tested before the API half
exists, against a throwaway copy.

**Migration needs:** two forward-only API migrations (A: tables, permission, role; B: guard, functions) and one after the cutover (F11). **None** in
`supabase/`. Nothing here edits an applied migration.

## 8. Open questions (plain words, yes or no where possible)

### For the owner

- **O1.** The approved shape says "one transaction per school". The API cannot do that over HTTP at this size. May it be "one transaction per batch of whole invoices, one marker per school, verified, then closed for good"? (yes or no)
- **O2.** Neither system has numbered receipts; the "receipt number" is the M-Pesa code or the bank or cheque reference. Is that what schools mean? (yes or no; if no, a numbered receipt is a new feature)
- **O3.** The day an invoice was made is not stored on Supabase. May the API show the day of the import as "billed on"? (yes or no)
- **O4.** May charges and adjustments show the Figbloom staff member who ran the import as their creator, and payments show no recorder? (yes or no)
- **O5.** May these be left behind: payment proofs and their files, failed and cancelled attempts, payers' phone numbers, bursar signatures (until they are built), the old audit trail? (yes or no, each)
- **O6.** An overpaid family sees "credit" on Supabase and sees nothing on the API unless slice F4 is built. Build F4 before the cutover? (yes or no)
- **O7.** If one school does not reconcile, does the whole cutover wait, or does that school stay on the old build (plan R10)? (wait or stay)
- **O8.** Are there two super administrators, and should the second confirm each school's closure? (yes or no)
- **O9.** Are any schools outside Kenya? If yes, they stay on the old build for finance. (the inventory answers; confirm)
- **O10.** If a payment has no usable M-Pesa code, may a person type it from the school's M-Pesa statement (flagged on the record)? (yes or no)
- **O11.** Do schools rely on the typed reasons of "Adjust total" (waivers, bursaries)? If yes, the audit rebuild (D4 c) is needed even though audit history is not otherwise imported. (yes or no)
- **O12.** Is a wait of a few minutes after the freeze, with no pending M-Pesa prompt allowed to remain, acceptable? (yes or no)

### For Mike

- **M1.** A third database role and a short-lived import process (D2 a), or `figbloom_app` with the residual signed off (D2 b)? (a or b)
- **M2.** May `finance_payments_guard` be redefined forward-only with the owner-and-open-marker branch (D1 a)? (yes or no)
- **M3.** May the only discard of an open import be a migrator-run function with no runtime access (N10)? (yes or no)
- **M4.** Which Supabase migrations are applied on the hosted production database (is everything up to `20261104340000` live)? The source schema in section 2 assumes it.
- **M5.** The read-only Supabase role needs to bypass row-level security to count everything: who creates it and when is it removed? Can a second, separate credential exist for the independent reconciliation?
- **M6.** May the import process run in the existing cluster and network, reachable only from the operator's address?
- **M7.** May the five import routes pass their own statement limits (about 20 s) and a 12-hour open window?
- **M8.** May the import's events appear in each school's own audit view (D14)? (yes or no)

## 9. What could not be determined or was not read

- **Any real data.** No counts, no amounts, no school. Every size above is an estimate. The inventory (F1) produces the real numbers.
- **The hosted Supabase's applied migrations.** The repo has 194; `main` is production; which are live was not checked (M4).
- **Whether any live invoice has `paid_cents` different from its payments**, whether any live M-Pesa success lacks a valid code, whether cents exist in fee items, charges or payments, how many bank references repeat on an invoice, and whether invoices were erased with their payments before 3 Nov. All are countable by F1.
- **Whether any school is outside Kenya** (the money would not be KES).
- **The office Fees screens** (`screens/admin/Fees.tsx`) were not read line by line; whether the office sees the payer's phone or the recorder is unknown.
- **Function bodies not read in full:** `charge_learner`, `void_fee_charge`, `mpesa-stk-push`, `settleFromDaraja`. Their behaviour is taken from their migration comments and the edge function's header comments.
- **Whether API classes carry a class level** (needed to decide `fee_item_level_ambiguous` precisely), and **whether the copy tool carries a learner's boarding** (the invoice lines depend on it; the README does not list it).
- **Whether the AI-helper settings (`finance/ai-helper`, migration 039) involve money rows on Supabase.** Treated as settings only.
- **How the API web build formats a receipt date** (Supabase shows the UTC date): the golden test in 6.3 item 10 settles it.
- **Whether the API's exports neutralise spreadsheet formulas** (T13).
- **Performance.** Nothing was run or measured; batch time, locking and the 20-minute estimate come only from arithmetic.
- Nothing was built, run, tested or deployed. No AWS, no real data, no push, no PR.
