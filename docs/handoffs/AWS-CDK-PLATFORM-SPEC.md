# AWS CDK Platform Requirements (`figbloom-platform`)

**Date:** 7 December 2026  
**Target:** December 2026 holiday cutover (Term 1 2027), **AWS only (no Vercel)**  
**Reference stacks in this repo:** [`infra/lib/data-stack.ts`](../../infra/lib/data-stack.ts), [`infra/lib/service-stack.ts`](../../infra/lib/service-stack.ts), [`infra/lib/settings.ts`](../../infra/lib/settings.ts)

All production infrastructure for Schools is defined as CDK code in `figbloom-platform`. Nothing is provisioned by hand.

> **Corrected 8 Dec 2026 (owner decision).** The infrastructure is defined in **this repository's `infra/`**, not in a separate `figbloom-platform` repository; the web app's hosting
> is `infra/lib/web-stack.ts` (section 1 below is built there). DNS for `figbloom.org` is at **cloudoon, not Route 53**: no stack creates a DNS record, the owner adds them (`infra/README.md`, "The web app").

---

## 1. Web App Hosting (Replaces Vercel)

| Resource | Specification |
|---|---|
| **Origin S3 Bucket** | Private S3 bucket (`BlockPublicAccess.BLOCK_ALL`, `BucketEncryption.S3_MANAGED`), storing the Vite static bundle built from `apps/web` (`VITE_BACKEND=api`, `VITE_API_URL=https://sms-api.figbloom.org`, zero `VITE_SUPABASE_*` env vars). |
| **CloudFront Distribution** | HTTPS-only (`ViewerProtocolPolicy.REDIRECT_TO_HTTPS`), Origin Access Control (OAC) to the web S3 bucket. SPA fallback: map `403` and `404` responses to `/index.html` with HTTP `200` (so React Router paths like `/s/:slug/...`, `/accept-invite`, `/reset-password` reload cleanly). |
| **Response Security Headers** | Attach a CloudFront ResponseHeadersPolicy matching `apps/web/vercel.json` security headers, plus: `Supports-Loading-Mode: credentialed-prerender` (required by `<figbloom-bar>`), and CSP permitting the Figbloom bar & Cognito: `script-src 'self' https://erp.figbloom.org 'inline-speculation-rules'`, `style-src 'self' 'unsafe-inline' https://erp.figbloom.org https://fonts.googleapis.com`, `connect-src 'self' https://sms-api.figbloom.org https://erp.figbloom.org https://*.s3.eu-west-1.amazonaws.com`, `img-src 'self' data: blob: https://erp.figbloom.org https://*.s3.eu-west-1.amazonaws.com` (plus `Strict-Transport-Security`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`). |
| **DNS & TLS Certificate** | Route 53 A/AAAA alias for `schoolmanagement.figbloom.org` (and any staging hostname) -> CloudFront; ACM certificate in **`us-east-1`** (CloudFront requirement). |

---

## 2. Database (RDS PostgreSQL 16)

| Resource | Specification |
|---|---|
| **Engine & Network** | RDS PostgreSQL 16 in private subnets (`publiclyAccessible: false`), security group ingress `5432` **only** from `ApiSg`, `WorkerSg`, and `OpsSg` (mirrors `infra/lib/data-stack.ts`). |
| **Security Parameters** | `rds.force_ssl = 1`, `password_encryption = scram-sha-256`, `log_parameter_max_length = 0`, `log_parameter_max_length_on_error = 0`, GP3 encrypted storage. |
| **Roles & Credentials** | Secrets Manager secrets for `figbloom_owner` (migrator/init container only; **never** passed to serving API/worker containers), `figbloom_app` (`DATABASE_URL`), `figbloom_worker` (`WORKER_DATABASE_URL`). |
| **Migrations & Bootstrap** | Run `apps/api/migrations/001..169` via the release/init task (`npm --workspace @figbloom/api run migrate`), then run `apps/api/scripts/session-hmac.mjs` and `apps/api/scripts/bootstrap-admin.mjs` once on the clean database (followed by `apps/api/scripts/figbloom-backfill.mjs --apply` before enabling Cognito staff sign-in). |
| **Connection Sizing** | Size `POOL_MAX` per `apps/api/docs/RUNTIME-DATABASE-SECURITY.md`: `floor((max_connections - reserved_superuser - migrator_sessions) / api_task_count)`. Multi-AZ enabled for production cutover. |

---

## 3. Private Files S3 Bucket (`S3_BUCKET`)

| Resource | Specification |
|---|---|
| **Bucket** | Private S3 bucket in `eu-west-1` (`BlockPublicAccess.BLOCK_ALL`, versioning enabled, `abortIncompleteMultipartUpload` lifecycle rule = 7 days, SSE-S3/KMS). |
| **CORS** | Allow `PUT`, `GET`, `HEAD` from exact `https://schoolmanagement.figbloom.org` (no wildcard `*`), exposing `ETag`, `maxAgeSeconds: 3600`. |
| **IAM Permissions** | Grant `s3:PutObject`, `s3:GetObject`, `s3:HeadObject`, `s3:DeleteObject` on `<bucket>/*` **only** to the ECS API task role and ECS Worker task role (`infra/lib/service-stack.ts`). Leave `S3_ACCESS_KEY_ID` / `S3_SECRET_ACCESS_KEY` unset so ECS container role credentials (`AWS_CONTAINER_CREDENTIALS_RELATIVE_URI`) are used exclusively. |

---

## 4. API, Worker & Operator ECS Services

| Component | Specification |
|---|---|
| **API Service (`sms-api.figbloom.org`)** | ECS Fargate in private subnets behind the shared platform HTTPS ALB (host rule `sms-api.figbloom.org`, idle timeout `120s`, API keep-alive `65s`, ACM cert in `eu-west-1`). Init container runs `release` (`migrate`, role passwords, session-mint key); serving container runs as `figbloom_app`. |
| **Worker Service** | ECS Fargate (no inbound traffic) running `node dist/worker/index.js` as `figbloom_worker`. Handles `mpesa.stk_settle`, `export.generate`, `notification.dispatch`, maintenance sweeps, and scheduled `platform-sync` (60s queue drain + 60m reconcile, replacing `pg_cron`). |
| **Core Required Secrets / Env** | `APP_ENV=production`, `NODE_ENV=production`, `API_TRUST_PROXY_HOPS` + `API_TRUST_PROXY_CIDRS` (VPC ALB CIDRs), `CORS_ALLOWED_ORIGINS=https://schoolmanagement.figbloom.org`, `HSTS_ENABLED=true`, `MFA_ENFORCEMENT=enforce`, `SESSION_MINT_HMAC_KEY`, `IDEMPOTENCY_FINGERPRINT_KEY`, `MFA_ENCRYPTION_KEY` (distinct from `SESSION_MINT_HMAC_KEY`). |

---

## 5. Email (AWS SES — Replaces Resend)

| Resource | Specification |
|---|---|
| **SES Verified Identity** | Verified `figbloom.org` domain identity (DKIM, SPF, DMARC) in `eu-west-1` (production SES access out of sandbox). |
| **ECS Task Role IAM** | Grant `ses:SendEmail` on the verified `figbloom.org` identity ARN to the ECS API task role (`no static IAM keys`). |
| **API Env Vars** | `EMAIL_PROVIDER=ses`, `SES_REGION=eu-west-1`, `ACCOUNT_EMAIL_FROM="FigBloom <no-reply@figbloom.org>"`, `ACCOUNT_LINK_BASE_URL=https://schoolmanagement.figbloom.org`, optional `SES_CONFIGURATION_SET`. |

---

## 6. Cross-Product & Cognito Integration Env / Secrets

| Integration | Env Vars / Secrets Required |
|---|---|
| **Console Schools Switch** | `PLATFORM_CONSOLE_SECRET` (>= 32 chars, shared with `console.figbloom.org` calling `POST https://sms-api.figbloom.org/v1/internal/platform-schools`). |
| **Platform Sync & Webhooks** | `PLATFORM_SYNC_ENABLED=true` (on Worker), `PLATFORM_CLIENT_ID`, `PLATFORM_CLIENT_SECRET`, `PLATFORM_TOKEN_URL`, `PLATFORM_API_URL`, `PLATFORM_SYNC_KEY` (>= 32 chars), `PLATFORM_WEBHOOK_SECRET` (>= 32 chars), `PLATFORM_DECISIONS_ENABLED`. |
| **HR Connection** | `MY_HR_ENABLED`, `PLATFORM_HANDOFF_ENABLED`, `HR_LEAVE_ENABLED`, `HR_MY_HR_URL` (shares `PLATFORM_CLIENT_*` / `PLATFORM_TOKEN_URL` / `PLATFORM_API_URL`). |
| **Staff Cognito Sign-In (Point 2)** | `COGNITO_SIGN_IN=on`, `PASSWORD_SIGN_IN=on` (or `off`), `FIGBLOOM_AUTO_SIGN_IN=on`, `COGNITO_REGION=eu-west-1`, `COGNITO_CUSTOMERS_POOL_ID`, `COGNITO_CUSTOMERS_DOMAIN` (e.g. `figbloom`), `SCHOOLS_WEB_CLIENT_ID`, `SCHOOLS_WEB_CLIENT_SECRET`, `APP_PUBLIC_URL=https://schoolmanagement.figbloom.org`, `API_PUBLIC_URL=https://sms-api.figbloom.org`, `FIGBLOOM_BAR=on`, `FIGBLOOM_PORTAL_URL=https://erp.figbloom.org`, `PLATFORM_MEMBERS=on`. Portal config (`erp.figbloom.org`): add `https://schoolmanagement.figbloom.org` to `BAR_ALLOWED_ORIGINS` and `BAR_RETURN_ORIGINS`; Cognito client `schools-web-<env>` callback = `https://sms-api.figbloom.org/v1/auth/figbloom/callback`, logout = `https://schoolmanagement.figbloom.org/auth/figbloom/signed-out`. |

---

## 7. Explicitly OFF at Launch (Do Not Provision / Do Not Enable)

- **SMS (`Announcements.smsAndEmail`)**: OFF (no SMS provider contracted yet; phone-only guardians use one-time links).
- **Live Classes & Calls (`*.liveClasses`, `*.calls`)**: OFF (no LiveKit credentials).
- **Bloom AI (`BLOOM_AI_*`, `BLOOM_STOCK_INSIGHTS_ENABLED=false`)**: OFF until Anthropic contract with children's-data terms is signed.
- **Resend (`RESEND_API_KEY`)**: Not used; replaced by AWS SES.
- **M-Pesa Daraja STK Prompt**: Gated until Daraja production keys are provisioned.
