import type { Settings } from "./settings.js";

/**
 * What the web app's host sends with every page, and how a request path becomes a file. It replaces `apps/web/vercel.json`
 * (rewrites, headers) now that the web app is served from S3 through CloudFront (lib/web-stack.ts). Kept as plain values with no
 * AWS constructs so infra/test/web.test.ts can check them against the web app's own files.
 */

/** The web app's address for a stage: the host of the first web origin (the one account e-mails link to). */
export function webDomainOf(config: Pick<Settings, "webOrigins">): string {
  return new URL(config.webOrigins[0]!).hostname;
}

/**
 * The address a browser uploads to and reads files from: the private files bucket of the stage's account (lib/data-stack.ts).
 * Virtual-hosted, regional, so a signed link never needs a redirect.
 */
export function filesOrigin(config: Pick<Settings, "files" | "region">, account: string): string {
  const bucket = config.files.bucketNamePattern.replace("{account}", account).replace("{region}", config.region);
  return `https://${bucket}.s3.${config.region}.amazonaws.com`;
}

/**
 * The Content-Security-Policy. It starts from the one in apps/web/vercel.json and differs only where the web app now runs
 * only on the API:
 *   - no Supabase (`https://*.supabase.co`, `wss://*.supabase.co`): the AWS build is the API build and has no Supabase variables;
 *   - no LiveKit (`*.livekit.cloud`): calls and live classes are off at launch (docs/SUPABASE-REPLACEMENT-REMAINING.md);
 *   - the API and the files bucket are this stage's own, not both stages' (a staging page cannot reach production's API);
 *   - `https://erp.figbloom.org` in script-src, for the Figbloom bar (`<figbloom-bar>`, loaded only while FIGBLOOM_BAR is on).
 * CloudFront refuses a Content-Security-Policy value over 1,783 characters (web.test.ts keeps it under).
 */
export function contentSecurityPolicy(config: Pick<Settings, "apiDomain" | "files" | "region">, account: string): string {
  const files = filesOrigin(config, account);
  const google = "https://*.googleapis.com https://*.gstatic.com https://*.google.com";
  const directives: [string, string][] = [
    ["default-src", "'self'"],
    ["base-uri", "'self'"],
    ["form-action", "'self'"],
    ["frame-ancestors", "'none'"],
    ["object-src", "'none'"],
    ["script-src", `'self' ${google} https://erp.figbloom.org blob:`],
    ["style-src", "'self' 'unsafe-inline' https://fonts.googleapis.com https://accounts.google.com"],
    ["font-src", "'self' data: https://fonts.gstatic.com"],
    ["img-src", `'self' data: blob: ${files} ${google} https://*.ggpht.com https://*.googleusercontent.com`],
    ["media-src", `'self' blob: ${files}`],
    ["connect-src", `'self' https://${config.apiDomain} ${files} ${google} data: blob:`],
    ["frame-src", "'self' blob: https://www.youtube-nocookie.com https://player.vimeo.com https://docs.google.com https://drive.google.com https://accounts.google.com"],
    ["worker-src", "'self' blob:"],
  ];
  return directives.map(([name, value]) => `${name} ${value}`).join("; ");
}

/** The headers every response carries (the same four as vercel.json, plus the one the Figbloom bar asks for). */
export function securityHeaders(csp: string) {
  return {
    strictTransportSecurity: "max-age=63072000; includeSubDomains; preload",
    frameOptions: "DENY",
    contentTypeOptions: "nosniff",
    referrerPolicy: "strict-origin-when-cross-origin",
    contentSecurityPolicy: csp,
    /** Lets `<figbloom-bar>` (erp.figbloom.org) pre-render with the visitor's own sign-in. */
    supportsLoadingMode: "credentialed-prerender",
  } as const;
}

/**
 * Pages that must not be found on Google: the sign-in and invitation pages, and everything behind a sign-in. As in vercel.json
 * (`/signin`, `/signup`, `/org-picker`, `/reset-password`, `/hr/launch`, `/platform/*`, `/s/*`, `/org/*`), plus the pages an e-mailed
 * link opens and the Figbloom sign-in return pages, which carry a one-time token. CloudFront path patterns (`*` matches any run).
 * The privacy policy, the delete-your-data page and the landing page are left out on purpose: they are meant to be found.
 */
export const NOINDEX_PATTERNS: readonly string[] = [
  "/signin",
  "/signup*",
  "/org-picker",
  "/reset-password",
  "/forgot-password",
  "/accept-invite",
  "/invite",
  "/hr/launch",
  "/auth/*",
  "/platform/*",
  "/s/*",
  "/org/*",
];

/**
 * Files in `public/` that are served under a second, shorter address: `/privacy` is `privacy.html` (the policy's own canonical
 * link), and the delete-your-data page has the same short form. Any other path with no file extension is a page of the web
 * app, which loads `index.html` and routes on the client (the job vercel.json's rewrites did, one route at a time).
 */
export const STATIC_ALIASES: Readonly<Record<string, string>> = {
  "/privacy": "/privacy.html",
  "/delete-account": "/delete-account.html",
};

/**
 * The viewer-request function (CloudFront Functions, runtime 2.0) that turns a path into the file S3 holds. A path with an
 * extension is a real file (`/assets/index-1a2b.js`, `/privacy.html`, `/robots.txt`): passed on as it is, so a missing one is a 404
 * and never the app's page. Everything else is the app. The code is written for the runtime (ES5.1 plus a few ES6 features).
 */
export function spaRewriteFunctionCode(): string {
  return `function handler(event) {
  var request = event.request;
  var uri = request.uri;
  var aliases = ${JSON.stringify(STATIC_ALIASES)};
  if (aliases[uri]) {
    request.uri = aliases[uri];
    return request;
  }
  var last = uri.substring(uri.lastIndexOf("/") + 1);
  if (last.indexOf(".") === -1) {
    request.uri = "/index.html";
  }
  return request;
}
`;
}

/** What each kind of file is told to be cached for. `index.html` and the other pages change with every release; hashed assets never do. */
export const CACHE_CONTROL = {
  /** `assets/` holds hashed file names (Vite): a new release is a new name. */
  immutable: "public, max-age=31536000, immutable",
  /** Pictures and the portal art (vercel.json: a day, and a week of serving a stale copy while a fresh one is fetched). */
  images: "public, max-age=86400, stale-while-revalidate=604800",
  /** Everything else: ask the origin each time (a cheap conditional request; CloudFront does not keep it). */
  pages: "no-cache",
} as const;
