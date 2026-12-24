# Fee structure: categories, once-a-year and one-off fees, optional fees, transport, activities, uniform

Status: design, approved by the owner on 2026-12-17 (choices in "Owner decisions"). Four slices, built in order, each its
own migration and its own PR into `dev-joe`. Nothing here may remove, rename or change the arguments or returned columns of
anything `CHANGELOG.md` lists as live: every change adds next to what is there.

## Why

A real school's fee sheet (Lite View Junior Academy, Grade 4 and 5, Term 1) needs things the finance module cannot do today:

| On the sheet | Gap |
|---|---|
| Fees grouped under the school's own headings | no categories |
| Admission and interview fee, "one off", for new comers | every fee item is billed every term to everyone it applies to |
| Maintenance, assessment book, diary: "yearly" | same |
| Activity fee, "OPTIONAL": the learner picks ONE of Karate, Skating, Ballet, Music | activities have no price and no link to billing |
| Remedial (optional) | no optional items |
| Transport priced by area, "TWO WAY" | routes and stops exist, but carry no price and never reach an invoice |
| Uniform: uniform 2,800, track suit by size, fleece jacket 2,000, "all uniform to be purchased from school" | nothing |
| "Keep data or a report for each activity" | none |

Acceptance example (Term 1, Grade 4/5), every slice must keep these numbers true:

* continuing learner, required fees only: maintenance 500 + assessment book 500 + coding and robotics 1,500 + diary 500 +
  French 500 + exam 500 + school fees 12,500 = **16,500**
* new comer, required fees: 16,500 + admission 1,000 + interview 500 = **18,000**
* new comer who also takes Karate (1,500), Remedial (1,000) and transport in the 3,500 band: **24,000**
* continuing learner in Term 2 (yearly fees already billed this year): coding 1,500 + French 500 + exam 500 + school fees
  12,500 = **15,000**

## Owner decisions (fixed)

