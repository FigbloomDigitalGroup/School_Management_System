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

## Optional mode (`MFA_ENFORCEMENT=optional`, 2026-12-21)

Production and staging are set to `MFA_ENFORCEMENT=optional` in `infra/lib/service-stack.ts` (it takes effect when the API stack is deployed). Nobody is forced to set up two-step; each person chooses.

- **No migration, no database change.** `auth_mfa_state(uuid, uuid, text[])` still returns `(required, assured, enrolled)` as before (it is a live contract).
  The API reads it and, in this mode, treats `required` as false (`loadMfaState`). The question the API asks is `mfaAsked(config, state)`: under `enforce` it is
  `required` (the role decides), under `optional` it is `enrolled` (the person decides). `assertMfaAssurance` and `GET /v1/auth/mfa/status` (`next`) both use it.
- **What a person sees.** Sign-in never sends anyone to enrol (`next` is `none` until they have a factor). On the web, the account page's "Two-step verification" card
  has **Set up**; platform and organization administrators have no account page, so the same card is in the avatar menu ("Two-step verification"). The phone has no
  set-up screen: it only shows the existing code prompt to someone who turned it on from the web.
- **Once on, it is real.** An enrolled person is asked for a code on every new session (`403 mfa_required`, `next: "challenge"`); the session that finished the set-up
  is already assured. A half-finished set-up (`mfa_factors.verified_at` still empty) asks for nothing. A recovery code opens a session; `POST /v1/auth/mfa/disable` turns it
  off again (password confirmation needed) and leaves no session locked out.
- **Already-enrolled administrators stay protected**: they are enrolled, so they are still asked. A demo-code account (migration 171) counts as enrolled, so it is
  still asked for its fixed code.
- **Lost phone and recovery codes** are unchanged: a school administrator's `POST /v1/auth/mfa/admin-reset`, a platform administrator's reset, and the operator command
  `mfa-reset` all still work and do not depend on the mode.
- **Config rules.** `MFA_ENFORCEMENT` is `enforce` (default), `optional` or `off`. `off` is refused outside local/test. `MFA_REQUIRED_ROLES` cannot be combined with
  `optional` (optional means nobody is forced), and the API refuses to start with both. Going back to the role-based rule is one setting: `MFA_ENFORCEMENT=enforce`.
- `GET /v1/auth/mfa/status` reports the mode in `enforcement`; the web card reads it, so the same web build is right in both modes.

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
