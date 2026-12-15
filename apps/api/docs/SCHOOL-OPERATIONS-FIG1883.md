# School Operations Modules (FIG-1883, Migration 173)

Phase 3 closing implementation for the five remaining school operations domains (`FIG-1883`) on `apps/api`:

## 1. Fee Arrears Carry-Forward (`POST /v1/tenants/:tenantId/finance/arrears/carry-forward`)
- **Permission & Reauth**: requires `resource.finance.administer` and `assertRecentAuth` (`403 reauth_required` otherwise).
- **Idempotency**: tracked in `finance_arrears_carry_forwards` via `UNIQUE (tenant_id, source_invoice_id, target_term_id)`. Re-running for the same source/target pair skips already carried invoices without double-charging.
- **Mechanics**: inspects non-voided invoices in `source_term_id` for active learners where `total_minor - paid_minor >= 100` (whole shilling remainder `wholeShillingArrearsMinor`), creates a target invoice in `target_term_id` if absent, posts an opening-balance charge into `finance_charges` (so DB triggers recompute `charges_minor` and `total_minor`), records the mapping row, and emits `finance.arrears.carried_forward`.

## 2. NEMIS Learner Identifiers & Export
- `GET /v1/tenants/:tenantId/learners/nemis-export` (`resource.learner.read`): lists active learners with `admission_no`, `full_name`, `gender`, `date_of_birth`, `upi_no`, `birth_cert_no`, and `nemis_synced_at`.
- `PATCH /v1/tenants/:tenantId/learners/:learnerId/nemis` (`resource.learner.write`): updates existing `learners.upi_no` (<= 20 chars), `learners.birth_cert_no` (<= 30 chars) from migration 158 and stamps `learners.nemis_synced_at`; emits `learner.nemis.updated`.

## 3. Learner Exeats
- `GET /v1/tenants/:tenantId/exeats` (`resource.learner.read`)
- `POST /v1/tenants/:tenantId/exeats` (`resource.learner.write`, emits `learner.exeat.requested`)
- `PATCH /v1/tenants/:tenantId/exeats/:exeatId` (`resource.learner.write`): enforces state machine transitions:
  - `requested` -> `approved` | `rejected` | `cancelled` (emits `learner.exeat.decided`)
  - `approved` -> `out` | `cancelled` (emits `learner.exeat.status_changed`)
  - `out` -> `returned` (stamps `returned_at`, emits `learner.exeat.status_changed`)

## 4. Library Catalogue & Circulation
- `GET /v1/tenants/:tenantId/library/books` (`resource.inventory.read`)
- `POST /v1/tenants/:tenantId/library/books` (`resource.inventory.write`, emits `library.book.created`)
- `GET /v1/tenants/:tenantId/library/loans` (`resource.inventory.read`)
- `POST /v1/tenants/:tenantId/library/loans` (`resource.inventory.write`): atomically decrements `copies_available` (`WHERE copies_available > 0`, returning `409 conflict` when exhausted) and emits `library.loan.issued`.
- `POST /v1/tenants/:tenantId/library/loans/:loanId/return` (`resource.inventory.write`): settles an active loan as `returned` (incrementing `copies_available` capped by `copies_total`) or `lost`; emits `library.loan.returned`.

## 5. Boarding Houses & Bed Allocations
- `GET /v1/tenants/:tenantId/boarding/houses` (`resource.learner.read`)
- `POST /v1/tenants/:tenantId/boarding/houses` (`resource.learner.write`, emits `boarding.house.created`)
- `GET /v1/tenants/:tenantId/boarding/allocations` (`resource.learner.read`)
- `POST /v1/tenants/:tenantId/boarding/allocations` (`resource.learner.write`): locks house, verifies remaining capacity and active-learner uniqueness (`409 conflict` if full or already allocated), emits `boarding.allocation.created`.
- `POST /v1/tenants/:tenantId/boarding/allocations/:allocationId/vacate` (`resource.learner.write`, sets `status = 'vacated'`, stamps `vacated_at`, emits `boarding.allocation.vacated`).

## 6. Data Retention Policy (`migration 174`)
- `GET /v1/tenants/:tenantId/retention-policy` (`resource.school_profile.read`): returns the stored school retention policy or platform defaults (`DEFAULT_RETENTION_POLICY` with `is_default: true`).
- `PUT /v1/tenants/:tenantId/retention-policy` (`resource.school_profile.write`, `mayAdminister`, `assertRecentAuth`): validates statutory day windows (`audit` / `attendance`: 365–3650, `finance`: 1825–3650, `learner_records`: 1825–7300, `visitor_log`: 30–1825), upserts `school_retention_policies`, and emits `school.retention_policy.updated`.

## 7. What the school's audit log shows (`migration 175`)
`school_audit_events` shows an event kind only if it names the kind, so these were hidden until 175: `library.*`, `boarding.*` and `learner.exeat.*` appear under **operations**; `learner.nemis.*` and `school.retention_policy.*` under **provisioning**. `finance.arrears.carried_forward` is shown under **financial** (the `finance.` rule). `auth.account.deleted` (172) stays hidden. The decided category of each kind is in `test/fixtures/schoolAuditClassification.json`; the test `schoolAudit.test.ts` compares it with what the database returns.