1. Transport period: **each school chooses per term or per month** (a fee's `unit_period` and `unit_count`, see slice 2).
2. New comer: an explicit **"new admission" tick** on the learner (create, edit, import). Never inferred from billing history
   (at go-live every imported learner has no history).
3. Uniform: **added to the learner's invoice** from a price list (a charge on the invoice), paid through the normal payment screens.
4. All four slices, in order. Web and API first; the phone apps are NOT part of this work.

## Vocabulary

* **fee** (`finance_fees`, new): the stable definition, e.g. "School fees". Name, category, how often, who pays, optional or not,
  where the amount comes from. Lives across terms.
* **fee item** (`finance_fee_items`, existing): the fee's amount in one term. Billing still reads items. Every item belongs to
  exactly one fee; `name`, `applies_to`, `form_level` on the item stay (billing reads them) and are copied from the fee and
  kept in step by the API.
* **category** (`finance_fee_categories`, new): the school's own heading with a sort order ("Compulsory", "Optional", "Transport", "Uniform").
* **choice** (`finance_fee_choices`, new): a learner opted in to an optional fee; stays until removed.

## Slice 1: fee structure core (migration 183, `183_fee_structure_core.sql`)

### Schema (all additive)

```
finance_fee_categories(id, tenant_id, name 1..80, sort_order int, active bool, created_by, created_at, updated_at)
  unique (tenant_id, lower(btrim(name))); unique (id, tenant_id); app may UPDATE (name, sort_order, active, updated_at)

finance_fees(id, tenant_id, name 1..120, category_id null -> categories (composite FK),
  frequency 'term'|'year'          default 'term'
  new_learners_only bool           default false
  optional bool                    default false
  source 'fixed'|'transport'|'activity'  default 'fixed'
  applies_to 'all'|'boarders'|'day'|'form_level', form_level (same rules and check as finance_fee_items)
  active, archived_at (same archive rule as items), created_by, created_at, updated_at)
  CHECK (source = 'fixed' OR NOT optional)       -- transport and activity are opted into by riding / joining
  app may UPDATE (name, category_id, frequency, new_learners_only, optional, applies_to, form_level, active, archived_at, updated_at)

finance_fee_items  + fee_id uuid NOT NULL (composite FK to finance_fees), UNIQUE (fee_id, term_id) WHERE active
  + amount rule relaxed: amount_minor >= 0 (still whole shillings, <= 1e11); a BEFORE INSERT OR UPDATE trigger requires
    amount_minor > 0 when the fee's source is 'fixed' or 'activity' ('transport' items carry 0: the price comes from the price list)

finance_invoice_lines + category_name text null, category_order int not null default 0   -- snapshot at billing

finance_fee_choices(tenant_id, learner_id, fee_id, created_by, created_at, PK (tenant_id, learner_id, fee_id)),
  composite FKs; app SELECT, INSERT, DELETE; a trigger requires the fee to be optional and source 'fixed'

learners + new_admission bool not null default false; app may UPDATE (new_admission)
```

Backfill (in the migration, owner role): one fee per distinct (tenant, lower(btrim(name)), applies_to, coalesce(form_level, 0)),
ACTIVE items only, so a school's "School fees" in Terms 1, 2 and 3 become one fee with three items. Two ACTIVE items of the
same name in the SAME term must not collapse into one fee (that breaks `UNIQUE (fee_id, term_id) WHERE active`): number them
within the term and group by (key, number). Archived items each get their own archived fee. Then set `fee_id` NOT NULL.
A BEFORE INSERT trigger on `finance_fee_items` creates a fee when `fee_id` IS NULL, so the live `POST /fee-items` and a
task still running the previous release keep working unchanged. Test the backfill with duplicate names, archived items and
two schools.

Standard for every new table: ENABLE + FORCE RLS, the `_tenant`, `_worker` (only if the worker reads it) and `_owner`
policies, least-privilege grants, REVOKE of DELETE/TRUNCATE/REFERENCES/TRIGGER, exactly the pattern of `037_finance_core.sql`.

### Billing: ONE planner, used by preview and by `billTerm`

Refactor `billTerm` (`apps/api/src/modules/finance/invoices.ts`) into `planTermBilling(tx, ...)` (reads only) and the writer.
For learner L, term T (academic year Y), each ACTIVE item I of fee F:

1. audience: existing `feeApplies(I, L)` (all / boarders / day / form level of L's class in Y)
2. `F.new_learners_only` requires `L.new_admission`
3. `F.optional` requires a choice (L, F)
4. `F.frequency = 'year'`: skipped when L already has a live (not voided) invoice LINE for fee F in any term of Y
5. `F.source`: `fixed` amount = `I.amount_minor`; `transport` and `activity` are resolved by slices 2 and 3 (the planner has
   one `resolveAmount(item, fee, learner)` hook, slice 1 implements `fixed` and rejects the other two as "not available yet")

Sum zero: nothing to bill. After writing, set `new_admission = false` for learners who got at least one `new_learners_only` line
(and only those). The line snapshots `category_name` and `category_order` of F's category at billing. The returned shape of
`billTerm` only gains fields (`new_admissions_cleared`).

### API (all under the existing finance prefix, permissions `resource.finance.read` / `.write`)

* `GET|POST /fee-categories`, `PATCH /fee-categories/{id}`
* `GET /fees?academic_year_id=` (fees with their items per term, category, counts of choices), `POST /fees`
  (`{name, category_id?, frequency, new_learners_only, optional, applies_to, form_level?, amounts:[{term_id, amount_minor}]}`
  creates the fee and one item per term given), `PATCH /fees/{id}` (any field; `amounts` entries set or, with `null`, archive that
  term's item; changes to name / scope are copied to the fee's ACTIVE items), `POST /fees/{id}/archive`
* the live `/fee-items` endpoints keep working; `PATCH /fee-items/{id}` that changes name or scope goes through the fee
* `GET /fees/{id}/choices`, `PUT /fees/{id}/choices` (`{add:[learnerId], remove:[learnerId]}`; max 500 ids a call)
* `GET /terms/{termId}/billing-preview`: the same planner, nothing written: invoices that would be created, total, totals per
  category and per fee, new comers charged, already billed, nothing to bill, and `problems[]` (empty in slice 1)
* `GET /reports/fee-structure?term_id=`: per category and per fee, learners billed and the billed total
* learners: `new_admission` on create, update and read (additive optional field); the CSV import accepts a `new_admission`
  column (yes/no, case-insensitive, blank = no)
* invoice detail and PDF: lines carry `category_name`, grouped under their heading in category order, "Other" last

Payments settle an invoice, not a line, so reports can say what was BILLED per category, fee, route or activity; "paid" is only
ever the invoice status of the learners concerned. Say so on screen.

### Web (admin)

* **Fee structure** screen: the sheet as a grid, one row per fee under its category heading, one column per term of the chosen
  academic year; add a fee, set frequency / who pays / optional / new comers only, amounts per term, reorder categories.
  It replaces the per-term list in `FeeItemsEditor.tsx` for the API build (same data, one editor, not two).
* **Optional fees**: choose an optional fee, a class, tick learners (add/remove choices).
* New admission tick on the learner create/edit form and in the import.
* Bill-a-term modal (`FeeCollection.tsx`): on the API build it shows the server's `billing-preview` instead of planning in the
  browser; shows category totals and "N new comers will be charged one-off fees".
* Parent and student fee screens and the invoice view group lines by category.
* Shared client in `packages/shared/src/api/feesApi.ts`; regenerate `schema.d.ts`.

## Slice 2: transport (migration 184)

```
transport_fare_bands(id, tenant_id, name 1..80, areas text <= 1000 (the sheet's list of areas, for reference),
  two_way_minor bigint > 0, one_way_minor bigint null (> 0), active, created_*)  unique (tenant, lower(name))
route_stops     + fare_band_id uuid null (composite FK, RESTRICT); app may UPDATE (fare_band_id)
learner_transport + trip 'two_way'|'one_way' default 'two_way'; app may UPDATE (trip)
finance_fees    + unit_period 'term'|'month' default 'term', unit_count smallint 1..12 default 1 (used when source = 'transport')
```

* a fee with `source = 'transport'` is billed to every learner with a `learner_transport` row (riding is the opt-in), subject to the
  fee's own audience; amount = the learner's STOP's band price for their trip type x `unit_count`; line name
  "Transport, <band name> (two way)" (or "... x 3 months"). The exact string, decided once in slice 2a: `Transport, <band name> (two way)` or
  `(one way)`, followed by ` x N months` only when the fee is per month and N > 1 (e.g. `Transport, Zone A (two way) x 3 months`)
* a rider with no stop, a stop with no band, or a one-way rider on a band without a one-way price cannot be priced: the preview
  lists them in `problems[]` (stop or learner names and counts) and `billTerm` refuses with 422 and the same list. It never
  silently skips (an invoice that is already written cannot gain the line later by billing again)
* API: `GET|POST /transport/fare-bands`, `PATCH /transport/fare-bands/{id}` (finance.write: it is money), stop band assignment in
  the existing stop update (transport.write), `trip` in the existing learner transport update
* `GET /reports/transport?term_id=`: per route and band: riders, billed total, how many of those learners' invoices are paid / part
  paid / unpaid / overdue; riders with no price
* Web: **Transport prices** screen (bands; stops grouped by band; bulk assign stops to a band), band picker on each stop in Fleet,
  trip picker on a learner's transport, fee form option "Transport" (per term or per month, how many), route report

## Slice 3: activities (migration 185)

```
activities + fee_id uuid null (composite FK to finance_fees), price_minor bigint null (> 0, whole shillings)
activity_members: a BEFORE INSERT trigger raises 23514 when the activity has a fee_id and the learner is already a member of
  ANOTHER activity with the same fee_id ("one activity per fee"); activities without a fee, and activities of other fees, are unrestricted
```

* a fee with `source = 'activity'` (e.g. "Activity fee", default price 1,500 in its items) bills every learner who is a member of an
  activity with that `fee_id`: amount = the activity's `price_minor`, else the item's amount; line name "Activity fee, Karate"
* the API turns the trigger's error into a clear 409 ("already in Ballet, move them instead"); adding members accepts
  `replace: true` which removes the learner from their other activity of the same fee in the same transaction
* `GET /reports/activities?term_id=` (and a CSV download in the web): per activity: patrons, members, price, learners billed and the
  billed total, learners by invoice status, members NOT billed this term (joined after billing or no invoice). A late joiner is
  NOT billed automatically; the report names them, and "Add missed fees" (below) adds the activity fee to their invoice
* Web: activities page shows the fee and price, "move to" when picking a second activity of the same fee, a per-activity
  report with CSV; fee form option "Activity"

## Add missed fees (migration 195)

Bill learners skips every learner who already has the term's invoice, so a fee added after billing, an activity joined, a bus route
started, an optional fee chosen or a new-comer tick set later never reaches an invoice that exists. "Add missed fees" (Fees page) fixes that
without a second planner:

* `planMissedFees` (billingPlan.ts) runs the SAME rules as billing (`linesFor`: audience, new comers, optional choice, yearly once a year,
  fixed / activity / transport pricing) for learners who HAVE a live invoice, and keeps what the invoice does not carry yet: a fee item or a
  fee already on the invoice is never added again
* a line whose NAME the invoice already carries (e.g. "Tuition" of the learner's old class after a class move, or Day vs Boarding) is NOT
  added; the preview lists it under `same_name` and the office corrects that invoice with Change total
* `GET /finance/terms/{termId}/missed-fees-preview?fee_ids=` (finance read, writes nothing); `POST /finance/missed-fees-runs`
  `{ term_id, fee_ids[1..100] }` (finance write): the school ticks which fees to add. Same advisory lock as billing; unpriced transport
  answers 422 like billing; `ON CONFLICT (invoice, fee item) DO NOTHING`, so a repeat or a parallel run adds nothing twice
* lines carry `missed_fees_run_id`; the lines guard (migration 037, re-created in 195) still refuses ANY line on a voided invoice and a billing
  line on an invoice with payments, but accepts a missed-fees line there: the balance goes up, nothing paid moves
* new comers charged a one-off fee have `new_admission` cleared, as billing does; audit `finance.term.missed_fees_added`
* today's prices are used; a line added comes off again with "Take a fee off" (below; since migration 212 that deletes the line), takes
  another amount with Edit (migration 209, below) or is corrected with Change total. A fee taken off since migration 212 counts as never
  billed, so Add missed fees offers it again. Uniform orders are not part of it. Invoices are not re-sent.

## Take a fee off invoices (migration 205)

Since migration 212 (below) a fee taken off is deleted from the invoice instead: this section is how it worked from 205 to 211, and how a
voided invoice from that time still reads.

The other way round: a fee reached invoices it should not be on (most often an optional fee billed to every learner before it was marked
optional, or a fee aimed at the wrong year group). "Take a fee off" (Fees page, school administrators only) takes the chosen lines off in one
run instead of one Change total per learner:

* a line is never deleted (and until migration 209 never changed), so a line comes off as ONE row in `finance_invoice_adjustments` per line: `kind = 'fee_removed'`, `removed_line_id`
  naming the line, the total lowered by exactly the line's amount. The line stays on the invoice, shown taken off (window, PDF)
* the database holds it: `finance_adjustments_guard` (037, re-created in 205) also checks the line is on that invoice and the delta is minus
  its amount; a line comes off at most once at a time (205: a unique index; 210: the guard, so a line put back may come off again); the old rules stand (not voided, "from" = the total now, never below paid or
  charged), so a family that has paid more than the invoice would come to keeps the fee and the office settles it (refund or credit)
* `GET /finance/terms/{termId}/fee-removal-preview?fee_ids=` (finance read, writes nothing): every fee billed on the term's live invoices,
  and the lines of the fees asked for, each with `chose` (the learner chose the optional fee) and `blocked` (`removed`, `paid`, `charges`,
  `not_whole`); `POST /finance/fee-removals` `{ term_id, line_ids[1..5000], reason }` (finance administer): each line is checked again
  under its invoice's lock and left, with why, when it cannot come off. Audit `finance.term.fees_removed` (the reason is not copied in)
* what was BILLED per fee, heading, activity and route (`lineNotTakenOffSql`) leaves taken-off lines out; a discount's "fees" are the lines
  left. Billing is NOT changed: a yearly fee taken off is not billed again later in the year, and Add missed fees does not put it back on the
  same invoice (the line is still there): put it back with "Put a fee back" (below)
* it does not change the fee itself: mark it optional (and tick who takes it) in Fee structure, or the next term bills it again
* the family's own read (parent and learner Fees screens, `family/fees.ts`) leaves a taken-off line out; the invoice detail lists the
  changes one run made in order (`created_at`, then the chain: the highest "from" first for a run that lowers, the lowest first for one
  that raises; they share the transaction's time)

## Put a fee back (migration 210)

Since migration 212 (below) there is nothing to put back (a fee taken off is deleted, and the migration removed the removals on live
invoices), so the web app no longer offers it; the endpoint and its database rules stay. A fee taken off is billed again with Add missed fees.

The undo of Take a fee off: a fee taken off should be billed after all. "Put a fee back" (Fees page, school administrators only) lists the
fees with a line taken off now, and puts the ticked lines back in one run:

* nothing is updated or deleted: a line goes back on as one more `finance_invoice_adjustments` row, `kind = 'fee_restored'`,
  `restores_adjustment_id` naming the removal it reverses, the total raised by exactly what that removal took off. A line is taken off
  while a removal names it that no put-back reverses (`lineNotTakenOffSql`, `liveRemovalOn` in `feeRemovals.ts`)
* the database holds it: the guard (re-created in 210) checks a put-back reverses a `fee_removed` row of the same invoice and adds back
  exactly its amount; a unique index puts a removal back at most once; 205's unique index on `removed_line_id` became a plain index and
  the guard refuses a removal of a line taken off now (same code, 23505), so a line can go off, back on, and off again
* raising a total is never blocked by what is paid or charged: a paid invoice takes the fee back and its balance goes up
* no new read: the preview's lines with `blocked: "removed"` are the ones that can be put back. `POST /finance/fee-restorations`
  `{ term_id, line_ids[1..5000], reason }` (finance administer): each line is checked again under its invoice's lock and left, with why
  (`not_removed`, `voided`). Audit `finance.term.fees_restored` (the reason is not copied in)
* once back, the line is billed again everywhere a taken-off line is not (reports, the family's Fees screen, a discount's fees, the PDF
  and the print view). A discount given while it was off keeps its shillings
* it does not change the fee or the choices: an optional fee put back on a learner who did not choose it is billed this term only

## Edit a fee on an invoice (migration 209)

Owner decision (23 Dec 2026): a fee on one invoice can be given another amount, with no reason asked for and without the old amount kept on
record: "Edit" next to the fee in the invoice window (school administrators only, as Change total).

* the line itself changes: `GRANT UPDATE (amount_minor) ON finance_invoice_lines TO figbloom_app` (no other column of a line); the AFTER
  UPDATE touch trigger recomputes the invoice, so the invoice, PDF, reports (billed per fee, heading, activity, route), discount base and the
  family's Fees read all show the new amount. Nothing is written to `finance_invoice_adjustments` and nothing is listed under the invoice's
  changes. The security log keeps `finance.invoice.line_amount_changed` with the invoice and line ids and who, never either amount
* `finance_invoice_line_amount_guard` (BEFORE UPDATE) holds it: only the amount changes; whole shillings above 0; the invoice is locked and
  not voided; a line taken off (205) cannot change (its adjustment must stay minus its amount); the total afterwards is never below what is
  paid or below the live charges (Change total's floor). Works on a part-paid invoice: the balance moves, nothing paid moves
* `POST /finance/invoices/{invoiceId}/lines/{lineId}/amount` `{ expected_amount_minor, amount_minor }` (finance administer, Idempotency-Key):
  409 when the line's amount is not the one expected (someone edited it meanwhile), the invoice is voided or the fee was taken off
* a discount already given keeps its shillings (a 10% discount is not worked out again from the new fees); a Change total keeps its recorded
  from and to. The fee itself (Fee structure) is not changed: the next term is billed at the structure's price

## Take a fee off removes the fee for good (migration 212)

Owner decision (24 Dec 2026). Asked "can we remove a taken off fee from the invoice totally and should be able to bill that fee that was
taken off again if needed", with the choice "hide it, keep Put a fee back" or "delete it for good", the owner chose delete it for good.

* the line itself is deleted: `GRANT DELETE ON finance_invoice_lines TO figbloom_app` (the second finance table the application may
  delete from, after `finance_fee_choices`); nothing is written to `finance_invoice_adjustments`. The AFTER DELETE twin of the touch
  trigger (`finance_touch_invoice_after_delete`) recomputes the invoice, so the invoice, PDF, print view, the family's Fees screens and
  every report show the fee nowhere, and nothing on the invoice says it was billed. The security log keeps one `finance.term.fees_removed`
  event per run with the term, the fees, the invoices and lines changed, how many paid invoices changed and how many lines were left; no
  amount (as Edit a fee keeps none) and no reason
* `finance_invoice_line_delete_guard` (BEFORE DELETE, invoker) holds it: the invoice is locked and not voided; the total without the line
  is never below what is paid or below the live charges, worked out from the invoice's rows at that moment, so a statement deleting
  several lines of one invoice is checked line by line. A line a removal of the old kind still names cannot be deleted (the 205 foreign
  key, 23503); after the migration only a voided invoice can have one
* the fee then counts as never billed: Add missed fees offers it again to the learners the billing rules give it to (an optional fee:
  those who chose it); a yearly fee is billed again by a later term of the year, a one-off fee again. A fee for new comers only is NOT
  offered again: billing cleared the learner's new-comer tick when it billed them (tick it again first)
* `POST /finance/fee-removals` keeps its request and answer: `reason` is still required (3 to 300 characters) but kept nowhere; the web
  app sends a fixed one and no longer asks. The preview is unchanged (`blocked: "removed"` can no longer occur on a live invoice)
* the migration: on every live invoice with a removal or put-back, each line taken off now is deleted with every `fee_removed` and
  `fee_restored` row of that invoice (a fee put back keeps its line); every total and paid figure is checked unchanged, or the migration
  stops; voided invoices are left exactly as they are (a voided invoice is final)

## Slice 4: uniform (migration 186)

```
finance_uniform_items(id, tenant_id, name 1..80, size_label text null <= 20, price_minor > 0 whole shillings,
  applies_to 'all'|'form_level', form_level, active, created_*)  unique (tenant, lower(name), coalesce(lower(size_label), ''), applies_to, coalesce(form_level, 0))
finance_uniform_sales(id, tenant_id, learner_id, invoice_id, uniform_item_id, item_name, size_label, quantity 1..20,
  unit_minor, total_minor = quantity * unit_minor, charge_id -> finance_charges, sold_by, created_at, voided_at, voided_by, void_reason)
```

* a sale inserts a `finance_charges` row (reason "Uniform: Track suit (32-34) x 1") and the sale in ONE transaction; the invoice total
  is derived by the existing triggers, nothing about invoices or charges changes. Voiding a sale voids its charge (refused if the
  invoice is already paid past what remains, the existing charge guard)
* needs a live invoice for the term: otherwise 422 "bill the term for this learner first" (billing is idempotent, so run it for the new comer, then sell)
* permission: `resource.finance.write` (the bursar sells uniform; amounts come only from the price list, there is no free amount).
  Manual charges stay `administer`. ASSUMPTION to confirm with the owner
* `GET /reports/uniform?from=&to=`: per item and size: quantity and revenue; per learner list
* Web: **Uniform prices** screen, "Sell uniform" on a learner's invoice (pick items and sizes, quantity), uniform shown under its own
  heading on the invoice, uniform report
* stock levels are NOT tracked (inventory is separate); out of scope

## Rules for every slice

* Read `CHANGELOG.md` rules and search it for what you touch; add a short entry under "Unreleased". Run `sh scripts/security-scan.sh`
  before any build, lint or commit. No push, no PR, no deploy: commit locally on the slice's branch.
* Forward-only migrations, next free number. Do not edit an existing migration. New definer functions go in
  `SECURITY-DEFINER-INVENTORY.md` and both lists in `test/securityDefiner.test.ts`.
* New audit event kinds: add them BY HAND to `apps/api/test/fixtures/schoolAuditClassification.json`. Never regenerate it
  with `SCHOOL_AUDIT_WRITE_SNAPSHOT=1` (it drops real kinds).
* Tests: real Postgres integration tests in `apps/api/test/`, the Lite View acceptance numbers above, tenant isolation (a second school
  cannot read or change any of it), permission denial, and the migration on a database that already has fee items.
* Run: `npm run build --workspace @figbloom/api`, a fresh `migrate` and `migrate:verify` (and a second `migrate`: no-op), `openapi:check`,
  `typecheck`, eslint on changed files, `api:types:check` (regenerate `schema.d.ts`; `openapi-typescript` is not installed in the main
  checkout: use a copy outside the repo), and the finance, audit, openapi, security-definer, rls and architecture test files.
* Report each check as passed, failed, not run or not applicable, with the command.

## Addendum: a fee names a level as well as a year number (migration 187)

`finance_fees` and `finance_fee_items` carry a nullable `education_level` beside `form_level`. A class is the pair (`education_level`,
`form_level`), and Playgroup, PP1, Grade 1 and Form 1 are all year 1, so a fee for "year 1" reached all four. With a level, "Grade 1 only"
reaches Grade 1 and nothing else.

* NULL (every fee made before 187, and any fee made without one) keeps the old rule: every class at that year number. Nothing was backfilled.
* The level is only valid with `applies_to = 'form_level'` and a year that level takes (the classes' own pairs, checked by the database too).
* Billing (`feeApplies`, `billingPlan.ts`): an item with a level reaches a learner whose class in the billed year has that level. A class with
  no level recorded counts as `secondary`, as the web reads it.
* `PATCH /fees/{id}`: a request that changes `applies_to` or `form_level` and names no `education_level` clears the level (the number-only
  form), as one that changes the paybill and names no account clears the account (migration 181). A request that leaves who pays as it is
  leaves the level. The live `POST /fee-items` and `PATCH /fee-items/{id}` know no level: a new item never joins a fee that names one.
* The Add fee form ticks several year groups and sends one fee per year group (same name, heading and amounts), so each can be changed alone.
* Not done: the uniform price list (`uniform.ts`) and announcement audiences still match the year number only. (The uniform price list was done
  next, see the addendum below; announcement audiences still match the number only.)

## Addendum: a uniform item names a level as well as a year number (migration 189)

`finance_uniform_items` carries a nullable `education_level` beside `form_level`, with the same meaning and the same rules as a fee (migration 187):
a "Grade 1 jersey" is sold to Grade 1 and nothing else, and an item made before 189 (NULL) is still sold to every class at that year number.

* The CHECK is the fee one (a level only with `applies_to = 'form_level'` and a year the level takes); `GRANT UPDATE (education_level)`.
* The uniqueness of an item (name, size, audience) now includes the level, so "Jersey (M)" for Playgroup, PP1 and Grade 1 are three items. The
  index only got looser: every existing row has no level.
* A sale (`sellUniform`) matches with `feeApplies` and the learner's class level (a class with no level recorded counts as `secondary`). The
  refusal names the year group in the school's words when the item names a level ("... is only sold to Grade 1, and Amina is in PP1").
  Sales snapshot name, size and price and carry no audience, so past sales are untouched.
* `PATCH /uniform/items/{id}`: as for a fee, a request that changes `applies_to` or `form_level` and names no `education_level` clears the level;
  one that leaves who it is for as it is leaves the level. `finance.uniform.item_created` / `item_updated` audit details carry `educationLevel`.
* The Add item form ticks several year groups and sends one item per year group (same name, size and price), so each price can be changed alone.
  Changing an item keeps the single select (the school's year groups, and "Every class at year N" for an item that names none).
* Other pricing screens were looked at: Transport prices (fare bands, priced by stop), Activities (a fee per activity, already a `finance_fees`
  fee) and Optional fees (a fee and a class) have no year group choice of their own. The old per-term fee items editor (`FeeItemsEditor.tsx`) is
  not opened from anywhere. Announcement audiences are not prices and still match the year number only.
