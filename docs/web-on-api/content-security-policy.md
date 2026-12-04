# Content-Security-Policy (apps/web/vercel.json)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

`apps/web/vercel.json` sends a `Content-Security-Policy` header on every page (`/(.*)`). This is the first CSP the site has
had, and it is enforced. `connect-src` allows `https://sms-api.figbloom.org` (production) and `https://sms-api-staging.figbloom.org` (the staging rehearsal: its web app is a
Vercel project built from this same file, so the one policy names both APIs) alongside Supabase (`https://*.supabase.co`,
`wss://*.supabase.co`), LiveKit (`https://*.livekit.cloud`, `wss://*.livekit.cloud`) and the Google origins, so both the
API build and the Supabase build keep working.

- **Google Maps and Drive** (bus map, home pin picker, Drive attachments): scripts, images and connections are allowed from
  `*.googleapis.com`, `*.gstatic.com` and `*.google.com`, as Google's own CSP guide says. A narrower list breaks the map,
  because the Maps script loads more files from `maps.gstatic.com`.
- **No inline scripts** (`script-src` has no `'unsafe-inline'` and no `'unsafe-eval'`). Inline styles are allowed because the
  UI uses style attributes.
- **Not known from the repo:** the production Supabase address. `https://*.supabase.co` only matches a hosted project. If
  production uses a custom domain, add it to `connect-src`, `img-src`, `media-src` and `frame-src` before merging.
- **The school files bucket** (presigned uploads and downloads, FIG-1873): `connect-src` (the browser's PUT and GET), `img-src`
  (photos, the crest) and `media-src` name the two buckets by their exact regional address,
  `https://figbloom-schools-api-files-<account>-eu-west-1.s3.eu-west-1.amazonaws.com`, for production (account 304550796505) and for
  the staging rehearsal (374254524440). Exact names, not `*.s3.eu-west-1.amazonaws.com`: a wildcard would let a page send data to any
  bucket in the region. No web screen starts an upload yet; this only stops the policy from refusing it when one does. A PDF shown in a
  frame would also need `frame-src`; add it with the first screen that does that.
- **Checked:** the policy parses and the header tests pass. **Not checked:** a signed-in browser pass with the header on
  (maps, Drive, calls, videos). Open the Vercel preview of the PR and watch the console for "Refused to ..." messages before
  merging.
