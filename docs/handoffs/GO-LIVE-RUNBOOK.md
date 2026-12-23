# Go-live runbook: the first real school on the API (staff on the web)

Written 2026-12-04, from the go-live gate run (FIG-1902) and what the repository and the AWS account showed. It says what is
already true, what has to happen before a school uses the system, in what order, and what the school will not have on day one.
Nothing here was done to production by writing this page.

## Update, 8 December 2026: decisions and the order from here

PR #563 is merged into `dev-joe` (`cb969a4b`), and the plan changed in three ways. **Where this update and the sections below disagree, this update wins.**

Decisions (the owner, 8 Dec):

1. **The web app is served from AWS, not Vercel**: S3 + CloudFront, stack `SchoolsWeb-prod`, defined in this repository's `infra/` (not in a separate `figbloom-platform` repository, which `AWS-CDK-PLATFORM-SPEC.md` says; its Route 53 line is wrong too: `figbloom.org` is at cloudoon). See `infra/README.md`, "The web app".
2. **`schoolmanagement.figbloom.org` itself switches**: everyone at once, on the cutover day. This replaces section 2's recommendation of a second address.
3. **Clean start**: every school is created fresh on the API and invites its people again; the Supabase project stays as a read-only archive. Opening balances are typed or imported (`scripts/supabase-to-api/`, cutover key data). Section 5 (copy a school's records) is not used.

What is true now (checked 8 Dec): `dev-joe` is `main` plus 583 commits and includes everything on `main`. Production's API still runs the 24 Nov image (migrations to 098; `dev-joe` has 170). `sms-api.figbloom.org/readyz` answers ready.
`schoolmanagement.figbloom.org` is a CNAME to Vercel. `figbloom.org`'s name servers are cloudoon. The web app's default backend is now the API (`apps/web/src/lib/client.ts`).
The production AWS sign-in has expired: `aws login --profile figbloom-prod` (a browser; only the owner can do it).

**A trap to close first.** Vercel builds `main`. The web app now defaults to the API, and production's API cannot yet serve it. Merging `dev-joe` into `main` while Vercel still deploys `main` would put the API build in front of every real school. Either set `VITE_BACKEND=supabase` in the Vercel project's production environment before the merge (reversible, and the Supabase build is still in the code), or merge after the DNS switch.

The order (every step that changes AWS, DNS, `main` or Vercel waits for the owner's go-ahead, one at a time):

| # | Step | Who | Reversible? |
|---|---|---|---|
| 1 | Sign in to AWS (`aws login --profile figbloom-prod`). Pin `VITE_BACKEND=supabase` in Vercel (trap above). | Owner | Yes |
| 2 | Named RDS snapshot of `figbloom-schools-api-prod` (section 3, step 1). Section 1 records the demo school as the only school in production's database (check before relying on it), so the snapshot is insurance, not a rehearsal. | Owner or agent, with go-ahead | n/a |
| 3 | Pull requests `dev-joe` to `dev-staging` to `main` (`CLAUDE.md`: read `CHANGELOG.md`, run `sh scripts/pre-pr-check.sh`, list the objects and endpoints in the description). | Agent opens, owner merges | No |
| 4 | **Release the API image**: `sh infra/scripts/cdk.sh diff`, read it, then `deploy` (section 3). It applies migrations 099 to 170 before a task takes traffic. Expect, in the diff, the files bucket and its permissions if it is not deployed yet: ship it in this same release, because the web now has upload buttons switched on (the old advice to hold it back no longer holds). | Owner, with go-ahead | Tasks roll back; the schema does not (snapshot) |
| 5 | Certificate for `schoolmanagement.figbloom.org` **in us-east-1**, its validation CNAME at cloudoon, then `cdk.sh deploy` (adds `SchoolsWeb-prod`) and `cdk.sh web-release`. | Owner adds the DNS record | Yes: nothing visible changes |
| 6 | **Try the AWS site before anyone is sent to it**, with a hosts-file line pointing the address at CloudFront (`infra/README.md`, step 4): sign in as `sms.admin@figbloom.org`, open the demo school, make a school, invite someone, upload a file. | Owner | Yes |
| 7 | The cutover day (the holidays, so Term 1 2027 starts on it): lower the DNS TTL the day before, then change the `schoolmanagement` record from Vercel's name to the distribution's. Roll back by changing it back. | Owner | Yes (minutes) |
| 8 | After it has run well: retire the Vercel project, delete `apps/web/vercel.json` and its rewrite test (`tests/security/repoConfig.test.ts`; `infra/test/web.test.ts` covers the same ground for AWS). | Owner | No |

Not needed to go live (each can follow): AWS SES in place of Resend (Resend works today; the web address is the same), Figbloom (Cognito) staff sign-in and the Figbloom bar (needs the portal's `BAR_ALLOWED_ORIGINS`
and the Cognito client secret), the platform sync secrets (`PLATFORM_*`), SMS, M-Pesa, LiveKit and Bloom.

The check that the new image starts with production's existing task definition was run on 8 Dec (the API's configuration loads in `APP_ENV=production` with the environment `infra/lib/service-stack.ts` sets), so the new image does not need a new setting to boot.

---

## 1. What is true today

| Thing | State | How it is known |
|---|---|---|
| API in production | Live at `https://sms-api.figbloom.org` (ECS + RDS, `SchoolsApiData-prod`, `SchoolsApi-prod`), running the image built on **24 Nov** | `infra/README.md`; stacks last updated 24 Nov |
| E-mail (Resend) | On since 24 Nov (key stored, tasks restarted, log `account_email` outcome `resend`) | CloudWatch log, read on 3 Dec |
| First platform admin, demo school | `sms.admin@figbloom.org`, "FigBloom Demo Secondary School" (`figbloom-demo`) | `infra/README.md`, handover |
| What `dev-joe` has that production does not | 43 migrations (`099` to `142`), the family reads, student accounts, grades, the teacher reads and writes, guardian e-mail, payment details, and the rest of the web-on-API work | `apps/api/migrations`; the 24 Nov release applied up to `098` |
| The web build production serves | The **Supabase** build (`VITE_BACKEND` unset) at `schoolmanagement.figbloom.org` | `docs/WEB_ON_THE_NEW_API.md` ("What a build is") |
| A run of a school's first term on `dev-joe` | Done by hand on a throwaway local stack (not staging, not production): create the school, set it up, import learners, register, fees, marks, parent, student login, timetable | FIG-1902 gate run, 2 to 4 Dec |

So the API in production **cannot yet serve what the web needs**: the web's pages call endpoints that exist only in the new
image. Deploying that image is the first real step, and it is a full release (section 3), not a small change.

## 2. The decision that comes first: which web address does the API build get?

A web build talks to **one** backend, chosen when it is built (`VITE_BACKEND`). `schoolmanagement.figbloom.org` is the Supabase
build, and real schools use it. If that address is switched to the API build, **every school on it moves to the API at once**, and
only schools whose data was copied (`scripts/supabase-to-api/`) would have anything to see.

Recommendation for the first school: **give the API build its own address** (a second Vercel project or domain, for example
`schools.figbloom.org`), start the school fresh on it (the gate's rule: "created through the API, not copied from the demo"),
and leave `schoolmanagement.figbloom.org` as it is. Move the old address later, school by school, with the data tool.

What the choice changes (all in code that is already there):

- `infra/lib/settings.ts` `webOrigins`: the browser origins the API allows. **The first one is also where e-mail links go**
  (`/accept-invite`, `/reset-password`). It is `https://schoolmanagement.figbloom.org` today, so an invitation e-mailed now
  links to the Supabase site, where it does not work. A new address must be added, and made the first, before the first invitation.
- `apps/web/vercel.json` `connect-src` already allows `https://sms-api.figbloom.org`.
- Vercel for the API build: `VITE_BACKEND=api`, `VITE_API_URL=https://sms-api.figbloom.org`.

If instead the existing address is switched, the data move for every real school has to be done first (section 5).

## 3. Releasing the new API image to production

This is the step that needs the owner. `sh infra/scripts/cdk.sh deploy` rebuilds the image from the current checkout, starts new
tasks, and runs the `release` container, which applies every migration added since 24 Nov (`099` to `142`) before a task takes
traffic.

1. **Take a manual RDS snapshot** of `figbloom-schools-api-prod` and write down its name. Migrations are forward-only: a failed
   deploy rolls the tasks back but **not the schema**. Automated backups (14 days, point in time) exist; a named snapshot is the
   quick way back.
2. **Test the restore once**, which the gate also asks for: restore that snapshot into a temporary instance, connect, check
   the row counts of `tenants` and `learners` against production, delete it. Not done yet.
3. Merge the open pull requests into `dev-joe`, then `dev-joe` through `dev-staging` into `main` (the flow in `CLAUDE.md`). Run
   `sh scripts/pre-pr-check.sh` for those PRs and read `CHANGELOG.md` first.
4. `aws login --profile figbloom-prod`, then `sh infra/scripts/cdk.sh diff` and read it. (`diff` publishes the two templates and
   makes a temporary change set; it does not change a stack.) Expect a new image for the API, worker and ops task definitions,
   and, if the files-bucket branch is merged, a new S3 bucket and IAM policies.
5. `sh infra/scripts/cdk.sh deploy`. Watch `/figbloom/schools-api/ops` (the release output) and `/figbloom/schools-api/api`. ECS
   moves traffic only after `/readyz` answers 200 and rolls the tasks back if a task never becomes healthy.
6. Afterwards: `curl https://sms-api.figbloom.org/readyz`, sign in as the platform admin, open the demo school.

Do not serve the API build to users **before** this release with the teacher-writes web change in it: its buttons call routes
only the new image allows.

## 4. What the school's office does on day one, in this order

> **Printable one-page version (updated for current `dev-joe` capabilities, including file uploads and phone-only guardian links):** see [`docs/SCHOOL-DAY-ONE-GUIDE.md`](../SCHOOL-DAY-ONE-GUIDE.md).

The gate run did exactly this. Each step is a page on the web; nothing needs a developer.

1. **Create the school** in the platform console (the default "Single-school organization"); the school admin is invited by e-mail.
2. The school admin signs in, (optionally turns on two-step from My account), and sets up: school details, the term, classes (bulk add), subjects, class
   teachers and **teaching assignments** (who teaches which subject in which class: a teacher can only write homework, materials
   and papers for the class and subject they are assigned).
3. **Import learners** (CSV), then **their guardians** (`Import guardians from CSV`, `apps/api/docs/GUARDIAN-CSV-IMPORT.md`). A guardian needs an **e-mail address** to be invited: for a guardian known only by phone, the
   office adds one on the learner's guardian row ("Add e-mail"). Bus lists, classes, activities and houses the school already holds in spreadsheets go in with `Update learners from CSV` (People) or `Import bus riders` (Fleet), after the routes, stops, classes, activities and houses exist (`apps/api/docs/LEARNER-UPDATES-CSV-IMPORT.md`; at most 1,000 rows and 500 changes per file). Then invite staff and guardians.
4. **Timetable: add the periods, then press Publish** (class Timetable window). Until it is published, learners see no timetable.
5. Fees: fee items, invoices, and the school's **payment details** (paybill, till or bank) so parents see how to pay.
6. Exams and marks, and the publishing of results (the office publishes; a teacher cannot).

## 5. Data of schools that already exist (Supabase)

`scripts/supabase-to-api/` copies a school's records over the API's own endpoints (read-only against Supabase; `--apply` needs a
platform super admin and TOTP). It was proved on the demo school only. A real school needs: read access to its Supabase
database, a plan run (`load.mjs` without `--apply`) read by a person, and the school's agreement. Gender is never invented;
logins and finance history are **not** copied (fees start from the invoices the school makes again).

## 6. What day one will not have

Say these to the school before it starts.

- **No file uploads** (documents, photos, attachments): storage is off until the files bucket is deployed (FIG-1873).
- **No online M-Pesa**: parents see "How to pay" with the school's own paybill, till or bank details and send a proof; the office
  confirms it (FIG-1874 needs Daraja or PayHero credentials).
- **No SMS or WhatsApp**: parents of absent learners are not texted, by design. A parent with an account gets an in-app notice (and a push, by their own settings) about 10 minutes after the morning register marks their child absent; the register says so.
- **No phone app on the new system**: the phone apps still use Supabase. A school on the API build uses the web on a phone.
- **A guardian with no e-mail** cannot get an account until the office adds one (phone sign-in is planned after the pilot, FIG-2374).
- **A parent has no timetable page** (the web has none on either build); a learner does.
- **A teacher with no admin area** cannot read the school's attendance settings (the afternoon register is not offered), and
  Sports & activities and Buses are the office's.

- **Sign-in is limited per address**: production uses the API's defaults (`AUTH_RATE_CAPACITY` 5, refilling 2 every 5 seconds;
  `infra/lib/service-stack.ts` sets neither). Checked on a throwaway API with those defaults: from one address, 5 sign-in attempts
  pass and the 6th is refused with 429 and `Retry-After: 5`; the page says "Too many attempts. Try again in 5 seconds." A staffroom
  on one Wi-Fi (or families behind one mobile-network address) who all sign in within a minute will meet it; trying again works.
  A session lasts at most 8 hours (`SESSION_TTL_SECONDS`, its maximum), so each person signs in about once a day: a morning-burst
  effect, not an all-day one. Raising it is a security decision (`RATE-LIMIT-POLICY.md`,
  approved defaults): the two settings go in the task definition if the owner wants it.

## 7. What is still not proved

Staging (the staging account has no new API stack yet, `infra/` is prod-only), the restore test, production secrets and CORS beyond
`/readyz`, real e-mail from the new image, real SMS, load (no test with a school's worth of concurrent users), a second teacher
and parent in the role checks, and the phone apps.

## 8. Decisions for the owner, with a recommendation

| Decision | Recommendation |
|---|---|
| Address of the API build (section 2) | A new address for the API build; do not switch `schoolmanagement.figbloom.org` yet |
| Rehearse on staging first, or release to production now | Production now is workable **only** with the snapshot and the restore test (section 3, steps 1 and 2). Staging needs `infra/` made stage-aware, a certificate and DNS at the DNS provider, and a Vercel project: about two days, and it is the only place a release can be rehearsed without a snapshot |
| Deploy the files bucket in the same release | No: it adds an IAM and storage surface to an already large release. Release first, then the bucket, then the upload screens |
| Online M-Pesa | After the pilot, once credentials exist |
