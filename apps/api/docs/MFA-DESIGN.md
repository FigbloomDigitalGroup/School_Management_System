# MFA design for privileged roles (P1-A — design only)

**Status:** Design artefact. **Not enforced** in P1-A. Enforcement timing = Ancel decision D-6 / later hardening gate.

## Who

Privileged actors: `super_admin`, `org_admin`, `school_admin`, and any holder of `rbac.staff_areas.manage` / `rbac.school_roles.manage`.

## Proposed model

1. Optional TOTP secrets table (`mfa_factors`) keyed by `user_id`, encrypted at rest.
2. Session creation for privileged roles enters `mfa_pending` until a second factor succeeds.
3. Step-up re-auth for security-sensitive mutations (area grants, role assignment, password reset of others).
4. Recovery codes hashed like passwords; single-use.

## Explicit non-goals for P1-A

- No MFA challenge endpoints.
- No SMS OTP MFA (SMS provider absent).
- No claim of MFA compliance in audits until enforcement ships.

## Demo step codes (migration 171, 2026-12-09)

Enforcement shipped in migration 088: platform and organisation administrators, school administrators and anyone holding the Fees area are always asked
for a two-step code. For a **demo** school whose logins are shared on purpose, an authenticator app and a QR code is the wrong ask, so the operator command
`demo-logins` (`DEMO_STEP_CODE=123456`, see `infra/README.md`) can give such an account ONE fixed six-digit code instead.

- It is stored as a SHA-256 of the user id and the code in the owner-only table `mfa_demo_codes`; nothing in the product can write it, and the runtime role
  cannot read it except through `auth_demo_step_code_ok(code)`, which answers for the caller only.
- `auth_mfa_state` reports such an account as enrolled, so `GET /v1/auth/mfa/status` says `next: "challenge"` and the clients show the code prompt. The code is
  sent to the normal `POST /v1/auth/mfa/challenge`, behind the same throttle (five attempts at once, then one a minute; ten wrong in 15 minutes) and audited as
  `auth.mfa.verified` with `method: "demo_code"` (a wrong one as `auth.mfa.failed`). The session is stamped exactly as after a real code. The answer still says `method: "totp"`.
- The operator command applies it only to accounts the API would ask for a code (it asks `auth_mfa_state` itself), refuses an account that reaches anything
  outside the one demo school (a platform role, a membership of another school, an organization that has another school), writes `demo.step_code.set` /
  `demo.step_code.removed` audit events and never prints the code. `DEMO_STEP_CODE=remove` takes it away.
- It is a known, shared code on purpose. Never use it for a school with real people. A real authenticator enrolled on the same account keeps working beside it.
