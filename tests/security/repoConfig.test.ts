import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, statSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

/**
 * QA 14 (FIG-1247): what the code and the configuration say, read as files (no database, no browser, nothing is run).
 *   - the only places that turn text into HTML, and that nothing secret is shipped to a browser or a phone,
 *   - which edge functions a caller may reach without signing in,
 *   - the web host's security headers,
 *   - how the two GitHub workflows install and what they pin.
 * A test marked `it.fails` is a bug already filed (its FIG id is in the title): it passes while the bug exists and fails the day
 * it is fixed; then change it.fails to it.
 */

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..", "..");
const read = (p: string) => readFileSync(join(ROOT, p), "utf8");

/** Every source file under a folder, without tests, dependencies and build output. */
function sourceFiles(dir: string, out: string[] = []): string[] {
  const abs = join(ROOT, dir);
  if (!existsSync(abs)) return out;
  for (const name of readdirSync(abs)) {
    if (["node_modules", "dist", "build", ".expo", "android", "ios", "Pods"].includes(name)) continue;
    const rel = join(dir, name);
    if (statSync(join(ROOT, rel)).isDirectory()) sourceFiles(rel, out);
    else if (/\.(ts|tsx|js|jsx)$/.test(name) && !/\.(test|spec)\.[tj]sx?$/.test(name) && !/\.d\.ts$/.test(name)) out.push(rel.replaceAll("\\", "/"));
  }
  return out;
}
/** The code lines of a file: comment-only lines dropped, so a comment that names a danger is not read as using it. */
const codeLines = (rel: string) => read(rel).split(/\r?\n/).map((text, i) => ({ n: i + 1, text })).filter(({ text }) => !/^\s*(\/\/|\/\*|\*)/.test(text));

const CLIENT_SRC = ["apps/web/src", "apps/mobile/src", "packages/shared/src"];
const clientFiles = () => CLIENT_SRC.flatMap((d) => sourceFiles(d));

