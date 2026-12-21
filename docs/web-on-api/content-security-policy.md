# Content-Security-Policy (infra/lib/web-headers.ts)

Part of [the web app on the new API](../WEB_ON_THE_NEW_API.md), which explains why each area has its own file.

CloudFront sends the `Content-Security-Policy` header built by `contentSecurityPolicy()` in `infra/lib/web-headers.ts` on every page, and it is
enforced. `connect-src` allows the stage's own API (`https://sms-api.figbloom.org` in production, `https://sms-api-staging.figbloom.org` in
staging: a page cannot reach the other stage's API) and the Google origins. The Supabase and LiveKit hosts that the first version of this
policy (a `vercel.json` header) allowed are gone with the Supabase build; `infra/test/web.test.ts` checks the policy.

- **Google Maps and Drive** (bus map, home pin picker, Drive attachments): scripts, images and connections are allowed from
  `*.googleapis.com`, `*.gstatic.com` and `*.google.com`, as Google's own CSP guide says. A narrower list breaks the map,
  because the Maps script loads more files from `maps.gstatic.com`.
- **No inline scripts** (`script-src` has no `'unsafe-inline'` and no `'unsafe-eval'`). Inline styles are allowed because the
  UI uses style attributes.
- **The school files bucket** (presigned uploads and downloads, FIG-1873): `connect-src` (the browser's PUT and GET), `img-src`
  (photos, the crest) and `media-src` name the two buckets by their exact regional address,
  `https://figbloom-schools-api-files-<account>-eu-west-1.s3.eu-west-1.amazonaws.com`, for production (account 304550796505) and for
  the staging rehearsal (374254524440). Exact names, not `*.s3.eu-west-1.amazonaws.com`: a wildcard would let a page send data to any
  bucket in the region. No web screen starts an upload yet; this only stops the policy from refusing it when one does. A PDF shown in a
  frame would also need `frame-src`; add it with the first screen that does that.
- **Checked:** the policy parses and the header tests pass. **Not checked:** a signed-in browser pass with the header on
  (maps, Drive, calls, videos). After a change to the policy, open the released site and watch the console for "Refused to ..."
  messages.
