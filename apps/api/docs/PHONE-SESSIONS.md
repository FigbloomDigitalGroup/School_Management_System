# Phone sessions and polling (design note, Linear FIG-1878 and FIG-1875)

Status: **proposal for the owner. Nothing here is built.** Read from `origin/dev-joe` on 5 Dec 2026; no code was run
for this note. Numbers marked *proposed* are the author's, not a policy: the owner sets them (section 6).

## 1. Why this note exists

The phone app will switch from Supabase to this API (phone M3). Two things in today's session rules do not suit a phone,
and one thing about polling interacts with them:

* A parent opens the app a few times a day. A guardian session ends after 30 minutes idle and 8 hours in all, with no
  refresh, so a parent would sign in almost every time they open the app.
* A driver's morning run can start before 06:00 and the afternoon run can end after 16:00. That is more than the 8 hour
  absolute limit, and the trip's background location pings are authenticated requests that start failing when it ends.
* The apps have no realtime, so they poll (buses every 10 s, an open chat every 4 to 5 s). Every authenticated request
  counts as activity, so an open screen keeps a session alive for ever.

## 2. How sessions work today (verified in the files named)

* **Table and minting.** `sessions` rows are created only through the definer function `auth_mint_session`, which
  checks an HMAC proof (`apps/api/src/modules/auth/session.ts` `createSession`, `sessionProof.ts`). The proof carries
  `mintedBy: "login" | "refresh"`. No refresh endpoint exists; nothing mints with `"refresh"`.
* **Absolute lifetime: 8 hours.** `SESSION_TTL_SECONDS` is capped at 28 800 in `apps/api/src/config.ts`, and migration 069
  adds `sessions_absolute_lifetime_chk` (`expires_at <= created_at + 8 hours 1 minute`, `NOT VALID`).
* **Idle timeout, decided per account.** `auth_session_idle_seconds(user)` (migration 069) returns 900 s for a platform
  role, an organization role or any non-parent school role, and 1 800 s for an account whose only active school role is
  `parent`.
* **Every request touches the session.** `findValidSession` calls `auth_touch_session(token_hash, interval)`. The
  session is valid only if it is not revoked, `expires_at > now()` and `last_seen_at` is inside the idle window; then
  `last_seen_at` is advanced at most every `SESSION_LAST_SEEN_INTERVAL_SECONDS` (default 60, max 120). An idle-expired
  session can never be revived. The function returns no `last_seen_at`.
