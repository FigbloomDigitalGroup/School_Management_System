# Schools API on AWS (production)

The new API (`apps/api`) runs in AWS account profile `figbloom-prod`, region `eu-west-1` (Ireland), at
**https://sms-api.figbloom.org**. Everything is defined in this folder with the AWS CDK. Every setting is in
[`lib/settings.ts`](lib/settings.ts). A rehearsal copy of it runs in the staging account: see [Staging](#staging).

It plugs into the account's **shared platform**, as the HR, CRM, Fleet and Platform apps do. It only reads the
platform's exports ([`lib/platform.ts`](lib/platform.ts)):

- `Network-prod`: one VPC. The tasks and the database sit in its private subnets and reach the internet (M-Pesa, push, ...) through its NAT gateway.
- `Edge-prod`: one internet-facing load balancer. This app adds its certificate to the HTTPS listener plus one rule: host `sms-api.figbloom.org` goes to the API. Port 80 already redirects to HTTPS for every host.

| Stack | What it is |
|---|---|
| `SchoolsApiData-prod` | PostgreSQL 16 on RDS, the generated secrets, the private files bucket ([File storage](#file-storage-s3)), and the security groups that decide who may reach the database. Termination protected. The database has deletion protection and takes a snapshot on removal. Secrets and the bucket are kept even if the stack goes. |
| `SchoolsApi-prod` | The image (built from `infra/api/Dockerfile`), the ECS cluster, the **api** service (2 tasks), the **worker** service (1 task), the **ops** task definition for one-off commands (plus, only in a deploy given `-c opsRun`, the custom resource that starts it), and the host rule on the shared load balancer. |
| `SchoolsWeb-prod` | The web app on AWS: a private S3 bucket behind CloudFront at `schoolmanagement.figbloom.org` ([The web app](#the-web-app-s3--cloudfront)). Termination protected. Added only when its certificate exists (`infra/scripts/cdk.sh` looks for it). |

`api/entrypoint.mjs` is the container's entrypoint. It builds each process's database URL from what ECS
injects, so a process gets only its own credential. Modes: `api`, `worker`, `release`, `bootstrap-admin`, `mfa-reset`,
`session-hmac`.

Every API and worker task first runs `release` as an init container:

1. Migrate, then verify.
2. Give `figbloom_app` and `figbloom_worker` their login password.
3. Install the session-mint key if the database has none, then verify it.

The serving container starts only if that succeeded, and it never receives the database owner's credentials.

Rough cost: about **$80 a month**. That covers the database (t4g.small, ~$29), 3 Fargate tasks (~$45), and
secrets and logs (~$5). The load balancer and NAT are shared. `multiAz: true` adds ~$29.

## First deployment

Needs:

- The AWS CLI, Docker running and Node 24.
- Someone who can add DNS records for `figbloom.org`. Its nameservers are `ns1.cloudoon.com` etc., not Route 53.

1. **Sign in** (interactive, opens a browser): `aws login --profile figbloom-prod`
2. **Certificate** (already requested on 2026-11-24). Add its validation CNAME at the figbloom.org DNS host:
   ```sh
   aws acm list-certificates --profile figbloom-prod --region eu-west-1 --query "CertificateSummaryList[?DomainName=='sms-api.figbloom.org']"
   aws acm describe-certificate --certificate-arn <arn> --profile figbloom-prod --region eu-west-1 \
     --query 'Certificate.[Status, DomainValidationOptions[0].ResourceRecord]'
   ```
   Wait for `ISSUED`, usually minutes after the record appears. Keep that CNAME forever: ACM uses it to renew.
3. **Install.** The account is already CDK-bootstrapped (`cdk bootstrap` is not needed again):
   ```sh
   cd infra && npm ci
   ```
4. **Deploy.** Always diff first. The first deploy takes 20-30 minutes, most of it creating the database.
   ```sh
   sh infra/scripts/cdk.sh diff
   sh infra/scripts/cdk.sh deploy
   ```
5. **DNS for the API.** Make `sms-api.figbloom.org` a CNAME to the shared load balancer, which is the `LoadBalancerDns` output of `Edge-prod`.
6. **Check:** `curl https://sms-api.figbloom.org/readyz` should say `{"status":"ready"}`.
7. **First platform administrator** (once; it refuses if one exists). With the Deployer role, run it through a deploy
   (see [Operator commands](#operator-commands)):
   ```sh
   BOOTSTRAP_ADMIN_EMAIL=you@figbloom.org BOOTSTRAP_ADMIN_NAME="Your Name" FIGBLOOM_BOOTSTRAP_CONFIRM=yes \
     CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=bootstrap-admin
   ```
   It writes a **single-use setup token valid for 30 minutes** to the newest `ops/ops/...` stream of the
   `/figbloom/schools-api/ops` log group. Use it straight away to choose a password:
   ```sh
   curl -X POST https://sms-api.figbloom.org/v1/auth/password-reset/complete \
     -H 'content-type: application/json' -d '{"token":"<token>","password":"<a long password>"}'
   ```
   Then sign in and, if you want it, turn on two-step from the avatar menu (optional since 2026-12-21; `MFA_ENFORCEMENT=optional`). The token is also in the
   `/figbloom/schools-api/ops` log group for 7 days; once used it is worthless.

## The web app (S3 + CloudFront)

The web app (`apps/web`, built for the API: `VITE_BACKEND=api`) is served from AWS. `SchoolsWeb-prod` is a **private S3 bucket
behind CloudFront** at **https://schoolmanagement.figbloom.org** (`settings.webOrigins[0]`, the address the API already allows and e-mails
link to). The code is `lib/web-stack.ts` (the resources) and `lib/web-headers.ts` (headers and path rules); `test/web.test.ts` pins both.

- Only the distribution can read the bucket (origin access control). No website endpoint, no public access, plain HTTP refused.
- A path with no file extension is a page of the app and loads `index.html` (the app routes on the client); a path with an extension is
  a file, and a missing one is a 404 that shows `404.html`. `/privacy` and `/delete-account` keep their short addresses (the policy's
  own canonical link, the store listings). So a **new app route needs no rewrite**.
- The security headers are on every response (HSTS, frame, nosniff, referrer policy, Content-Security-Policy), and
  `X-Robots-Tag: noindex` on the sign-in, invitation, Figbloom return and signed-in pages. The policy allows this stage's API and
  files bucket only, Google Maps, and `https://erp.figbloom.org` for the Figbloom bar's script (no Supabase or LiveKit hosts: calls
  and live classes are off at launch). CloudFront refuses a header value over 1,783 characters; the test keeps it under.
- Hashed files (`assets/`) are cached for a year, pictures for a day, pages not at all. A release uploads the files first and the pages
  last, then clears CloudFront's copies. Nothing is deleted, so a tab left open on last release still finds its files.
- DNS for `figbloom.org` is at **cloudoon, not Route 53**: the stack makes no DNS record. It prints the name to point the address at.

Rough cost: a few dollars a month at a school's traffic (CloudFront price class 200, which includes Africa; S3 and the function are cents). An estimate, not a quote.

### First deployment

Production has been through these steps; a new stage follows them again. Visitors keep reaching whatever the address pointed at before until the DNS record in step 5 is changed.

1. **Certificate, in us-east-1** (CloudFront reads certificates only from there). Add its validation CNAME at the figbloom.org DNS host and keep it forever:
   ```sh
   aws acm request-certificate --profile figbloom-prod --region us-east-1 --domain-name schoolmanagement.figbloom.org --validation-method DNS
   aws acm describe-certificate --profile figbloom-prod --region us-east-1 --certificate-arn <arn>      --query 'Certificate.[Status, DomainValidationOptions[0].ResourceRecord]'
   ```
2. **Deploy the stack.** `sh infra/scripts/cdk.sh web-diff`, read it, then `sh infra/scripts/cdk.sh web-deploy`. `cdk.sh` finds the ISSUED certificate and targets `SchoolsWeb-prod`
   (plain `cdk.sh diff` and `cdk.sh deploy` target only `SchoolsApiData-*` and `SchoolsApi-*` so API deploys or `-c opsRun=...` runs never remove the web upload helpers created by `web-release`). This makes the bucket and the distribution, with no site in it yet. The output `DistributionDomainName`
   (`dxxxx.cloudfront.net`) is the name to point DNS at. CloudFront takes several minutes to create a distribution.
3. **Release the site.** `sh infra/scripts/cdk.sh web-release` builds `apps/web` with `VITE_BACKEND=api VITE_API_URL=https://sms-api.figbloom.org` and uploads it.
   The Google keys the build reads (`VITE_GOOGLE_MAPS_API_KEY`, `VITE_GOOGLE_OAUTH_CLIENT_ID`, `VITE_GOOGLE_PICKER_API_KEY`, `VITE_GOOGLE_CLOUD_PROJECT_NUMBER`,
   `VITE_MAX_UPLOAD_MB`) come from the environment or `apps/web/.env.production.local`. Needs Node and `npm ci` at the repository root.
4. **Try it before anyone is sent to it.** Look up a CloudFront address (`nslookup <DistributionDomainName>`), put `<that IP> schoolmanagement.figbloom.org` in your own hosts file,
   and use the site in a browser: the certificate, the API calls, the file uploads and sign-in then behave exactly as they will after the switch. Remove the line afterwards.
5. **The switch.** A day before, lower the TTL of the `schoolmanagement` record at cloudoon to 60 seconds. Then change that record from its old target to `DistributionDomainName`.
   **Rolling back** is changing it back to the old target.

Releasing a new version of the site later is `sh infra/scripts/cdk.sh web-release` again.

Staging works the same way: `STAGE=staging WEB_ORIGIN=https://<staging web address> sh infra/scripts/cdk.sh ...`, with the certificate for that address requested in
**us-east-1 of the staging account**. Its address must also be in the API's `webOrigins` (it is: `WEB_ORIGIN` is the same value).

Not done here: CloudFront access logs, a web application firewall, and a deploy pipeline from GitHub (deploys run from a signed-in machine, like the API's).

## Releasing a new version

```sh
aws login --profile figbloom-prod
sh infra/scripts/cdk.sh diff
sh infra/scripts/cdk.sh deploy
```

The image is rebuilt from the current checkout. Then:

- ECS starts new tasks next to the old ones and runs `release` (migrations) in each.
- Traffic moves to a new task only after its `/readyz` returns 200.
- A deployment that cannot become healthy is rolled back automatically.

Migrations are forward-only, so old tasks briefly run against the new schema: keep migrations backward compatible.

## Operator commands

An operator command runs once in the **ops task**, as the database owner:

- `restore-check`: **read only.** Compares a database restored from a backup with the live one, table by table (row counts, table names, newest migration,
  size), so a restore test says what it found. It sends the owner's password only to an RDS endpoint in `eu-west-1` that is not the live one, over verified TLS,
  and prints counts and table names, never a row. Exit 3 (and `FAIL`) when the copy has other tables, another newest migration, or a table that is empty in the
  copy but not live; row counts that differ by a few rows are listed and still pass (the copy is a few minutes old). See "Restore test" under Recovery:
  ```sh
  RESTORE_CHECK_HOST=<restored instance endpoint> CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=restore-check
  ```

- `bootstrap-admin`: the first platform administrator (above).
- `mfa-reset`: reset ONE person's two-step sign-in, for someone who has lost their authenticator and every recovery code (and, for the only platform
  administrator, there is nobody else who could use the product's own reset). It disables their two-step factor, invalidates their recovery codes, signs
  them out everywhere, clears their two-step throttle and writes an `auth.mfa.operator_reset` audit event carrying your reason. It never changes a
  password and never reads or prints the secret. They then sign in with their password and enrol again. It refuses without all three variables, for an
  address that is not an active user, or for a user with no two-step enrolment:
  ```sh
  MFA_RESET_EMAIL=person@figbloom.org MFA_RESET_REASON="Lost phone and recovery codes; asked and approved by <name> on <date>" FIGBLOOM_MFA_RESET_CONFIRM=yes \
    CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=mfa-reset
  ```
  Read the output in the newest `ops/ops/...` stream of `/figbloom/schools-api/ops`, then run a plain `cdk.sh deploy` to remove the one-off resource.
- `platform-admin`: add or retire an EXTRA platform (super) administrator. `bootstrap-admin` makes only the first one and refuses once one exists, and nothing in
  the product adds another, so a bounded job only a super administrator can do through the API (copying a school from the old system) had no safe way to get an
  account, and nothing could retire it. `add` creates a NEW user (it never promotes an existing one), gives it the super_admin role and prints a single-use 30-minute
  setup token; the person sets a password with `POST /v1/auth/password-reset/complete` and, where two-step is enforced, enrols at the first sign-in. `retire` removes
  the role, disables the account, signs it out everywhere and revokes its unused tokens, and refuses to retire the last active super administrator. Both need
  `FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes` and a reason (who asked, who approved, why), run in one transaction and write a `platform.admin.added` / `platform.admin.retired`
  audit event carrying the reason:
  ```sh
  PLATFORM_ADMIN_ACTION=add PLATFORM_ADMIN_EMAIL=data-load@figbloom.org PLATFORM_ADMIN_REASON="Copy a demo school; asked and approved by <name> on <date>" \
  FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=platform-admin
  ```
  Read the setup token in the ops log stream, finish the job, then run the same command with `PLATFORM_ADMIN_ACTION=retire`; then a plain `cdk.sh deploy` removes the one-off resource.
- `demo-logins`: give named people in ONE **demo** school a sign-in with the login id you choose (`TC-0001`, `SF-0006`, `BD-0001`, ...), for a school whose
  people share a known password. The normal routes do not fit: an invitation is e-mailed (and its token is then not shown), a learner login made by the office
  has a random one-time password, and the invitation flow numbers the logins itself. In one transaction it creates a NEW user and school membership for each
  entry, links it to the record that already exists in the school (found by exact full name: the staff record, the guardian, the learner; a missing staff
  record is created), gives a staff member the admin areas you list, makes a group owner an organization member, and prints a single-use 30-minute
  password-reset token per login. It never chooses a password and sends no e-mail; it only creates new accounts (an id or address that is taken is refused)
  and leaves an already-active account alone. Then set each password through the API, which applies its own rules (at least 10 characters with a letter and a digit):
  ```sh
  DEMO_SCHOOL_SLUG=kijani-ridge FIGBLOOM_DEMO_LOGINS_CONFIRM=yes   DEMO_LOGINS='[{"login_id":"TC-0001","role":"teacher","name":"Exact Name"},{"role":"school_admin","email":"head@example.org","name":"Exact Name"},{"role":"org_admin","email":"owner@example.org","name":"Group Owner"}]'     CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=demo-logins
  ```
  Each entry is `{role, name, login_id?, email?, areas?, title?}`; `role` is `school_admin`, `teacher`, `staff`, `driver`, `parent`, `student` or `org_admin`. A parent's
  guardian must already be linked to a learner. Up to 60 entries (the task override is limited to about 8 KB). Read the `TOKEN` lines in the ops log stream, call
  `POST /v1/auth/password-reset/complete` for each at once, then run a plain `cdk.sh deploy` to remove the one-off resource. Administrators, a group owner and anyone
  holding the Fees area are asked for two-step sign-in (an authenticator app) once they have set it up (it is optional since 2026-12-21, `MFA_ENFORCEMENT=optional`;
  under `enforce` they are always asked). For a demo school that is the wrong ask, so add `DEMO_STEP_CODE=123456` (exactly
  six digits) to the run: each entry the API would ask for a code (it asks the database itself) gets that ONE fixed code instead, the sign-in screens show the code
  prompt, and the same code works every time. It also applies to accounts made by an earlier run, active or not, and never touches a password (so re-run the same
  entries with just this variable to add it to logins that already exist). It refuses an account that reaches anything outside the one demo school (a platform role, a
  membership of another school, an organization that has another school), writes a `demo.step_code.set` audit event per account and never prints the code. The code
  is a hash in the owner-only table `mfa_demo_codes` (migration 171, so the API must be released first), is a shared and known value on purpose, and is passed through
  the deploy like `DEMO_LOGINS`, so use it only for a school with no real people. `DEMO_STEP_CODE=remove` takes it away again (the account then needs a real
  authenticator). Roles the API asks for a code only because `MFA_REQUIRED_ROLES` says so are not covered.
  A school made through the platform starts in `onboarding` (hidden from the sign-in page's school search) and becomes `active` when its first invited administrator
  accepts the invitation. The head teacher made here accepts nothing, so add `DEMO_ACTIVATE_SCHOOL=yes` to the same run: in the same transaction it moves an
  `onboarding` school to `active` and writes a `demo.school.activated` audit event. It refuses when the school has no administrator (an entry of the run counts), takes
  only the exact value `yes`, and leaves a school in any other status (active, trial, overdue, stalled in setup, suspended) exactly as it is. It can be given on its own
  to a school whose logins were made earlier: logins already set up are left alone.
- `legacy-school`: re-create ONE school that was on the old system (the self-hosted Supabase), with its first administrator's **existing password**, and tell
  nobody. `POST /v1/platform/schools` e-mails the administrator an invitation and makes them choose a new password; this does neither. In one transaction it
  creates the organization (a group owner, active), the school (`onboarding`, then `active`, as accepting the first invitation does), the administrator's new
  user (active, the e-mail and the **bcrypt hash** you give, no forced password change), their school membership (`school_admin`, login id `AD-0001`) and
  their organization membership (`org_admin`), and writes a `platform.school.restored` audit event with the reason and the hash format, never the hash. The API
  accepts a bcrypt hash for checking only and replaces it with an Argon2id one at the first successful sign-in (`identity/password.ts`). It only creates:
  a web address, organization address or e-mail that is already in use is refused and nothing changes. The hash must be bcrypt (cost 04-12); a plaintext
  password or any other format is refused, so a password cannot be passed by mistake, and a database error is printed as its code only, never its message.
  ```sh
  LEGACY_SCHOOL_NAME="School Name" LEGACY_SCHOOL_SLUG=school-name LEGACY_ORGANIZATION_NAME="Organization Name" LEGACY_ADMIN_EMAIL=admin@example.org   LEGACY_ADMIN_NAME="Admin Name" LEGACY_ADMIN_PASSWORD_HASH='$2a$10$...' LEGACY_SCHOOL_REASON="Moved from the old system; asked and approved by <name> on <date>"   FIGBLOOM_LEGACY_SCHOOL_CONFIRM=yes CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun=legacy-school
  ```
  Read the ops log stream, then run a plain `cdk.sh deploy` to remove the one-off resource. **The hash passes through the deploy**, the one deliberate
  exception to "never a secret" above: it is salted and is not the password, but it stays in the CDK template copy in the bootstrap bucket and in the
  CloudFormation and ECS records of that run, so use it for one school and one run, and treat those places as you treat the database. The new administrator is
  asked to set up two-step sign-in at the first sign-in only where the API runs with `MFA_ENFORCEMENT=enforce`; under `optional` (production since 2026-12-21) they choose.
- `session-hmac status`: keys and replay nonces.
- `session-hmac verify`: does the secret store's key match the database?
- `release`: run the release step by hand.

There are two ways to start one:

- **Through a deploy** (works with the Deployer role). The deploy adds a custom resource that starts the ops task
  once; the next deploy without `-c opsRun` removes it again, and removing it runs nothing. Read the output in the
  newest `ops/ops/...` stream of `/figbloom/schools-api/ops`.
  ```sh
  CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy -c opsRun="session-hmac status"
  sh infra/scripts/cdk.sh deploy   # afterwards: removes the one-off resource
  ```
- **By hand:** `sh infra/scripts/ops.sh <command> [args]` prints the output itself, but starting a task needs
  `iam:PassRole` on the ops task's two roles. **The account's Deployer role does not have it** (AccessDenied on
  `iam:PassRole`).

Only `BOOTSTRAP_ADMIN_EMAIL`, `BOOTSTRAP_ADMIN_NAME` and `FIGBLOOM_BOOTSTRAP_CONFIRM` are passed through. Never pass
a secret: anyone who can describe the task can read its overrides.

Rotating the session-mint key is a deliberate procedure: `apps/api/docs/SESSION-HMAC-PROVISIONING.md`.
The key in Secrets Manager (`figbloom/schools-api/session-mint-hmac-key`) must end up matching the database's
active key. `release` never changes the database's key: on a mismatch it stops with exit 2.

## Secrets (Secrets Manager, all generated, under `figbloom/schools-api/`)

| Name | Used by | Note |
|---|---|---|
| `db-owner` | `release`, ops task | RDS master user `figbloom_owner`; owns the tables |
| `app-db-password` | API | `figbloom_app` |
| `worker-db-password` | worker | `figbloom_worker` |
| `session-mint-hmac-key` | API, `release` | see rotation above |
| `idempotency-fingerprint-key` | API | |
| `mfa-encryption-key` | API | **Encrypts every user's two-step secret. Never change or delete it.** |
| `mpesa-credentials-key` | API, worker | **Encrypts each school's own Daraja keys. Losing or changing it makes saved connections unreadable.** |
| `mpesa-callback-secret` | API | Authenticates Daraja STK callbacks on `/v1/mpesa/callback` (`MPESA_CALLBACK_URL`). |
| `resend-api-key` | API | Created as a random placeholder (e-mail off). Store the real key as below. |
| `sms-celcom` | API, worker | Celcom Africa SMS account, JSON `{"apiKey","partnerId","senderId"}`. Created with the three fields empty (SMS off). Store the real values as below. |

### Turning on e-mail (Resend)

1. In Resend, verify the domain **figbloom.org**. The senders are `no-reply@figbloom.org` (accounts) and `billing@figbloom.org` (invoices), set in `lib/settings.ts`.
2. Store the key without typing it into the command line. Put it in a file, store it, then delete the file:
   ```sh
   aws secretsmanager put-secret-value --profile figbloom-prod --region eu-west-1 \
     --secret-id figbloom/schools-api/resend-api-key --secret-string file://resend-key.txt
   ```
3. `aws ecs update-service --profile figbloom-prod --region eu-west-1 --cluster figbloom-schools-api-prod --service api --force-new-deployment`.
   The API log then says `"msg":"account_email","outcome":"resend"`.

From then on, the API e-mails invitations and password resets **instead of** handing the one-time code to whoever issued it. The links open `https://schoolmanagement.figbloom.org/accept-invite` and `/reset-password`, so they only work once that site runs the API build. A send that Resend refuses falls back to handing the code to the issuer (log line `account_email_failed`).

### Turning on SMS (Celcom Africa)

Texts to parents (announcements, fee invoices, sign-in invitations) go through Figbloom's one Celcom Africa account, from one shared
sender ID (`apps/api/docs/SMS.md`). Each school can send up to its monthly limit (1,000 unless the platform console sets another).

1. In the Celcom dashboard (https://isms.celcomafrica.com), click **GET API KEY & PARTNER ID**. The sender ID must be approved by
   Celcom first (about 3-5 business days); until then SMS stays off.
2. Put the three values in a file, store it, then delete the file. Never type the key into the command line or paste it in chat:
   ```json
   {"apiKey":"...","partnerId":"...","senderId":"FIGBLOOM"}
   ```
   ```sh
   aws secretsmanager put-secret-value --profile figbloom-prod --region eu-west-1 \
     --secret-id figbloom/schools-api/sms-celcom --secret-string file://celcom.json
   ```
3. Force new tasks for **both** services (the worker sends announcement texts):
   `aws ecs update-service --profile figbloom-prod --region eu-west-1 --cluster figbloom-schools-api-prod --service api --force-new-deployment`
   and the same with `--service worker`.

While any of the three values is empty, nothing is sent and every text is recorded as "not configured". The platform console's SMS
page shows whether SMS is on and the Celcom balance.

After changing a secret's value, force new tasks:
`aws ecs update-service --cluster figbloom-schools-api-prod --service api --force-new-deployment`.

## File storage (S3)

**Prepared in code, not deployed yet.** Until a deploy, the API's file endpoints answer 503 ("not configured") because no
bucket exists. Always `sh infra/scripts/cdk.sh diff` first: it should show a new bucket, its bucket policy, two exports
from `SchoolsApiData-prod`, and changed task definitions and task-role policies in `SchoolsApi-prod` (new tasks start).

What it creates (`lib/data-stack.ts`, names and numbers in `settings.files`):

- One bucket, `figbloom-schools-api-files-<account>-eu-west-1`, in the stateful data stack. All public access blocked, no
  ACLs, encrypted at rest (SSE-S3), `RETAIN` (deleting the stack never deletes the files), no website. The bucket policy
  only denies: plain HTTP and TLS older than 1.2.
- A rule that clears abandoned multipart uploads after 7 days.
- CORS for the web origin(s) in `settings.webOrigins` (`PUT`, `GET`, `HEAD`, any request header, `ETag` exposed). The
  browser uploads straight to the signed link and the API's signature names the exact `Content-Type` and `Content-Length`,
  so the browser must be allowed to send them. A new web origin (a staging site, a custom domain) must be added to
  `webOrigins`, which also changes the API's CORS list.

Who may use it (`lib/service-stack.ts`). There are **no access keys and no IAM user**:

| Task role | Allowed | Why |
|---|---|---|
| API | `s3:GetObject`, `s3:PutObject`, `s3:DeleteObject` on `tenants/*` only; `s3:ListBucket` on the bucket | Signs the upload and download links, checks the size and type of a finished upload, deletes files. The API never lists; `ListBucket` is there because without it S3 answers 403 instead of 404 for a key that does not exist, and "finish upload" before the bytes arrived would say "could not verify" instead of 404. |
| worker | `s3:PutObject` on `tenants/*` only | The `export.generate` job writes the finished export file. It never reads or deletes; the API makes the download link. |
| ops task | nothing | |

The `release` init container runs inside the API and worker tasks, so it shares their role, but it is not given the bucket's
name and its commands never touch S3. Every key the API makes is `tenants/<school id>/<type>/<id>`. The API and worker
containers get `S3_BUCKET` and `S3_REGION`; the API reads them with the task role's temporary credentials (`apps/api`
`storageProvider.ts`: ECS gives the container `AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`, the code fetches and refreshes the
credentials itself, and never signs a link that would outlive them). Do **not** set `S3_ACCESS_KEY_ID` or
`S3_SECRET_ACCESS_KEY` here; static keys take priority over the role if they are ever set.

Still to do before anything is stored:

1. **Deploy and check.** After the deploy, the API log has no `storage_credentials_unavailable` line when a file is requested.
2. **Content-Security-Policy.** `infra/lib/web-headers.ts` must allow the bucket's regional address,
   `https://figbloom-schools-api-files-<account>-eu-west-1.s3.eu-west-1.amazonaws.com`, in `connect-src` (the browser's PUT
   and GET) and in `img-src` (photos and the school crest). Done there for each stage's own bucket (docs/web-on-api/content-security-policy.md).
3. **The web and the records.** Nothing is stored yet, because no record links a file (`homework_items`,
   `learning_materials`, `online_exam_papers`, payment proofs and so on have no `storage_object_id`), and no web screen
   starts an upload. See "Not done here" in `apps/api/docs/STORAGE-OWNER-TYPES.md`.
4. **`POST /documents/{id}/storage-presign`** now prefixes keys under `tenants/<school id>/documents/<document id>`, matching the `tenants/*` S3 task-role policy.

## Not set up yet (the API answers "not configured" for these)

- SMS and WhatsApp. E-mail is Resend, above.
- Per-school M-Pesa Daraja secrets are provisioned in `infra/` (above), pending a deploy and real Safaricom sandbox run (`apps/api/docs/MPESA-SCHOOL-CONNECTION.md`); PayHero stays off unless `PAYMENT_PROVIDER=payhero` is set.
- Push notifications (FCM).
- Bloom AI.

Each needs its provider account first. Then its variables go into Secrets Manager and the task definition in
`lib/service-stack.ts`. The full list is in `apps/api/env.example`.

Also not set up:

- A deploy pipeline from GitHub. Deploys run from a signed-in machine.
- ECS Exec.
- A standby database (`multiAz`).

## Alerts

`lib/monitoring.ts` gives this app what the other FigBloom apps have (a topic and alarms) and adds an outside check. It only watches:
nothing in it can change the system. Thresholds were read from 14 days of production metrics (30 Nov to 13 Dec 2026) and are written, with
that evidence, beside each alarm.

- **Topic** `figbloom-schools-api-prod-alerts`. Every alarm publishes when it fires and again when it recovers.
- **First deploy: subscribe the team's address, once.** Nobody receives anything until you do. The `SubscribeCommand` stack output is the exact
  command (`aws sns subscribe ... --protocol email --notification-endpoint <address>`); then open the confirmation e-mail AWS sends.
  Check with `aws sns list-subscriptions-by-topic --topic-arn <AlertTopicArn>`: the endpoint must say `Confirmed`, not `PendingConfirmation`.
  It is done by hand on purpose: a subscription that CloudFormation owns (`ALERT_EMAILS=a@x.org sh infra/scripts/cdk.sh deploy`, for staging)
  is deleted by the next deploy that does not pass the variable.
- **The probe** (`figbloom-schools-api-prod-uptime-probe`, a Lambda outside the VPC, every minute) asks for `https://sms-api.figbloom.org/readyz`
  and the web front page the way a browser would, reads each certificate's days left, and reads the database's newest restorable time and
  newest automated snapshot. It writes CloudWatch metrics (`Figbloom/Uptime`) as log lines; its log group is `/figbloom/schools-api/uptime-probe`
  (7 days). It holds no secret; its only permissions are `rds:DescribeDBInstances` and `rds:DescribeDBSnapshots`.
- **Alarms** (names `figbloom-schools-api-prod-...`): `api-down` and `web-down` (3 failed minutes of 5, or the probe stopped), `*-certificate-expiring`
  (under 14 days), `database-restorable-time-stale` and `database-snapshot-stale` (backups not happening), `api-no-healthy-target`, `api-task-unhealthy`,
  `api-server-errors` (10 5xx in 5 minutes, the other apps' number), `api-connect-errors`, `api-slow` (p95 over 2 s for 15 minutes),
  `api-cpu-high`, `api-memory-high`, `worker-memory-high`, and the database's `cpu-high`, `cpu-credits-low`, `connections-high`, `storage-low`,
  `memory-low`. An alarm for something that is quiet when nobody uses it (errors, latency) ignores silence; an alarm for something that must always
  report (the probe, healthy targets, backups) treats silence as a failure.
- **Events**: a task that stopped because its container exited or never started, a deployment that failed or rolled back, and the database's own
  availability, failure, failover, low-storage, recovery and deletion events (this instance only) all go to the same topic.
- **Not covered**: this runs in `eu-west-1`, so it cannot report that region being down. Add a check from outside AWS (any free uptime service
  pointed at `/readyz`) for that. CloudFront's own error rate is not alarmed (its metrics exist only in `us-east-1`; the probe covers the front page).

## Recovery

- **A first deploy of `SchoolsApi-prod` rolled back** (for example, the circuit breaker stopped tasks that never became healthy). The three log groups are kept by design, so a plain re-deploy fails with "already exists". Deploy with `--import-existing-resources` so CloudFormation adopts them:
  `CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy --import-existing-resources`.
- **The shared load balancer answers 504** for our host: its security group allows no outbound traffic except each app's own rule (ours: `EdgeEgressToApi`, port 4100).
- **Database:** point-in-time restore for the last 14 days (automated backups). There is a final snapshot if the instance is ever deleted.
- **Restore test** (run it again after any change to the database's setup, and at least each term). Nothing here touches the live database.
  1. `aws rds restore-db-instance-to-point-in-time --source-db-instance-identifier figbloom-schools-api-prod --target-db-instance-identifier figbloom-schools-api-restore-test-<yyyymmdd> --use-latest-restorable-time --db-instance-class db.t4g.small --db-subnet-group-name <the live one's> --vpc-security-group-ids <the live one's> --db-parameter-group-name <the live one's> --no-publicly-accessible --no-multi-az --no-deletion-protection --tags Key=Project,Value=figbloom Key=Purpose,Value=restore-test`
     (read the three names with `aws rds describe-db-instances`). Note the time, then `aws rds wait db-instance-available`: that interval is how long a real recovery takes before anything can connect.
  2. `RESTORE_CHECK_HOST=<its endpoint> ... cdk.sh deploy -c opsRun=restore-check`, read the newest `ops/ops/...` stream of `/figbloom/schools-api/ops`, then a plain deploy to remove the one-off resource. It must end `PASS`.
  3. Delete only the instance you made: `aws rds delete-db-instance --db-instance-identifier figbloom-schools-api-restore-test-<yyyymmdd> --skip-final-snapshot --delete-automated-backups`. The alert topic is not told: its database events are limited to the live instance.
  A real recovery would point the API at the restored instance (`DB_HOST`) with the same `db-owner` secret, session-mint key and MFA encryption key (below).
- **Secrets:** kept on stack deletion. A restored database needs the same `db-owner` password, the same session-mint key and the same MFA encryption key.
- **Logs:**
  - API and worker: `/figbloom/schools-api/api` and `/figbloom/schools-api/worker`, kept 90 days.
  - Release and ops: `/figbloom/schools-api/ops`, kept 7 days.
  - PostgreSQL: `/aws/rds/instance/figbloom-schools-api-prod/postgresql`, kept 30 days. Bound parameters are never logged.

## Staging

A rehearsal of a release, in the **staging** AWS account (profile `figbloom-staging`, region `eu-west-1`): the same two stacks and the same
image, smaller, at their own address, so a release (the migrations above all) can be tried before it reaches production. Production is
the default everywhere; staging is chosen with `STAGE=staging`, and **production's templates are byte-for-byte what they were**
(`infra/test/stage.test.ts` keeps its values pinned).

| | prod | staging |
|---|---|---|
| Account | `figbloom-prod` | `figbloom-staging` (the entry point refuses a stage's stacks in the other account) |
| Stacks | `SchoolsApiData-prod`, `SchoolsApi-prod` | `SchoolsApiData-staging`, `SchoolsApi-staging` |
| Shared platform | `Network-prod`, `Edge-prod` | `Network-staging`, `Edge-staging` (the same export names, read on 2026-12-04) |
| Address | `sms-api.figbloom.org` | `sms-api-staging.figbloom.org` |
| Host rule priority | 300 | 500 (the staging listener holds 100, 101, 200, 201, 300, 301, 400, 410) |
| Database | `t4g.small`, 14 days of backups, deletion and termination protected | `t4g.micro`, 7 days, **not** protected (a final snapshot is still taken) so it can be torn down |
| Tasks | API 2, worker 1 | API 1, worker 1 |
| `APP_ENV` | `production` | `staging` (also a strict mode of the API) |
| Logs | 90 days | 30 days |

Rough cost: about **$45 a month** (database ~$15, one API task and one worker task ~$27, secrets and logs ~$5). It is an estimate scaled from production's figures, not a quote; the load balancer and NAT are shared.

What staging needs before its first deploy, none of which the code can do:

1. **A web address for staging's web app** (a site of its own, built with `VITE_BACKEND=api`, `VITE_API_URL=https://sms-api-staging.figbloom.org`). It is passed as `WEB_ORIGIN`: the API allows browsers from it and e-mails link to it, so it must be decided first.
2. **A certificate** for `sms-api-staging.figbloom.org` in the staging account (`aws acm request-certificate`), its validation CNAME added at the figbloom.org DNS host, and later `sms-api-staging` made a CNAME to the `LoadBalancerDns` output of `Edge-staging`.
3. **Permission to add one security-group rule to the shared staging load balancer.** Its group allows no outbound traffic except each app's own rule (ports 8000, 5000, 3001 and 3000 today); the stack adds `EdgeEgressToApi` (port 4100), exactly as it did in production. That is a change to a shared resource: read the diff and agree first.
4. **A Resend key** in `figbloom/schools-api/resend-api-key` of the staging account if staging should send e-mail (otherwise e-mail stays off and codes are handed to whoever issues them).
5. **Whether the staging role may deploy.** The account's `Developer` role has not been tried: a deploy creates IAM roles, an RDS instance and a load balancer rule.

```sh
aws login --profile figbloom-staging
export STAGE=staging WEB_ORIGIN=https://<staging web address>
sh infra/scripts/cdk.sh diff       # always first
sh infra/scripts/cdk.sh deploy
sh infra/scripts/ops.sh session-hmac status    # operator commands work the same (by a deploy with -c opsRun when PassRole is missing)
```

`cdk.sh` finds the staging certificate by name and refuses to go on without an ISSUED one. The first deploy takes 20 to 30 minutes, as in production. The
secrets are kept if the stacks are deleted (as in production), so a second creation after a teardown needs them removed first or the
stacks imported. Rehearse a release by deploying the same commit to staging first, signing in and walking the school's day-one steps
(`docs/handoffs/GO-LIVE-RUNBOOK.md`), and only then deploying production.

### Staging without a certificate

Until the certificate's validation record and the `sms-api-staging` address exist at the figbloom.org DNS host, the rehearsal can still run its AWS half:

```sh
STAGE=staging NO_CERT=1 WEB_ORIGIN=https://<staging web address> sh infra/scripts/cdk.sh deploy
```

`NO_CERT=1` (`-c skipCertificate=true`) leaves the certificate off the shared load balancer's HTTPS listener; everything else is created, including the host rule. Staging only: production refuses it, and it cannot be combined with a certificate. Because no DNS record points at `sms-api-staging.figbloom.org`, nothing reaches the rule except a request that names the host on purpose:

```sh
curl -k -H "Host: sms-api-staging.figbloom.org" https://<LoadBalancerDns of Edge-staging>/readyz
```

(`-k` because the listener then answers with another app's certificate.) That tests the image, the migrations on a fresh database, the secrets, the operator commands and the API itself; it does not test a browser, the web app, the allowed web address or e-mail links. When the certificate is ISSUED and the records exist, run the normal `deploy` (without `NO_CERT`): it attaches the certificate and changes nothing else.

## Working on this folder

```sh
cd infra
npm ci
npm run typecheck
npm test          # what must stay true of the stacks (no AWS access needed)
npx cdk synth -c account=111111111111 -c certificateArn=arn:aws:acm:eu-west-1:111111111111:certificate/x
```

If the shared platform changes (new export names, another rule priority taken, a different idle timeout),
update `lib/platform.ts` and `lib/settings.ts` first.

Rehearse image changes locally before deploying:

```sh
docker build -f infra/api/Dockerfile -t figbloom-api .
```

Then run it against a Postgres 16 that has TLS and a non-superuser owner with CREATEROLE, as RDS does.
