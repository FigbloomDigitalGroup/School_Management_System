# Expenses and other income

What a school has paid out, and what it received besides fees. With the fee payments the system already holds, this is what the "Income and
expenditure" report is made of.

Plan approved by the owner on 25 Dec 2026, in five steps. This document describes the API of steps 1 (expenses and other income), 3 (the
report), 4 (the budget) and 5 (receipts); the pages are in `apps/web/src/screens/admin` (`Expenses.tsx`, `IncomeExpenditureReport.tsx`).

## Owner decisions (25 Dec 2026)

1. **Money counts when it is paid** (cash basis), so the report matches the Collections report. Unpaid fees are a note on the report, not
   income; a bill the school still has to pay is not an expense yet.
2. **Other income** (a grant, a donation, hall hire) is recorded too, from the first release.
3. **Salaries** are one total a month. No staff names: the category is `Salaries` and the entry says what was paid in all.
4. **Who**: the school's administrators and holders of the Fees area (the bursar) record, correct, see the report and manage the
   categories. Teachers, other staff, parents and students have nothing here.
5. **No approval step** in the first release. Every entry shows who recorded it, who last corrected it and who cancelled it.
6. **A stock delivery does not become an expense by itself.** The bursar records the payment.

## Permissions

| Code | Allows |
|---|---|
| `resource.expense.read` | the categories, the expenses with their receipts, the other income, the budget and the periods; the report, together with `resource.finance.read` |
| `resource.expense.write` | record, correct and cancel entries; add and remove receipts; add, rename, order, archive and restore categories; set the budget |

- `school_admin` and `super_admin` hold both through the role catalogue (migration 213).
- The Fees area implies both however it is held: a direct grant, a school role, or an organisation administrator's delegation of
  `area.fees` (`EXPENSES_IMPLIED`, `src/modules/rbac/authorize.ts`). They are kept out of `FEES_AREA_IMPLIED`, so a school could later give
  one without the other.
- `resource.expense.read` alone is a working read-only access. No screen offers it today.

## Data (migrations `213_expenses_and_other_income.sql`, `214_expense_budget.sql` and `215_expense_receipts.sql`)

- `finance_expense_categories`: `name` (one per school, ignoring case and spacing), `sort_order`, `archived_at`. Every school gets the same
  ready-made list, the schools there are by the migration and each new one by a trigger on `tenants`: Salaries, Food, Transport and fuel,
  Water, power and internet, Repairs, Teaching materials, Office and printing, Cleaning and security, Exams and activities, Rent, Licences and
  insurance, Bank charges, Refunds to parents, Other. The school may rename, add, order and archive; nothing is deleted. At most 200, counting
  archived ones. `Refunds to parents` is in the list because the system keeps no refund record.
- `finance_expenses`: `spent_on`, `category_id`, `amount_minor`, `payee`, `method` (`mpesa`, `bank`, `cash`, `cheque`), `reference`, `note`,
  and who recorded, last corrected and cancelled it.
- `finance_other_income`: `received_on` and `source` instead of the day, the category and the payee; the rest is the same.
- `finance_expense_budgets` (214): one `amount_minor` for a category in an academic year, who set it first and who changed it last. An amount
  taken away becomes null; the row stays.
- Receipts (215) have no table of their own: they are the files in `storage_objects` of the type `expense_receipt` whose owner is the expense.

No fee, invoice or payment table is touched. The worker reads none of the four tables. Row security is forced on all of them, by school.

## Rules

- **The day** is the day the money moved. It cannot be in the future by the school's own calendar (`tenants.timezone`), nor before
  2000-01-01.
- **The amount** is in cents, more than 0 and at most KSh 1,000,000,000. Cents are allowed, as for a payment.
- **The reference and the note** may be left out, for every method.
- **A correction** may change anything the entry says. The entry then names who made it and when; saving without a change corrects nothing. An
  expense under an archived category can still be corrected, but no expense can be recorded under one or moved into one.
- **A cancellation** needs a reason of 3 to 300 characters and is final. The entry leaves every total and stays in the list with its reason, who
  cancelled it and its receipts.
- **Renaming a category** renames it on the expenses already under it: it is the same category.
- **An `Idempotency-Key`** on the two recording endpoints makes a double click, or a retry after a lost answer, record one entry.

The database holds the same rules without the API: `finance_money_entries_guard` keeps who recorded an entry, when and for which school;
makes a cancelled entry final; lets a cancellation change nothing else; and stamps a correction itself. The application role cannot delete an
entry, nor write `created_by`, `created_at` or `updated_at`.

A school cannot read its audit log (migration 196), which is why the entry itself says who did what. The audit log still gets every change
(`finance.expense.*`, `finance.other_income.*`, `finance.expense_category.*`): the ids, the day, the amount, the method and which fields
changed. It never gets who was paid, where money came from, a reference, a note or a reason, since they may name a person.

## Endpoints

Under `/v1/tenants/{tenantId}/finance`:

| Method and path | Does |
|---|---|
| `GET /expense-categories?archived=` | the categories, in the school's order |
| `POST /expense-categories` | add one |
| `PATCH /expense-categories/{categoryId}` | rename, order, archive, restore |
| `GET /expenses?from=&to=&category_id=&method=&q=&voided=` | the list, newest day first, paged, with `totals` |
| `POST /expenses` | record one |
| `PATCH /expenses/{expenseId}` | correct one |
| `POST /expenses/{expenseId}/void` | cancel one, with a reason |
| `GET /other-income?from=&to=&method=&q=&voided=` | the list, as above |
| `POST /other-income` | record one |
| `PATCH /other-income/{incomeId}` | correct one |
| `POST /other-income/{incomeId}/void` | cancel one, with a reason |
| `GET /expense-budget?academic_year_id=` | the year's budget by category, beside what was spent |
| `PUT /expense-budget` | set, change or take away the budget of the categories named |
| `GET /periods` | the academic years, newest first, with their terms: names and dates |
| `GET /reports/income-and-expenditure?term_id=` or `?academic_year_id=` or `?from=&to=` | the report |

