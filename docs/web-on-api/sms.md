# Text messages (SMS) on the web

The web half of texts to parents through Figbloom's one Celcom Africa account. The API half is `apps/api/docs/SMS.md` (migration 199,
`GET /v1/tenants/{tenantId}/sms`, `GET /v1/tenants/{tenantId}/sms/messages`, `GET /v1/platform/sms`,
`PUT /v1/platform/schools/{schoolId}/sms-limit`); the shared client is `packages/shared/src/api/smsApi.ts`, the words and rules are
`packages/shared/src/smsPages.ts`. The app shows **counts, never prices**: Figbloom bills the schools.

## What is on the web

- **School page "Text messages" (`admin/sms`, `SmsMessages.tsx` + pure `SmsMessagesView.tsx`)**, under Communication, **full school
  administrators only** (`ADMIN_PAGE_AREA["admin/sms"] = "full"`; the log read also needs `identity.accounts.manage`). A status card
  ("412 of 1,000 texts used this month", texts left, on / not set up / limit reached), a plain note that a long message counts as 2 or 3
  texts and that Figbloom sets the limit, and the log newest first (when in Nairobi time, what it was for, the phone number masked as the
  API gives it, how many texts it counted as, its status in plain words and the reason when it did not go), a filter by what it was for and
  "Load more". An empty log, a failed read (with Try again) and a failed later page (the rows already read stay) each say so.
  **Payment receipts switch** (migration 207): a "Payment receipts" card under the status card with one checkbox, "Text parents a receipt
  for each payment" (`GET`/`PUT /sms/preferences`, on unless the school turned it off), what a receipt holds, that each uses one of the
  school's texts and that app parents get it in the app either way. Disabled while a change is saved; a failed change says why. Not shown
  while the choice is read or if it cannot be. The log's filter has "Payment receipts".
- **After a payment is recorded** (Fees "Record a payment" / "Confirm payment proof", `FeeCollection.tsx`; the phone's Record payment
  screen) and **after a bank line is matched to an invoice** (`BankReconciliation.tsx`), the toast adds what the parents were told
  (`paymentReceiptSummary` in `packages/shared/src/smsPages.ts`): "Receipt texted to 2 phones and sent in the app to 1 parent.", or why a
  text did not go (limit, not set up, wrong number, the service refused it, texts turned off, no phone on file).
- **Fee invoice window (`SendInvoicesModal.tsx`)**, opened from two places, both only for a person who holds `resource.finance.write` (the
  permission both send endpoints need; `apiMaySendInvoices`): the **"Send to parents"** button in a learner's invoice window
  (`InvoiceActions.tsx`, not shown on a voided invoice) and the **"Send invoices to parents"** button in the Fees page's actions (off while the
  term has no unpaid invoice). One invoice is sent at once. **A whole term has a confirmation step** (`SendInvoicesView.tsx`, `termSendPlan`): how
  many unpaid invoices go out, by which ways, and, with texts ticked, "about N" texts (one to each parent phone number on file) against the
  texts left this month, with a warning when N is more than is left. The API sends at most 500 invoices per term send (the confirmation says how
  many will not go). A send that gets no clear answer says it cannot tell what was sent and not to send again yet. The text box reads `GET /sms`: it is **never ticked for the person** and is
  disabled with a reason when texts are not set up ("Text messages are not set up yet") or none are left ("No texts left this month"),
  and while the answer is not known or could not be read. When it is offered it says "N texts left this month". After sending, the window says
  what the API says happened (`external_outcomes` for one invoice, the totals for a term): "Sent: e-mail 3, text 2. Not sent: text 1
  (over this month's limit)." Only what was sent is called sent. When everything went, a toast says so and the window closes; when
  anything did not, the window stays open with the sentence, so it is read.
- **Platform console page "SMS" (`platform/sms`, `ApiPlatformSms.tsx` + pure `PlatformSmsView.tsx`)**, under Billing next to Invoices:
  whether Celcom is on, the Celcom balance ("Not available" when the API cannot read it), and a table of every school with its use this
  month and its monthly limit, changed in place (a whole number, 0 or more; 0 means the school cannot send). A name filter. The shared client
  asks for the password again when the API wants a recent sign-in.

## Capability flags (`packages/shared/src/capabilities.ts`)

| Flag | On the API build | Why |
|---|---|---|
| `smsCapabilities().textMessagesPage` | true | `admin/sms` is backed by `GET /sms` and `GET /sms/messages`. Off hides the menu entry (the page is registered from the flag in `api/pages/sms.pages.tsx`). |
| `smsCapabilities().invoiceTextOption` | true | The fee invoice window may offer the text box. Off removes the box and no status read is made. |
| `platformCapabilities().smsPage` | true | `platform/sms` is backed by `GET /v1/platform/sms` and `PUT .../sms-limit`. Off hides the entry and sends `/platform/sms` back to Tenants. |

Pinned in `packages/shared/src/smsPages.test.ts`.

## Things to know

- **`SendInvoicesModal` is opened from the invoice window and the Fees page** (above). The text count in a term's confirmation is an
  estimate: the API cannot say how many parents have a phone number before sending, so it counts one text per invoice. Reported API gaps, not
  changed here: the in-app and phone notification channels never queue anything (`prepareInvoiceDelivery` sets every guardian's `userId` to
  null), a term's send is one synchronous request (a large term can pass the load balancer's 120 s), the term send cannot go past the first
  500 unpaid invoices, and the invoice text has no dedupe key (sending twice texts twice).
- **A whole term's send cannot be split by channel.** The API returns one set of totals for e-mail, text and WhatsApp together, so the
  window names a channel only when it is the only one asked for ("Sent: text 70") and otherwise says "Sent: 70 messages". Over the limit and
  wrong number only happen to texts, so those always say "text". (Ask for the API to return the split if schools want it.)
- **The phone apps have no SMS screens** (the API doc lists them as not in the first version). The platform menu on the phone lists SMS as a
  card that opens the web page.
- The status read for the invoice window and the school page share one cache key, so sending an invoice refreshes "texts left".

## Verified, and not

- Unit tests: the client calls (paths, headers, query, paging, the body of a limit change), the outcome counts of a send, every sentence a
  send can say, the offer rules, the limit parser, the status card and log words, both views as markup, every sentence of a term send's
  confirmation (`SendInvoicesView.test.ts`) and checks that the two buttons are gated on the right and a term goes through its confirmation.
- **Not run: a browser pass** against a real API (no school page, platform page or invoice window was opened in a browser, and no real text
  was sent).