* **What a client is told.** Login answers `{ token, expiresAt, user, activeTenantId }`. `GET /v1/auth/me` answers
  `session: { id, activeTenantId, expiresAt }` (`apps/api/src/http/routes/auth.ts`). **The idle window is not returned**
  (so half of FIG-1878's second bullet is already done: `expiresAt` exists).
* **Ends a session:** logout, password change or reset, membership deactivation, a disabled user
  (`apps/api/docs/ACCOUNT-LIFECYCLE.md`). Sensitive actions also need a recent password confirmation (`/v1/auth/reauth`).
* **MFA** is required for super admins, organization admins, school admins and anyone with the Fees area
  (`MFA-DESIGN.md`). Nothing below changes that.

## 3. What the phone needs

1. A parent or a driver stays signed in on their own phone for days, not minutes, without that being true of a browser on
   a shared computer.
2. One lost phone can be signed out without signing out everything else.
3. A driver's session outlives a full working day, and a screen left open does not extend any session.
4. The app can warn before a session ends (needs the idle window as well as `expiresAt`).
5. Nothing is lengthened for accounts that hold authority (administrators, Fees, platform, organization).

## 4. Options for 1 to 3

| | Idea | Good | Bad |
|---|---|---|---|
| **A (recommended)** | A *device session*: a second kind of `sessions` row, minted only at login, only for accounts whose active roles are all `parent`, `student` or `driver`, labelled with the device, with its own longer absolute and idle limits. | Small. Web sessions and every administrator rule stay exactly as they are. A device can be listed and revoked on its own. | A longer-lived bearer token on a phone. Needs a migration that touches definer functions (`auth_mint_session`, `auth_touch_session`, `auth_session_idle_seconds`) and the HMAC payload. |
| B | Only change the numbers by role (guardians and drivers get longer limits on every session). | No schema change beyond the policy function and the CHECK. | A browser session on a shared computer gets the long limit too. No per-device revoke. |
| C | Short access token plus a rotating refresh token (the `"refresh"` value is already reserved in the proof). | The usual pattern; a stolen access token is short-lived. | Most work: a refresh table, rotation and reuse detection, new endpoints, client changes in `packages/shared`. Can be built later on top of A. |

## 5. What each slice would contain

Do these in order. Slices 1 and 2 do not depend on the owner's choice of option.

**Slice 1: say the idle window (no migration).** `GET /v1/auth/me` adds `session.idleTimeoutSeconds`, read with the
existing, already granted `auth_session_idle_seconds(user)`. An additive contract change; regenerate the client types.
`lastSeenAt` is left out: the touch function does not return it, and adding it is slice 2's migration.

**Slice 2: a poll that does not count as activity (migration).**
* A request header (name proposed: `X-Figbloom-Poll: 1`) that the client sets only on timer-driven reads.
* `auth_touch_session` gets a flag. With the header it still checks that the session is valid (not revoked, not
  expired, not idle-expired) but does not advance `last_seen_at`. The flag can only ever *reduce* activity, so it cannot
  lengthen a session.
* Honoured on `GET` and `HEAD` only; ignored on every other method, so a write is always activity.
* Also returns `last_seen_at`, so `/auth/me` can report it.
* Client rule (phone and web): send the header on timer polls, never on a response to a person's tap; pause polling when
  the app is in the background and after 10 minutes without input.
* Tests: a poll never advances `last_seen_at`; a poll on an idle-expired or revoked session is still refused; the header
  on a `POST` is ignored; a request without it behaves as today.

**Slice 3: device sessions (migration, the large one; needs the owner's decisions below).**
* `sessions` gains `kind` (`web` | `device`, default `web`) and a short device label. The absolute-lifetime CHECK and
  `auth_session_idle_seconds` become kind-aware. `kind` goes into the HMAC mint payload so a mint cannot be forged into a
  device session.
* Login (`/auth/login/email`, `/auth/login/login-id`) takes an optional `client: { kind: "device", label }`. The server
  mints a device session only if every active role of the account is allowed (decision D2) and the account needs no MFA;
  otherwise it answers with a normal web session, or refuses, as the owner decides (D4). It never trusts the client to
  say which roles it has.
* `GET /v1/me/sessions` lists the caller's own sessions (kind, label, created, last seen); `DELETE /v1/me/sessions/{id}`
  revokes one of the caller's own. Password change and reset still revoke all of them.
* Every changed definer function is updated in `SECURITY-DEFINER-INVENTORY.md` and the RLS catalogue test; new throws
  go in `errors.inventory.test.ts`.
* The phone keeps the token in the keychain with `AFTER_FIRST_UNLOCK_THIS_DEVICE_ONLY` so the driver's background task can
  read it (phone M2/M3, not an API item).

## 6. Decisions for the owner

| # | Decision | Proposed (the owner sets the real values) |
|---|---|---|
| D1 | Option A, B or C? | A now; C later if wanted |
| D2 | Which roles may hold a device session? | `parent` and `driver`. Not `student` until decided; not teachers or any staff role; never an account with an organization, platform or Fees role |
| D3 | Limits for a device session | Parent: 30 days absolute, 14 days idle. Driver: 14 days absolute, 3 days idle. The driver's trip pings are requests, so they keep the session alive during a run |
| D4 | An account that needs MFA asks for a device session | Refused (normal 8 hour web session only), so MFA is never skipped by a long session |
| D5 | Does a person see and sign out their devices in the app's settings? | Yes (slice 3 adds the endpoints; the screen is a phone batch) |
| D6 | Header name for slice 2 | `X-Figbloom-Poll: 1` |

## 7. Risks and what is not covered

* A device session is a bearer token that lives for weeks: if a phone is stolen unlocked, the token is usable until the
  person revokes it, changes the password, or the limits end. Option C reduces this and is not proposed first.
* Slice 3 changes functions that decide who is signed in. It needs the same care (and review) as migration 069 and the
  R-02 work; it should not be rushed with the phone work.
* Not covered: push notifications, realtime transport, and session rules for the web.
* Not verified: this note was written from the code and migrations only; no test or request was run.