Receipts are sent, opened and removed through the storage endpoints ("Receipts", below).

`totals` covers everything the filters match, not only the page: `count` and `amount_minor` are the live entries, `voided_count` the cancelled
ones. `q` looks in who was paid (or where the money came from), the reference and the note; it is literal text, with no wildcards.

## Receipts

A receipt is a photo (JPEG, PNG or WebP) or a PDF of up to 10 MiB kept with an expense, at most five on one (`src/modules/finance/expenseReceipts.ts`).
Other income has none.

- **Adding one** is the upload of every stored file (`STORAGE-OWNER-TYPES.md`) with the type `expense_receipt` and the expense's id as
  `owner_resource_id`: `POST /storage/objects`, the bytes to the address it answers, `POST /storage/objects/{objectId}/complete`. Opening one is
  `POST /storage/objects/{objectId}/download-url`, removing one `DELETE /storage/objects/{objectId}`. The two permissions above decide, as they
  do for the expense itself.
- **Every expense in an answer has `receipts`**, in the order they were added: the file's name, type and size, who added it and when. A file that
  has not arrived whole, and one removed again, is not in it.
- **The expense comes first.** It is recorded without its receipts and each file is added to it afterwards, so no expense is lost to an upload
  that fails. Adding or removing a receipt is not a correction.
- **A cancelled expense keeps its receipts**: they open, and none is added or removed (409). The same answer when there are five already. The
  expense is asked when an upload starts and again when it finishes, with its row held, so of two files that arrive together at the limit one gets
  in.
- **Removing one deletes the file for good.** Its row stays in `storage_objects` with who removed it and when. The audit log gets
  `storage.object.*` as for every stored file: the id, the type and the size, never the file's name.
- **A file just added opens after a few seconds** in production: links work once the file has been scanned (`infra/lib/data-stack.ts`) and answer
  403 before. The page asks again by itself.

## The income and expenditure report

`src/modules/finance/incomeExpenditure.ts`. It stores nothing: it is worked out from the successful fee payments, the other income and the
expenses each time it is asked for, so a correction or a cancellation is in it at once.

- **The period** is exactly one of a term, an academic year or two days, first and last included. A year is taken by its own dates, so it
  includes the holidays; a term does not.
- **Fee payments** (`fee_payments`) are every payment that went through, whole, on the day it was completed by the school's calendar
  (`tenants.timezone`). That is the rule of the Collections report, and both come to the same for the same days. They are one figure: a
  payment settles an invoice, and nothing says which fee on it was paid.
- **Other income** and **expenses** are the entries of those days that are not cancelled. `expenses` has a line for every category in use,
  also with nothing under it, and for an archived one only when it has expenses in the period. A category shows its name of today.
- `left_over_minor` is the income less the spending; it is negative when more was spent. It is not the bank balance: opening balances, loans
  and bills not yet paid are not in the system.
- `first_expense_on` is the day of the school's earliest expense, whatever the period. The page warns when it is after the first day of the
  period, so months with nothing recorded are not taken for months with nothing spent.
- **The budget** is given for a whole academic year only: `budget_minor` on each category and `total_budget_minor`. For a term and for two days
  they are null.
- `unpaid_fees` is what is still owed on the invoices of the period's terms (for two days: of the terms they touch) by the rule of the Fee
  balances report: billed less paid, never below nothing, cancelled invoices left out. It is as of today, not as of the end of the period, and
  is in no total. Null when the period touches no term.

The report needs both `resource.expense.read` and `resource.finance.read`, since it adds up what each of them protects. `GET /periods` exists
because a bursar with only the Fees area may not read the academic calendar (`resource.academics.read`); it gives names and dates and nothing
else, without archived terms.

## The budget

`src/modules/finance/expenseBudgets.ts`. One amount for each category in an academic year: what the school means to spend. It is a plan. It may be
changed or taken away at any time, it stops no expense, and nothing but the difference is worked out from it.

- `PUT` names the categories to change; the ones left out keep their budget, so two people who work on different categories do not undo each
  other's. An amount from 0 to KSh 1,000,000,000; 0 means nothing is to be spent, null means there is no budget. Every category and the year must
  be the school's own, or nothing is changed (404).
- What was spent is counted by the report's own query (`spendingByCategory`), from the year's first day to its last. The budget page and the
  report's year view therefore always agree.
- Every category that takes expenses now is listed, with or without a budget; an archived one while it has a budget or expenses in the year.
- `total_spent_minor` counts every category, also those with no budget; the page says how much of it that is.
- `changed_at` and `changed_by_name` say who changed the year's budget last. The audit log gets `finance.expense_budget.changed` with what each
  amount was and became; a request that changes nothing writes nothing.

## Not built

- Not planned for the first release: supplier bills not yet paid, approvals, the phone app, importing old expenses from a spreadsheet,
  provisions, eTIMS, a ledger or a balance sheet.
- Closing a period. An entry of a past month can be corrected or cancelled at any time, so a report printed again later may differ.
- The full-school export (`src/modules/reporting/fullSchoolExport.ts`) does not include expenses, their receipts or other income.
