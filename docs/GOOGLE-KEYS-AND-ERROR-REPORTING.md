# Google keys for the AWS web address, and error reporting

Written 2026-12-14 from `dev-joe` (bbcbbb89). **The Google Cloud console was not looked at**: nothing here has been
checked against the real project, so every "check" below is a setting to open and confirm. No code changed.

The web app now runs at **https://schoolmanagement.figbloom.org** (S3 + CloudFront, `infra/lib/web-stack.ts`). Anything in
Google Cloud that was set up for the Vercel address is wrong for it until it lists this one.

## 1. Google Cloud settings to check

`infra/scripts/cdk.sh web-release` bakes four values into the bundle at build time, from the environment or
`apps/web/.env.production.local`. They are public: anyone can read them in the page, so the restrictions below are the
only protection. If they are missing at build time the feature switches off (the map shows a notice; Drive stays off
unless all three Drive values are present), so a missing key looks like "the feature is gone", not like an error.

| Value | Used for | Check in Google Cloud | Must include for the AWS site |
|---|---|---|---|
| `VITE_GOOGLE_MAPS_API_KEY` | Live bus map, learner home pin, place search | Credentials, the browser key, "Websites" restriction and API restrictions | Referrer `https://schoolmanagement.figbloom.org/*`. APIs: Maps JavaScript, Directions, Places (New), Geocoding. |
| `VITE_GOOGLE_OAUTH_CLIENT_ID` | "Connect Google Drive" sign-in popup (Google Identity Services, token model, scope `drive.file`) | Credentials, the OAuth 2.0 **Web** client, "Authorized JavaScript origins"; the consent screen | Origin `https://schoolmanagement.figbloom.org` exactly (no path, no trailing slash). No redirect URI is needed. Consent screen "In production", or every user must be a listed test user. |
| `VITE_GOOGLE_PICKER_API_KEY` | The Drive file picker | Credentials, a browser key, "Websites" restriction and API restrictions | Referrer `https://schoolmanagement.figbloom.org/*`. APIs: Google Picker, Google Drive. |
| `VITE_GOOGLE_CLOUD_PROJECT_NUMBER` | The picker's app ID | The project's number (not its ID) | Must be the project that owns the OAuth client above. |

- `MAPS.md` records that on 2026-10-23 the Maps browser key was still **unrestricted** (FIG-706 is the split and rotate).
  If it still is, the AWS address works but anyone can copy the key and run up the bill. If it was restricted to the old
  Vercel address only, the map is blank on the new one.
- The Android map key (`MAPS_API_KEY`) is separate and needs nothing for the web address. For a store release it needs the
  **Play App Signing** SHA-1 added next to the debug and upload ones (`MAPS.md`), which exists only once the app is on Play.
- What the failures look like: a wrong OAuth origin gives Google's "Error 400: origin_mismatch" in the popup; a wrong
  referrer gives a grey map with `RefererNotAllowedMapError` in the browser console; a key missing an API gives
  "This API is not enabled" for that one feature.

### Content-Security-Policy

`infra/lib/web-headers.ts` allows `*.google.com`, `*.googleapis.com` and `*.gstatic.com` for scripts, images and
connections, and `docs.google.com`, `drive.google.com` and `accounts.google.com` as frames. By reading, that covers Maps,
Google Identity Services and the Picker's own frame. Two things reading cannot prove, so check them once in a browser with
the real keys (DevTools console, look for "Refused to ..." lines):

1. The Picker or Google's `gapi` loader may frame `https://content.googleapis.com`, which is not in `frame-src`.
2. CloudFront refuses a policy over 1,783 characters (`infra/test/web.test.ts` keeps it under), so anything added needs
   room; the length test will say so.

### Check on the live site (needs a signed-in session)

Admin Fleet map loads tiles; a learner's home pin search suggests places; Bloom chat "Save to Drive" opens Google's popup
and then the Picker; the console shows no `Refused to ...` and no `...MapError` line.

## 2. Error reporting

**Today.** The web app has an error boundary (`apps/web/src/components/ErrorBoundary.tsx`) that shows a reload screen and
writes the error and the API request ID to the browser console. Nothing leaves the browser: the comment there says it waits for
FIG-1886 to provision a crash-reporting account. There is no global handler for errors outside React rendering (a failed
promise in a click handler is invisible), and the phone app has neither. The API side is covered: its errors carry a
request ID, logs go to CloudWatch, and the 5xx and task-stopped alarms exist. (`RUNBOOK.md` still says "none"; that is
stale for the web boundary and for the API.)

**Decision needed (FIG-1886): where do client errors go?**

| | Hosted Sentry (EU region) | Our own endpoint on the API |
|---|---|---|
| Phone native crashes, source-mapped stack traces, release tracking | Yes | No: only JavaScript errors |
| Where the data goes | A US company, in the EU data centre if chosen; needs a data-processing agreement and a line in the privacy policy | Stays in AWS (CloudWatch) |
| Work | One SDK per app, a source-map upload step in the phone release workflow (an auth token secret), one CSP entry | A new endpoint (needs a CHANGELOG contract entry and an API deploy), a small sender in each app, an alarm |
| Phone needs a new store build | Yes (native module) | No |

**Recommendation: hosted Sentry in the EU region**, because the phone's native crashes and readable stack traces are what a
home-built endpoint would not give us, and it ships with the M4 store release rather than needing its own. It needs the
owner's decision on the vendor account and a privacy-policy line (children's school data: see below) first. Current free-plan
limits were not checked; read them on the vendor's page before choosing.

**Rules for whichever is chosen** (so no one has to guess later):

- Off unless a DSN is present at build time (`VITE_ERROR_REPORTING_DSN`; the phone equivalent), the same pattern as the
  Google keys. A build without it sends nothing and behaves as today.
- Send: error message, stack, release, route name, the API request ID, role kind. Never: e-mail, name, learner or school
  names, request or response bodies, form values, URLs with ids in them. No session replay, no default-PII option.
- Strip the query string and any UUID path segment before sending.
- One shared `reportError()` in `packages/shared` that the web boundary, a `window` error and unhandled-rejection handler, and
  the phone's global handler all call, so the rules above live in one place and a test can prove nothing sensitive goes out.
- Web CSP gets exactly one new `connect-src` host (the ingest address for the chosen region).

**Not decided here:** the vendor, the account owner, whether the privacy policy and the Kenya data-protection registration
(both on the owner's list) have to name the processor first. They probably do.
