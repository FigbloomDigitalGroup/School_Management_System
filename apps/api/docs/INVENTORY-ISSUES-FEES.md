# Inventory issue history and fee charges (W1.7)

Covers the capability flags `Inventory.issueHistory`, `Inventory.issueNote` and `Inventory.chargeToFees`
(`docs/handoffs/HIDDEN-CONTROLS-ROADMAP.md`, slice W1.7). API only; the web half is a separate PR.

## Issue history

`GET /v1/tenants/{tenantId}/inventory/issues` keeps its default: open issues (`status=out`). Add `?status=` with one of
`all`, `out`, `returned`, `damaged` or `lost` for the full history or one status; anything else is `400`. The status and
the tenant are part of the keyset cursor fingerprint, so a cursor from one filter is refused on another. Order is
`issued_at` newest first. Needs `resource.inventory.read`.

Every issue now carries `note` (`string | null`, up to 1,000 characters, the column's own limit).
`POST .../inventory/issues` accepts an optional `note`; it is trimmed, an empty note is stored as `null`, and the note
text is never copied into an audit event.

There is one `note` column per issue. Closing an issue (`POST .../issues/{issueId}/close`) already took its own `note`
and still does: a close note replaces the note given at issue time, and a close without a note keeps it.

## Charge a lost or damaged item

The existing `POST /v1/tenants/{tenantId}/finance/invoices/{invoiceId}/charges` accepts an optional
`inventory_issue_id` (uuid) next to `amount_minor` and `reason`. When it is given:

| Case | Answer |
| --- | --- |
| issue not found in this school (including another school's issue) | `404` |
| issue is not closed as `lost` or `damaged` (still `out`, or `returned`) | `409` |
| issue is a staff-holder issue, or belongs to a different learner than the invoice | `400` |
| issue already has an active (not voided) charge | `409` |
| not a uuid | `400` |

The issue row is locked (`FOR UPDATE`) inside the same transaction as the invoice lock and the charge insert, so two
people charging the same issue at once cannot both succeed. Everything that applied to a charge still applies: fee
authorization (`resource.finance.administer`), whole-shilling amounts, the current-term invoice only, the paid-balance
checks and the `Idempotency-Key` handling. Requests without the field behave exactly as before.

The link is stored on the finance charge row and is returned as `inventory_issue_id` (`string | null`) on each entry of
`charges` in `GET .../finance/invoices/{invoiceId}`. It cannot be changed afterwards.

**Voiding a charge frees its issue.** `POST .../charges/{chargeId}/void` keeps the charge row (voided), and the issue
can be charged again; the uniqueness is "one active charge per issue". The audit event `finance.charge.added` carries
the issue id (no note text).

## Database (migration `131_inventory_issue_charges.sql`)

- `inventory_issues (id, tenant_id)` becomes a unique key so the foreign key below is same-school.
- `finance_charges.inventory_issue_id` with a composite `(inventory_issue_id, tenant_id)` foreign key
  (`ON DELETE RESTRICT`), and a partial unique index `(tenant_id, inventory_issue_id)` over active (`voided_at IS NULL`)
  linked charges.
- `finance_charges_inventory_issue_guard()` (an invoker trigger, no grants): on insert the issue must be `lost` or
  `damaged`, belong to a learner, and that learner must be the invoice's learner; on update the link cannot change.
  The API checks the same things first for readable errors; the trigger holds even for a caller that skipped the API.
- No new policies: both tables keep their existing row-level security.

An earlier branch of this work (`feature/api-inventory-issues-fees-w17`, migration `130_inventory_issue_charges.sql`)
was written before W1.6 took migration 130; this slice renumbers it to 131 and adds the void-frees-the-issue rule.
