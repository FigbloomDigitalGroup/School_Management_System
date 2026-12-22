-- 196: schools no longer read their own audit log. Forward-only; no earlier migration is edited.
--
-- Migration 106 gave `resource.audit.read` (GET /v1/tenants/{tenantId}/audit-events) to the school_admin role, and the API also
-- gave it to every full administrator and to holders of the Audit area. The owner decided schools should not see the audit log,
-- so this takes the school_admin role row away; the API no longer adds the permission for a full administrator or for the Audit
-- area (src/modules/rbac/authorize.ts). A platform super administrator keeps its role row (106), and reads every school's events
-- through the platform console as before (GET /v1/platform/audit-events, platform.audit.read).
--
-- Nothing else changes: the permission, the route, the function school_audit_events and the area name `audit` (still listed in
-- the delegable areas of migrations 025 and 026, and in staff_area_grants where it was given) all stay, so no stored grant is
-- refused; the area simply opens nothing. Events are still written exactly as before.

DELETE FROM role_permissions
WHERE role = 'school_admin'
  AND permission_code = 'resource.audit.read';
