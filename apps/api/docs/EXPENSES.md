# Expenses and other income

What a school has paid out, and what it received besides fees. With the fee payments the system already holds, this is what the "Income and
expenditure" report is made of.

Plan approved by the owner on 25 Dec 2026, in five steps. This document describes the API of steps 1 (expenses and other income) and 3 (the
report). The later steps are listed at the end.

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
| `resource.expense.read` | the categories, the expenses, the other income and the periods; the report, together with `resource.finance.read` |
| `resource.expense.write` | record, correct and cancel entries; add, rename, order, archive and restore categories |

- `school_admin` and `super_admin` hold both through the role catalogue (migration 213).
- The Fees area implies both however it is held: a direct grant, a school role, or an organisation administrator's delegation of
  `area.fees` (`EXPENSES_IMPLIED`, `src/modules/rbac/authorize.ts`). They are kept out of `FEES_AREA_IMPLIED`, so a school could later give
  one without the other.
- `resource.expense.read` alone is a working read-only access. No screen offers it today.

## Data (migration `213_expenses_and_other_income.sql`)

- `finance_expense_categories`: `name` (one per school, ignoring case and spacing), `sort_order`, `archived_at`. Every school gets the same
  ready-made list, the schools there are by the migration and each new one by a trigger on `tenants`: Salaries, Food, Transport and fuel,
  Water, power and internet, Repairs, Teaching materials, Office and printing, Cleaning and security, Exams and activities, Rent, Licences and
  insurance, Bank charges, Refunds to parents, Other. The school may rename, add, order and archive; nothing is deleted. At most 200, counting
  archived ones. `Refunds to parents` is in the list because the system keeps no refund record.
- `finance_expenses`: `spent_on`, `category_id`, `amount_minor`, `payee`, `method` (`mpesa`, `bank`, `cash`, `cheque`), `reference`, `note`,
  and who recorded, last corrected and cancelled it.
- `finance_other_income`: `received_on` and `source` instead of the day, the category and the payee; the rest is the same.

No fee, invoice or payment table is touched. The worker reads none of these tables. Row security is forced on all three, by school.

## Rules

- **The day** is the day the money moved. It cannot be in the future by the school's own calendar (`tenants.timezone`), nor before
  2000-01-01.
- **The amount** is in cents, more than 0 and at most KSh 1,000,000,000. Cents are allowed, as for a payment.
- **The reference and the note** may be left out, for every method.
- **A correction** may change anything the entry says. The entry then names who made it and when; saving without a change corrects nothing. An
  expense under an archived category can still be corrected, but no expense can be recorded under one or moved into one.
- **A cancellation** needs a reason of 3 to 300 characters and is final. The entry leaves every total and stays in the list with its reason and
  who cancelled it.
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
| `GET /periods` | the academic years, newest first, with their terms: names and dates |
| `GET /reports/income-and-expenditure?term_id=` or `?academic_year_id=` or `?from=&to=` | the report |

`totals` covers everything the filters match, not only the page: `count` and `amount_minor` are the live entries, `voided_count` the cancelled
ones. `q` looks in who was paid (or where the money came from), the reference and the note; it is literal text, with no wildcards.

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
- `unpaid_fees` is what is still owed on the invoices of the period's terms (for two days: of the terms they touch) by the rule of the Fee
  balances report: billed less paid, never below nothing, cancelled invoices left out. It is as of today, not as of the end of the period, and
  is in no total. Null when the period touches no term.

The report needs both `resource.expense.read` and `resource.finance.read`, since it adds up what each of them protects. `GET /periods` exists
because a bursar with only the Fees area may not read the academic calendar (`resource.academics.read`); it gives names and dates and nothing
else, without archived terms.

## Not built yet

- The budget (step 4) and receipt photos (step 5). The pages of steps 2 and 3 are in `apps/web/src/screens/admin` (`Expenses.tsx`,
  `IncomeExpenditureReport.tsx`).
- Not planned for the first release: supplier bills not yet paid, approvals, the phone app, importing old expenses from a spreadsheet,
  provisions, eTIMS, a ledger or a balance sheet.
- Closing a period. An entry of a past month can be corrected or cancelled at any time, so a report printed again later may differ.
- The full-school export (`src/modules/reporting/fullSchoolExport.ts`) does not include expenses or other income.
