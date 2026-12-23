# Sign-in invitations (People page)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.


On the API a sign-in is made by an **invitation**, not by the school choosing a password. The People page now has:

- **Learner card, Guardians:** each guardian with an e-mail or phone has **Invite by e-mail** (or **by SMS** when there is no e-mail). An open
  invitation shows "Invited (r***@gmail.com), open until ...", with **Send again** (a new invitation replaces the open one) and **Cancel invitation**.
- **Invite guardians** (toolbar, selected learners): the same controls for every guardian of up to 25 selected learners, with a line saying families
  cannot read anything on the new system yet.
- **A guardian accepts the code on `/accept-invite`** (the same page as staff links). The page asks the server what the code is for
  (`POST /v1/guardian-invitations/preview`): a live guardian code opens "Join <school>" (the relationship, the e-mail address or phone number the
  school has for them typed back, a tick confirming the relationship, and, for a new account, a name and a password), then
  `POST /v1/guardian-invitations/accept`; anything else opens the staff form as before. An e-mail that already has an account, and every phone
  invitation, is accepted by someone already signed in: the page says so and links to the sign-in, and the person comes back and enters the code
  again (the sign-in's return path only allows console pages).
- **Staff card, Sign-in:** a staff record with no sign-in is invited by e-mail (a teacher, other staff or a driver; an administrator's sign-in is made
  by the platform). A record that has a sign-in can have a one-time **reset link** made (needs the password confirmed again).
- **A driver can be invited by text message** (apps/api migration 204, `apps/api/docs/ACCOUNT-LIFECYCLE.md` "Drivers invited by text"): a
  driver's card offers **By text message** / **By e-mail** (it opens on text unless the record has an e-mail and no phone). **Text the
  invitation** sends the link to the phone number shown (the record's, editable); the card then says "Invitation texted to ***678. It ends
  on ...", with **Send again** (replaces it) and **Cancel invitation**. No code is ever shown. When the text cannot go the server cancels the
  invitation and the card shows why (not a Kenyan mobile, the school's texts for the month are used up, texts not set up, Celcom refused).
  The driver opens the link, sets a password on `/accept-invite` (the staff form), and the page then shows their driver login ID (`DR-...`) and
  the school code once (also texted); they sign in with those and the password. Their sign-in is joined to the staff record by itself.
- Every invitation or reset answers `delivery`. When the message was not sent (no e-mail provider, or it failed; a local API never sends) the
  single-use code or link comes back once and is shown for the school to hand over, with a Copy button. Staff links are the web's own
  `/accept-invite?token=` and `/reset-password?token=` addresses.
- **"Forgot your password?" (`/forgot-password`) cannot say whether the e-mail went.** `POST /v1/auth/password-reset/request` answers the same 202
  for every address (so it cannot be used to find out who has an account) and for every outcome of the send: a school whose e-mail is off, and
  a send that failed, look the same as one that went. So the page says a link is "on its way", never "we have sent it", and tells the person
  to ask the school office when nothing arrives. The office can issue a **staff** member a new reset link (Staff card, Sign-in); that
  page has no such control for a parent (and an existing account cannot accept a new guardian invitation without signing in first), so a
  parent who forgot their password and gets no e-mail has no way back through the web yet. The reset page (`/reset-password`) checks the server's password rule (10 characters, letters and numbers) before it sends.

| Hidden or missing on the API build | Why |
|---|---|
| A list of open staff invitations (the staff card shows only the one sent in this visit, which can be cancelled) | no endpoint lists them (finding 35) |
| Joining the new sign-in to the staff record by itself (e-mail invitations; a driver invited by text IS joined, migration 204) | nothing tells the web which sign-in accepted: the record's `userId` can only be set with a user id the web cannot find (finding 36) |
| Signing in from the accept page for an existing account | the page links to `/signin` and the person returns to enter the code again; an inline sign-in would need the sign-in's return path to allow `/accept-invite` |
| Guardian invitations by e-mail text | the server sends no e-mail for guardian invitations (they are "handed over as a code or QR by the school"), so a guardian invitation always shows the code |
| Making a reset link for yourself or for an administrator | the server refuses both |

## API findings (continued)

35. **No list of open staff invitations.** `POST /v1/tenants/{id}/invitations` and its `revoke` exist; nothing lists them, so a page cannot show who
    was invited and is still waiting. Guardian invitations have a list.
36. **Accepting a staff invitation does not link the staff record.** The invitation takes an e-mail, a role and a name, and accepting makes a user and a
    membership; the staff record keeps `userId: null`. `PATCH .../staff/{id}` can set `userId`, but nothing returns a user's id (no members list, no
    lookup by e-mail). Linking by e-mail inside `account_accept_invitation` (a staff record of the school with the same e-mail and no `userId`), or a
    `staff_id` on the invitation, would fix it. Until then an invited teacher has a sign-in but is not "their" staff record (their classes, leave).
37. **Guardian invitations carry no e-mail.** `guardian_invitation` messages are never sent (the e-mail notifier returns
    `not_configured` for them), so the school hands over the code. The web page that takes it is `/accept-invite` (above). A phone (SMS)
    invitation can only be accepted by someone already signed in (`guardian_accept_invitation` takes `p_session_user` and answers
    `login_required` without it), and nothing makes an account for a guardian who has only a phone number, so a phone-only guardian has no way in
    unless the school also records an e-mail address for them. **The web now lets the school record it** (FIG-2374, option 2): on a learner's
    guardian row a guardian with only a phone, or with neither, shows **Add e-mail**; it saves with `PATCH /guardians/{id}` (`resource.guardian.write`,
    body `{ email }`), the row reloads and the invite button then offers e-mail. It helps only when the school can get an e-mail address from the
    parent. **Phone-only parents can now get in by text (owner decision 23 Dec 2026, migration 202, `apps/api/docs/SMS.md`).** A guardian invitation
    with `method: "sms"` (single, or `bulk-invitations/guardians-phone`) TEXTS the link `${ACCOUNT_LINK_BASE_URL}/accept-invite?token=...` to the guardian's
    phone when SMS is on and the school has texts left. The answer then says `delivery: "sms_sent"` with a masked `phone_hint` and carries **no token**
    (the texted link is the proof that the phone is theirs). The parent opens the link, types the phone number back, confirms their name, sets a password,
    and sees (and is texted) their parent **login ID** (`PT-xxxx`) and the **school code** (the school's address); they then sign in on the "School login ID"
    tab with the school code, the login ID and the password. Such an account has **no e-mail address**. When the text cannot go (SMS off, no web address, the
    school over its monthly limit, a number that is not a Kenyan mobile, Celcom refused) the one-time code is returned to the issuer exactly as before, with
    `sms_reason`; a code handed over by hand still needs the person to be signed in (`login_required`). A phone-only parent who forgets the password has no
    e-mail to reset it with: the office revokes the link (`account-link/revoke`) and invites again (still open: a reset by text).

## Sign-in invitations page (the cutover) - `admin/sign-in-invitations`

Built for the move from Supabase to the API: Supabase passwords cannot move, so every person is invited again (staff, guardians with an
e-mail, learners with office-made logins). The API half is `apps/api/docs/BULK-INVITATIONS.md` (migration 150). The page is **API build
only** (`PEOPLE_ON_API.signInInvitations`; the Supabase build has no such page, and `App.tsx` hides its menu entry). Menu: School, after
"Access & roles". It opens for a **full school administrator** only (`ADMIN_PAGE_AREA` = `full`), and the page itself shows nothing without
`identity.accounts.manage` (read from `GET /v1/rbac/permissions`; an unreadable list counts as no). Each tab needs its own rights: staff
`resource.staff.read`, guardians `resource.guardian.read`, learners `resource.learner.write` + `resource.learner.read`
(`signInAccess`). A teacher (even one holding admin areas) is sent back to their home, and the API refuses the read as well (403).

- **Three tabs** (Staff, Guardians, Learners), each with the counts for the whole school (not invited, invited, ran out, signed up), the list
  of people who **have not signed in yet** (`GET .../sign-in-status/<kind>?state=not_signed_in`, every page) with a name filter, and a note
  saying what each person is waiting on. Names come with the status read (`full_name`), not from the people lists.
- **Invite everyone not invited** (staff, guardians) / **Make logins for everyone without one** (learners): the people who were never invited,
  with an e-mail, and not a school administrator. A guardian with no e-mail is counted in a note ("add an address on the People page first").
  Staff records that are school administrators are counted in a note (the platform invites them).
- **Send again** (staff, guardians): an invitation that ran out, plus one still open for a day or more. It makes a new link and the old one
  stops working (`mode: resend`). Learners have no Send again: a lost slip is a password reset, one learner at a time, from their card.
- **One batch at a time** (25 staff, 25 guardians, 50 logins; `runChunks`, never a parallel pool: the API's limits count people). The progress
  bar says "Batch 3 of 10". A 429 is waited out with the server's `Retry-After` (1 to 120 s, 10 s when none) and the SAME batch is sent
  again, up to 6 times, then the run stops with a plain message. **Stop after this batch** works at any time. Nobody is sent twice: people
  already done answer `already_invited` / `already_has_account`.
- **Learner slip.** Each `created` result's `login_id` and one-time password go to a printable table (name, login ID, password). A batch that
  made logins **pauses the run** until the administrator presses Continue (or Stop here), so the slip is on screen before the next batch is
  sent. "Print this slip" prints the table alone (`body.printing-slip`, set for the print and removed after; the class `.bulk-slip` is the
  only thing kept visible, so nothing leaks into another page). The page says the passwords cannot be shown again. Passwords and links live
  in the page's state only: never in storage, the address, a toast, the console or an error report (`splitInvitationAnswer` /
  `splitLoginAnswer` take them out of the results as the answer is read; the results table never holds one); they are dropped when the
  page is left, "Clear the slip" drops them on request, and closing the tab with some on screen asks first.
- **E-mail off** (`delivery: not_configured`, local and test systems): the invitation link for each person is shown once, to the
  administrator, with a Copy button, under the same rule. With e-mail on, no token is ever returned.
- **Results table**: by outcome and reason in plain words (made, already invited, already has a sign-in/login, nothing to send again, not
  done: no e-mail / school administrator / not linked / archived / no more logins, not found), with the names, and what an undelivered
  e-mail means ("use Send again").

| Not on the page | Why |
|---|---|
| Choosing some people to invite (it is everyone not yet invited, or everyone to send again) | the brief was "everyone not invited"; a name filter narrows the list that is shown, not who is sent |
| A bulk password reset for learners who lost the slip | the API has none (bulk-2); the single reset needs a recently confirmed password |
| A guardian known only by phone | cannot be invited in bulk (bulk-4, FIG-2374): add an e-mail first |
| Showing a failed staff e-mail after the page is closed | a staff invitation records no delivery status (bulk-1); the run's own result table says it, and "invited, a day or more" is covered by Send again |

### What was verified in a browser (throwaway API, 6 Dec 2026)

Staff, guardians and learners walked on a real local API (e-mail off): the counts, the invitations (one `account_tokens` row per person), a re-run
(nothing offered, and the same list sent straight to the API answers `already_invited` with no new rows), an invitation made to expire and sent
again (one live invitation left), two learner logins on a slip, 115 more in three batches with the run paused after each batch until Continue
(one request was in flight while the slip waited), no password in storage, address, console or the page after leaving it, the print rule
(print media with the print class: only the slip is visible), the page loaded at 390 px (no sideways scroll), and a teacher turned away. Not
verified: real e-mail delivery (`sent` / `failed`), and a real 429 (the wait-and-resend is covered by unit tests with the real client and a
fake server).

