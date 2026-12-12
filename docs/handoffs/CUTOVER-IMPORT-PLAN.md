# Point 1: Clean-Start Cutover Data Import Plan (Term 1 2027)

**Date:** 7 December 2026  
**Tooling:** [`scripts/supabase-to-api/`](../../scripts/supabase-to-api/README.md) (`--cutover-key-data` mode) + [`POST /v1/tenants/:tenantId/finance/opening-balances`](../../apps/api/src/http/routes/finance.ts)

---

## 1. Scope (What Moves vs. What Stays in Read-Only Supabase Archive)

| Carried at Cutover (`--cutover-key-data`) | Left in Read-Only Supabase Archive |
|---|---|
| School + organisation + profile fields | Historical attendance registers & early sign-outs |
| Academic years/terms (Term 1 2027 + `2026 Opening Balances` prior-year term) | Historical assessments, exam marks, report cards |
| Classes, subjects, teaching assignments, class teachers | Historical payment transactions, proofs, M-Pesa logs |
| Staff directory records (no passwords — re-invited via API) | Announcements, chat messages, audit logs |
| Active learners + class placements + guardians + links | — |
| **Opening fee balances owed** (aggregated net balance per active learner) | — |

---

## 2. How Opening Fee Balances Work (Zero Interference with Term 1 2027 Billing)
1. **Integer Aggregation (`scripts/supabase-to-api/lib/openingBalances.mjs`):**
   - Sums `total_cents - paid_cents` across all `fee_invoices` per `student_id` in exact integer cents (no floating point, no rounding).
   - Verifies school country is `KE` (`KES` only; non-KE schools flag `school_currency_not_kes`).
2. **Three Buckets:**
   - **Positive Whole-Shilling Balances Owed (`net > 0`, `net % 100 === 0`):** Imported into a dedicated non-current prior-year term (`"2026 Opening Balances"`, `2026-12-01`..`2026-12-31`, `is_current: false`) via `POST /v1/tenants/:tenantId/finance/opening-balances` with deterministic `Idempotency-Key: mig:opening_balance:<student_id>`. Using the `2026 Opening Balances` term guarantees Term 1 2027 `POST /finance/billing-runs` bills every learner cleanly without `already billed for term` collisions.
   - **Positive Non-Whole-Shilling Balances (`net % 100 !== 0`):** Flagged as `blocked` (`non_whole_shilling_balance_requires_override`) in `plan-report.json` until supplied in `overrides.json` (`opening_balances.<admission_no>.amount_minor`).
   - **Credits / Overpayments (`net < 0`):** Listed separately in `plan-report.json` (`openingBalancesCredits`) for bursar review/manual entry (never silently dropped or converted to negative invoices).

---

## 3. Verification Performed (Synthetic Single-School Dry-Run)
- Tested `node scripts/supabase-to-api/load.mjs --snapshot <tmp> --state <tmp> --cutover-key-data` on a synthetic single-school fixture (`kijani-high`):
  - Planned `school: 1`, `academic_years: 1`, `terms: 1`, `staff: 1`, `classes: 1`, `learners: 1`, `class_placements: 1`, `guardians: 1`, `guardian_links: 1`.
  - Planned `openingBalances`: `learnersWithInvoices: 1`, `owedCount: 1`, `owedTotalMinor: 1500000` (KES 15,000), `blockedCount: 0`.

---

## 4. Exact Commands to Run the Real Single-School Dry-Run (Once `SOURCE_DATABASE_URL` Is Provided)

Run outside the repository (both scripts refuse any path inside the git repo):

```bash
# 1. Read-only snapshot of one school (no attendance registers extracted)
SOURCE_DATABASE_URL="postgresql://<readonly_user>:<pass>@<supabase_host>:5432/postgres" \
  node scripts/supabase-to-api/extract.mjs \
  --out /tmp/sms-cutover-snap \
  --school <school-slug> \
  --cutover-key-data

# 2. Dry-run plan (sends zero HTTP requests; writes plan-report.json with counts & blocked IDs only)
node scripts/supabase-to-api/load.mjs \
  --snapshot /tmp/sms-cutover-snap \
  --state /tmp/sms-cutover-state \
  --school <school-slug> \
  --cutover-key-data
```

Once overrides (e.g., missing learner gender or non-whole-shilling balances) are reviewed in `/tmp/sms-cutover-state/plan-report.json`, add `--overrides fixes.json --apply --allow-remote` against the target API.
