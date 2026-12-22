-- A learner can be taken off the bus (follows 057_transport_core.sql, 060_stage12_13_grants_hardening.sql, 126_activities_edit_archive.sql). Forward-only. No earlier migration is edited.
-- (Numbered 193 because 191 and 192 are taken by open branches that are not merged yet; the runner orders by file name and has no gap rule.)
--   Choosing "Doesn't take the bus" for a learner who rides did nothing: the API could put a learner on a route (PUT /learner-transport) but
--   never take one off, and the application role could not delete from learner_transport (057 granted DELETE, 060 took it away again:
--   "junction DELETE revoked (no hard-delete API yet)"). The API now has DELETE /v1/tenants/{tenantId}/learner-transport/{learnerId};
--   this migration gives the application role the one privilege that call needs.
--   learner_transport is a junction with one row per learner: the route, stop and trip the learner rides today. Billing, the riders lists
--   and the trip boarding rules read that row, so deleting it IS "off the bus". It holds no money and nothing refers to it (an invoice
--   snapshots its own lines); every removal is audited (transport.learner.unassigned, with the route, stop and trip the learner had).
--   This is the same kind of exception as activity_members and activity_patrons (126) and finance_fee_choices (183): table-level DELETE
--   for the application role on a junction, nothing else widened. UPDATE stays column-level, TRUNCATE, REFERENCES and TRIGGER stay
--   revoked, and the tenant policy of 057 is FOR ALL with a tenant check, so a school can only ever remove its own learners' rows.
-- All additive. Nothing the CHANGELOG lists as live is removed, renamed or given other arguments or returned columns.

GRANT DELETE ON learner_transport TO figbloom_app;