describe("HTML and code sinks", () => {
  const SINKS = /dangerouslySetInnerHTML|\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML|document\.write\(|\beval\(|new Function\(/;

  it("only one place writes HTML, and what it writes is fixed text", () => {
    const hits = clientFiles().flatMap((f) => codeLines(f).filter(({ text }) => SINKS.test(text)).map(({ n, text }) => `${f}:${n} ${text.trim()}`));
    // Faq.tsx puts the page's own question-and-answer data (a constant) into a JSON-LD script tag, with "<" escaped.
    expect(hits).toHaveLength(1);
    expect(hits[0]).toContain("apps/web/src/screens/landing/Faq.tsx");
    expect(hits[0]).toContain("JSON.stringify(structuredData)");
    expect(hits[0]).toContain(".replace(/</g");
  });

  it("the phone apps load no web page inside the app (no WebView)", () => {
    for (const f of sourceFiles("apps/mobile/src")) {
      expect(read(f), f).not.toMatch(/react-native-webview|WebView/);
    }
  });

  it("no link is built from a javascript: address anywhere", () => {
    const hits = clientFiles().flatMap((f) => codeLines(f).filter(({ text }) => /["'`]javascript:/i.test(text)).map(({ n }) => `${f}:${n}`));
    expect(hits).toEqual([]);
  });
});

describe("secrets in the client code", () => {
  const FORBIDDEN = [
    "SUPABASE_SERVICE_ROLE_KEY", "service_role", "DARAJA_CONSUMER", "DARAJA_PASSKEY", "DARAJA_CALLBACK_SECRET",
    "OPENAI_API_KEY", "ANTHROPIC_API_KEY", "LIVEKIT_API_SECRET", "FCM_SERVICE_ACCOUNT", "BEGIN PRIVATE KEY", "BEGIN RSA PRIVATE KEY",
  ];

  it("no server-side secret name or private key appears in the web or phone source", () => {
    // Each file is read once (not once per forbidden string): same assertion, 12x fewer reads.
    const hits = clientFiles().flatMap((f) => {
      const text = read(f);
      return FORBIDDEN.filter((s) => text.includes(s)).map((s) => `${f}: ${s}`);
    });
    expect(hits).toEqual([]);
  });

  it("the web app reads only VITE_ variables (the only ones the build puts in the bundle)", () => {
    const names = new Set<string>();
    for (const f of sourceFiles("apps/web/src")) for (const m of read(f).matchAll(/import\.meta\.env\.([A-Z0-9_]+)/g)) names.add(m[1]!);
    const notPublic = [...names].filter((n) => !n.startsWith("VITE_") && !["DEV", "PROD", "MODE", "BASE_URL", "SSR"].includes(n));
    expect(notPublic).toEqual([]);
  });

  it("every key written into the source is a public key: a Supabase JWT in the source has the role anon", () => {
    const found: string[] = [];
    for (const f of clientFiles()) {
      for (const m of read(f).matchAll(/eyJ[A-Za-z0-9_-]{10,}\.(eyJ[A-Za-z0-9_-]{10,})\.[A-Za-z0-9_-]{10,}/g)) {
        const role = (JSON.parse(Buffer.from(m[1]!, "base64url").toString()) as { role?: string }).role;
        found.push(`${f}: ${role}`);
      }
    }
    // Today there is none: since FIG-782 the phone apps get the key from their .env at build time. (An older commit of
    // apps/*/src/env.ts still holds the hosted project's anon key; it is public by design.)
    expect(found.filter((x) => !x.endsWith(": anon"))).toEqual([]);
  });

  it("no env file is tracked except the .env.example templates, and the real ones are ignored", () => {
    let tracked: string[];
    try { tracked = execFileSync("git", ["ls-files"], { cwd: ROOT, encoding: "utf8" }).split("\n").filter(Boolean); } catch { return; } // no git on this machine
    expect(tracked.filter((p) => /(^|\/)\.env(\.|$)/.test(p) && !p.endsWith(".env.example") && !p.endsWith(".xcode.env"))).toEqual([]);
    const ignore = read(".gitignore").split(/\r?\n/);
    expect(ignore).toContain(".env");
    expect(ignore).toContain(".env.*");
  });
});

describe("edge functions that need no sign-in", () => {
  /** verify_jwt = false means anyone on the internet can call the function; each one here has a reason and a check of its own. */
  const PUBLIC = {
    "mpesa-callback": "Safaricom cannot send a JWT (a shared secret in the URL is checked instead)",
    "signup-organization": "the caller has no account yet",
    "search-schools": "the school search before sign-in",
    "resolve-login-id": "login ID to email, before sign-in",
    "request-password-reset": "forgot password, before sign-in",
    // server to server (Figbloom platform work, dev-staging #222-#227): no user session to send, each checks a secret of its own
    "platform-schools": "the Figbloom console's backend (x-platform-secret against PLATFORM_CONSOLE_SECRET)",
    "platform-decisions": "the Figbloom platform's decision webhook (HMAC signature against PLATFORM_WEBHOOK_SECRET)",
    "platform-events": "the Figbloom platform's event relay, hr.employee.left (HMAC signature against PLATFORM_WEBHOOK_SECRET)",
    "platform-sync": "pg_cron and staff (PLATFORM_SYNC_KEY, or an injected server key)",
  };

  const config = read("supabase/config.toml");
  const explicit = new Map<string, boolean>();
  for (const m of config.matchAll(/\[functions\.([a-z0-9-]+)\]\s*\r?\nverify_jwt\s*=\s*(true|false)/g)) explicit.set(m[1]!, m[2] === "true");

  it("exactly these functions are public, no more", () => {
    const open = [...explicit].filter(([, v]) => !v).map(([k]) => k).sort();
    expect(open).toEqual(Object.keys(PUBLIC).sort());
  });

  it("every other function keeps verify_jwt on (an explicit true, or the default when it is not listed) and still checks the caller itself", () => {
    const dirs = readdirSync(join(ROOT, "supabase/functions")).filter((d) => existsSync(join(ROOT, "supabase/functions", d, "index.ts")));
    expect(dirs.length).toBeGreaterThan(15);
    for (const d of dirs.filter((x) => !(x in PUBLIC))) {
      expect(explicit.get(d) ?? true, `${d} must not be public`).toBe(true);
      const code = read(`supabase/functions/${d}/index.ts`);
      expect(/auth\.getUser|getUser\(/.test(code) || /SERVICE_ROLE|serviceRole/.test(code), `${d} checks who is calling`).toBe(true);
    }
  });

  it("the server-to-server public functions check a secret of their own, in constant time", () => {
    expect(read("supabase/functions/platform-schools/index.ts")).toMatch(/PLATFORM_CONSOLE_SECRET[\s\S]*secretsMatch|secretsMatch[\s\S]*PLATFORM_CONSOLE_SECRET/);
    expect(read("supabase/functions/platform-decisions/index.ts")).toMatch(/verifyFigbloomWebhook/);
    expect(read("supabase/functions/platform-events/index.ts")).toMatch(/verifyFigbloomWebhook/);
    expect(read("supabase/functions/_shared/platformWebhook.ts")).toMatch(/secretsMatch/);
    expect(read("supabase/functions/platform-sync/index.ts")).toMatch(/matchesAnyKey/);
  });

  it("the public functions that reach the database limit how often one caller may ask", () => {
    for (const d of ["resolve-login-id", "request-password-reset", "search-schools", "signup-organization"]) {
      expect(read(`supabase/functions/${d}/index.ts`), `${d} rate limits`).toMatch(/withinLimit|rateLimit|note_login_lookup/);
    }
  });
});

describe("the web host sends every page the web app routes to the app (apps/web/vercel.json rewrites)", () => {
  // Vercel only serves a path that is a file or has a rewrite: a path the app routes on the client but that has no rewrite is a
  // Vercel 404 when it is loaded directly, which is exactly how an e-mailed link is opened (found on staging, 4 Dec: the invitation,
  // sign-up and "forgot password" links all answered 404).
  const vercel = JSON.parse(read("apps/web/vercel.json")) as { rewrites?: { source: string; destination: string }[] };
  const toApp = (vercel.rewrites ?? []).filter((r) => r.destination === "/index.html").map((r) => r.source);
  /** Does a rewrite source serve this page address? `:name+` and `:name*` take everything under a prefix (`*` takes the prefix too). */
  const served = (route: string) => toApp.some((source) => {
    const m = /^(.*)\/:[A-Za-z]+([+*])$/.exec(source);
    if (m) return route.startsWith(`${m[1]}/`) || (m[2] === "*" && route === m[1]);
    return source === route;
  });

  it("serves each top-level page of the API build's router", () => {
    const routes = new Set<string>();
    for (const name of readdirSync(join(ROOT, "apps/web/src/api"))) {
      if (!name.endsWith(".tsx") || name.endsWith(".test.tsx")) continue;
      for (const m of read(`apps/web/src/api/${name}`).matchAll(/<Route[^>]*path="(\/[^"]*)"/g)) routes.add(m[1]!);
    }
    // The router is read, not assumed: these must all be among what it found.
    for (const known of ["/signin", "/accept-invite", "/invite", "/forgot-password", "/reset-password", "/signup/verify"]) expect(routes.has(known), `router has ${known}`).toBe(true);
    for (const route of routes) {
      const parts = route.split("/").filter((seg) => seg !== "");
      const dynamic = parts.some((seg) => seg.startsWith(":") || seg === "*");
      const address = dynamic ? `/${parts[0]}/x` : route;
      expect(served(address), `${route} has no rewrite to /index.html in apps/web/vercel.json (a direct load is a 404)`).toBe(true);
    }
  });

  it("serves each page an e-mail from the API links to", () => {
    // The link templates are in accountEmail.ts, which both the Resend and the SES notifier use.
    const notifier = read("apps/api/src/modules/account/accountEmail.ts");
    const links = [...notifier.matchAll(/\$\{linkBaseUrl\}(\/[a-z/-]+)\?/g)].map((m) => m[1]!);
    expect(links).toEqual(expect.arrayContaining(["/accept-invite", "/reset-password", "/signup/verify"]));
    for (const link of new Set(links)) expect(served(link), `${link} (linked from an e-mail) has no rewrite`).toBe(true);
  });
});

describe("the web host's security headers (apps/web/vercel.json)", () => {
  const vercel = JSON.parse(read("apps/web/vercel.json")) as { headers?: { source: string; headers: { key: string; value: string }[] }[] };
  const everyPage = (vercel.headers ?? []).filter((h) => ["/(.*)", "/:path*", "/(.*)/", "/:path(.*)"].includes(h.source));
  const keys = new Set(everyPage.flatMap((h) => h.headers.map((x) => x.key.toLowerCase())));
  const csp = everyPage.flatMap((h) => h.headers).find((x) => x.key.toLowerCase() === "content-security-policy")?.value ?? "";

  it("every page is sent with HSTS, nosniff, a referrer policy and frame protection (FIG-1901)", () => {
    expect(keys.has("strict-transport-security")).toBe(true);
    expect(keys.has("x-content-type-options")).toBe(true);
    expect(keys.has("referrer-policy")).toBe(true);
    expect(keys.has("x-frame-options") || /frame-ancestors/.test(csp)).toBe(true);
  });

  it("QA14-HEADERS FIG-1459: every page is sent with a Content-Security-Policy", () => {
    expect(keys.has("content-security-policy")).toBe(true);
    const directives = new Map(
      csp.split(";").map((d) => d.trim()).filter(Boolean).map((d) => {
        const [name, ...rest] = d.split(/\s+/);
        return [name!.toLowerCase(), rest.join(" ")];
      }),
    );
    const connectSrc = directives.get("connect-src") ?? "";
    expect(connectSrc).toContain("https://sms-api.figbloom.org");
    // The staging web app (a Vercel project built from this same file) calls the staging API.
    expect(connectSrc).toContain("https://sms-api-staging.figbloom.org");
    // The private files bucket of each stage, by its exact regional address (the browser PUTs and GETs signed links there).
    for (const account of ["304550796505", "374254524440"]) {
      const bucket = `https://figbloom-schools-api-files-${account}-eu-west-1.s3.eu-west-1.amazonaws.com`;
      for (const name of ["connect-src", "img-src", "media-src"]) expect(directives.get(name) ?? "").toContain(bucket);
    }
    // ...and never a wildcard over every bucket in the region.
    expect(csp).not.toMatch(/\*\.s3[.\w-]*amazonaws\.com/);
    expect(connectSrc).toContain("https://*.supabase.co");
    expect(connectSrc).toContain("wss://*.supabase.co");
    expect(connectSrc).toContain("https://*.livekit.cloud");
    expect(connectSrc).toContain("wss://*.livekit.cloud");
    const scriptSrc = directives.get("script-src") ?? "";
    // Google Maps loads its main script from maps.gstatic.com and its tiles from *.googleapis.com.
    expect(scriptSrc).toContain("https://*.gstatic.com");
    expect(scriptSrc).toContain("https://*.googleapis.com");
    expect(directives.get("img-src") ?? "").toContain("https://*.googleapis.com");
    expect(scriptSrc).not.toContain("'unsafe-inline'");
    expect(scriptSrc).not.toContain("'unsafe-eval'");
    expect(directives.get("object-src")).toBe("'none'");
    expect(directives.get("frame-ancestors")).toBe("'none'");
  });

  it("the header rules that do exist are valid (security, caching and noindex only, nothing that weakens a page)", () => {
    const allowed = [
      "x-robots-tag",
      "cache-control",
      "strict-transport-security",
      "x-frame-options",
      "x-content-type-options",
      "referrer-policy",
      "content-security-policy",
    ];
    for (const h of vercel.headers ?? []) for (const x of h.headers) {
      expect(allowed, `${h.source}: ${x.key}`).toContain(x.key.toLowerCase());
    }
  });
});

describe("the GitHub workflows", () => {
  const WORKFLOWS = [".github/workflows/ci.yml", ".github/workflows/mobile-release-build.yml"];
  const installs = (file: string) => read(file).split(/\r?\n/).filter((l) => /^\s*-?\s*(run:\s*)?npm (ci|install)\b/.test(l) || /\brun:\s*npm (ci|install)\b/.test(l));

  it("every third-party action is pinned to a commit, not a movable tag", () => {
    for (const f of WORKFLOWS) for (const l of read(f).split(/\r?\n/).filter((x) => /^\s*-?\s*uses:/.test(x))) {
      expect(l, `${f}: ${l.trim()}`).toMatch(/uses:\s*[\w./-]+@[0-9a-f]{40}\b/);
    }
  });

  it("each workflow limits what its token can do, and none runs untrusted pull-request code with secrets (no pull_request_target)", () => {
    for (const f of WORKFLOWS) {
      const text = read(f);
      expect(text, f).toMatch(/^permissions:\s*\r?\n\s+contents:\s*read/m);
      expect(text, f).not.toMatch(/pull_request_target/);
    }
  });

  it("both run the security scan before anything is installed", () => {
    for (const f of WORKFLOWS) {
      const text = read(f);
      expect(text.indexOf("scripts/security-scan.sh"), `${f} runs the scan`).toBeGreaterThan(-1);
      expect(text.indexOf("scripts/security-scan.sh"), `${f}: scan before install`).toBeLessThan(text.indexOf("npm ci"));
    }
  });

  it("the CI workflow installs with --ignore-scripts, so no dependency runs code at install time", () => {
    const lines = installs(WORKFLOWS[0]!);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain("--ignore-scripts");
  });

  // The release job installs, then writes the signing keystore and its passwords and builds the app people install. An install script
  // from a hijacked package runs on that machine first.
  it("QA14-RELEASE-INSTALL FIG-1458: the mobile release workflow installs with --ignore-scripts too", () => {
    const lines = installs(WORKFLOWS[1]!);
    expect(lines.length).toBeGreaterThan(0);
    for (const l of lines) expect(l).toContain("--ignore-scripts");
  });
});

describe("the phone apps' dependencies", () => {
  const major = (v: string) => Number(/(\d+)/.exec(v)?.[1]);
  for (const app of ["apps/mobile"]) {
    // native-stack was on 5.0.5, a React Navigation 5 package, beside navigation 7: this was marked as a known failure until the React Native
    // upgrade (FIG-1903) moved it to 7. It is an ordinary test now, so the two cannot drift apart again.
    it(`QA14-NAV-PIN FIG-1463: ${app} uses the same major version of @react-navigation/native-stack as of @react-navigation/native`, () => {
      const deps = (JSON.parse(read(`${app}/package.json`)) as { dependencies: Record<string, string> }).dependencies;
      expect(major(deps["@react-navigation/native-stack"]!)).toBe(major(deps["@react-navigation/native"]!));
    });
  }
});

describe("the git history", () => {
  it("no signing key, keystore (other than Android's public debug one), env file or service-account file was ever committed", () => {
    let names: string[];
    try {
      names = execFileSync("git", ["log", "--all", "--name-only", "--pretty=format:", "--", "*.jks", "*.keystore", "*.p12", "*.pfx", "*key.properties", "*.pem", ".env", ".env.local", ".env.production", "apps/*/.env", "service-account*.json", "*serviceAccount*.json", "firebase-adminsdk*"], { cwd: ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 })
        .split("\n").map((s) => s.trim()).filter(Boolean);
    } catch { return; } // no git, or a shallow clone without history
    const unexpected = [...new Set(names)].filter((n) => !/(^|\/)debug\.keystore$/.test(n));
    expect(unexpected.map((n) => relative("", n))).toEqual([]);
  });
});

describe("the API session token (FIG-2015 to FIG-2018: three screens sent every call signed out)", () => {
  // The web keeps the session as JSON under ONE key (apps/web/src/lib/apiTokenStore.ts) and the shared client reads it from there.
  // Three screens once read "figbloom_api_token" / "api_token" from localStorage instead; nothing writes those, so no Authorization
  // header went out and the API answered 401 to the bank page, the invoice sender and the teacher reports.
  it("is never read from a localStorage key of a screen's own", () => {
    const offenders = clientFiles().flatMap((rel) =>
      codeLines(rel).filter(({ text }) => /["'`](figbloom_api_token|api_token)["'`]/.test(text)).map(({ n }) => `${rel}:${n}`));
    expect(offenders).toEqual([]);
  });

  it("is put in an Authorization header only by the shared client, not by a web screen or component", () => {
    const offenders = [...sourceFiles("apps/web/src/screens"), ...sourceFiles("apps/web/src/components")].flatMap((rel) =>
      codeLines(rel).filter(({ text }) => /\bBearer\b/.test(text)).map(({ n }) => `${rel}:${n}`));
    expect(offenders).toEqual([]);
  });
});
