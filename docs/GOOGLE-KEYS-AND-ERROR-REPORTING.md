# Google keys for the AWS web address, and error reporting

Written 2026-12-14 from `dev-joe` (bbcbbb89); section 1a and the code described in section 2 were added the same day
(41d7c848). **The Google Cloud console was not looked at**: every "check" in section 1 is a setting to open and confirm.
Section 1a is what could be seen from outside, on the live site.

The web app now runs at **https://schoolmanagement.figbloom.org** (S3 + CloudFront, `infra/lib/web-stack.ts`). Anything in
Google Cloud that was set up for the Vercel address is wrong for it until it lists this one.

## 1. Google Cloud settings to check

`infra/scripts/cdk.sh web-release` bakes four values into the bundle at build time, from the environment or
`apps/web/.env.production.local`. They are public: anyone can read them in the page, so the restrictions below are the
only protection. If they are missing at build time the feature switches off (the map shows a notice; Drive stays off
unless all three Drive values are present), so a missing key looks like "the feature is gone", not like an error.

| Value | Used for | Check in Google Cloud | Must include for the AWS site |
|---|---|---|---|
| `VITE_GOOGLE_MAPS_API_KEY` | Live bus map, learner home pin, place search | Credentials, the browser key, "Websites" restriction and API restrictions | Referrer `https://schoolmanagement.figbloom.org/*`. APIs: Maps JavaScript, Routes, Places (New), Geocoding. (Not Directions: Google marks it Legacy and a new project cannot enable it.) |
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

### 1a. What the live site showed (2026-12-14, read-only, from outside)

Method: the four values are public, so they were read from the live bundle (none is printed here). Google was then made to
see the AWS address, and a made-up address, as the page's origin, and the answers were compared. No setting was changed and
nothing was typed into a Google sign-in page.

| Setting | What happened | Verdict |
|---|---|---|
| The four values | All present in the live bundle: the Maps key, a second key (the Picker's), the OAuth client id and the project number. The client id starts with the project number. | Present and consistent. |
| OAuth client, authorized origin | From `https://schoolmanagement.figbloom.org` Google's popup reaches its normal "Sign in to continue to figbloom.org" page. From the made-up origin it says "Access blocked: Authorization Error". | **The AWS address is authorised**, and other origins are refused. The consent screen's publishing status cannot be seen from outside. |
| Maps key | Every request from the AWS address fails with `BillingNotEnabledMapError`. The Directions web service says "You must enable Billing on the Google Cloud Project". The Geocoding web service says "This API is not activated on your API project". Places (New) says permission denied. | **Blocked: billing is off on the key's project** (the Fleet map and the home pin show this today). Geocoding may also be switched off (or that is the same billing cause). Whether the key has a Websites restriction cannot be told while billing is off: the AWS address and the made-up one got the same error. |
| Picker key | Google says "API keys with referer restrictions cannot be used with this API". | The key **is** restricted to websites. Whether the AWS address is on its list, and whether Picker and Drive are enabled for it, cannot be seen without a Google sign-in. |

Not checked: the Picker itself (needs a signed-in Google account), the consent screen, the Android Maps key.

To do in the console, in this order: (1) enable billing on the Maps project; (2) open the Maps key and confirm "Websites" lists
the AWS address and is not "None"; (3) confirm the Geocoding API and Places API (New) are enabled; (4) add the AWS address to the
Picker key's websites; (5) ask for the check to be run again, which takes one minute and will show the real referrer answer once
billing is on.

## 2. Error reporting

**Today.** The web app has an error boundary (`apps/web/src/components/ErrorBoundary.tsx`) that shows a reload screen, writes
the error and the API request ID to the browser console, and calls the shared reporter. The reporter
(`packages/shared/src/errorReporting.ts`) is the part that does not depend on the vendor: it builds the payload under the
rules below and sends it to a transport. It is also called from a web `error` and `unhandledrejection` handler (a failed promise in
a click handler is no longer invisible) and from the phone's React Native global handler. **It sends nothing today, in any
build**: it needs a DSN in the build (`VITE_ERROR_REPORTING_DSN`; the phone's `ERROR_REPORTING_DSN`) and a transport, and no
transport exists until the vendor decision below is made. A web build without the DSN does not contain the startup chunk. Not
covered yet: phone native crashes and unhandled promise rejections, the phone screen name, and the role kind (the web route
carries the portal). The API side is covered: its errors carry a request ID, logs go to CloudWatch, and the 5xx and task-stopped
alarms exist.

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

**Rules for whichever is chosen** (so no one has to guess later; `packages/shared/src/errorReporting.ts` now enforces them and
its test proves them, so an adapter only has to send what it is handed):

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
