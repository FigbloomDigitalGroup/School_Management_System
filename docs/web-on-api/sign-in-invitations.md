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
| Joining the new sign-in to the staff record by itself | nothing tells the web which sign-in accepted: the record's `userId` can only be set with a user id the web cannot find (finding 36) |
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
    parent. Still open, to plan after the pilot: letting a phone invitation create an account (a phone number as the sign-in, with an SMS code or
    a password on accept), which is a product decision and API work.
