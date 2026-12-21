// What must stay true of the web app's AWS hosting (lib/web-stack.ts, lib/web-headers.ts): what the site is allowed to do and what a path
// becomes. Run: npm test (in infra/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { settings, settingsFor } from "../lib/settings.js";
import {
  CACHE_CONTROL, NOINDEX_PATTERNS, STATIC_ALIASES, contentSecurityPolicy, filesOrigin, spaRewriteFunctionCode, webDomainOf,
} from "../lib/web-headers.js";
import { WebStack, webStackName } from "../lib/web-stack.js";

const infraRoot = fileURLToPath(new URL("../", import.meta.url));
const repoRoot = fileURLToPath(new URL("../../", import.meta.url));
const CERT = "arn:aws:acm:us-east-1:111111111111:certificate/00000000-0000-0000-0000-000000000000";
const ORIGIN = "https://schools-staging.example.org";
const read = (path: string) => readFileSync(join(repoRoot, path), "utf8");

function distWith(files: string[]): string {
  const dir = mkdtempSync(join(tmpdir(), "figbloom-web-dist-"));
  for (const f of files) {
    mkdirSync(join(dir, f, ".."), { recursive: true });
    writeFileSync(join(dir, f), "x");
  }
  return dir;
}
function webTemplate(config = settings, distDir?: string) {
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
  const stack = new WebStack(app, webStackName(config), { env: { account: config.account, region: config.region }, config, certificateArn: CERT, distDir });
  return { stack, template: Template.fromStack(stack) };
}
const prod = webTemplate();

const directivesOf = (csp: string) => new Map(csp.split(";").map((d) => d.trim()).filter(Boolean).map((d) => { const [name, ...sources] = d.split(/\s+/); return [name!, sources] as const; }));

/** CloudFront's path pattern: `*` is any run of characters, `?` one character. */
const matches = (pattern: string, path: string) => new RegExp(`^${pattern.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")}$`).test(path);
const rewritten = (uri: string): string => (new Function(`${spaRewriteFunctionCode()}; return handler;`)() as (e: unknown) => { uri: string })({ request: { uri } }).uri;

test("production's web address is the one the API allows and links to", () => {
  assert.equal(webDomainOf(settings), "schoolmanagement.figbloom.org");
  assert.equal(webStackName(settings), "SchoolsWeb-prod");
  assert.equal(webStackName(settingsFor("staging", [ORIGIN])), "SchoolsWeb-staging");
  assert.equal(webDomainOf(settingsFor("staging", [ORIGIN])), "schools-staging.example.org");
});

test("the bucket is private and only the distribution can read it", () => {
  const t = prod.template;
  t.hasResourceProperties("AWS::S3::Bucket", {
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    BucketEncryption: Match.anyValue(),
  });
  assert.equal(Object.keys(t.findResources("AWS::S3::Bucket")).length, 1);
  const bucket = Object.values(t.findResources("AWS::S3::Bucket"))[0]!;
  assert.equal(bucket.Properties.WebsiteConfiguration, undefined, "no website endpoint");
  assert.equal(bucket.DeletionPolicy, "Retain", "production's bucket is kept on deletion");
  const policy = JSON.stringify(Object.values(t.findResources("AWS::S3::BucketPolicy"))[0]);
  assert.match(policy, /aws:SecureTransport/);
  assert.match(policy, /cloudfront\.amazonaws\.com/);
  assert.match(policy, /AWS:SourceArn/);
  t.resourceCountIs("AWS::CloudFront::OriginAccessControl", 1);
});

test("the distribution answers at the web address with TLS 1.2 and HTTPS only", () => {
  const t = prod.template;
  t.hasResourceProperties("AWS::CloudFront::Distribution", {
    DistributionConfig: Match.objectLike({
      Aliases: ["schoolmanagement.figbloom.org"],
      ViewerCertificate: Match.objectLike({ AcmCertificateArn: CERT, MinimumProtocolVersion: "TLSv1.2_2021", SslSupportMethod: "sni-only" }),
      DefaultRootObject: "index.html",
      DefaultCacheBehavior: Match.objectLike({ ViewerProtocolPolicy: "redirect-to-https", AllowedMethods: ["GET", "HEAD"], Compress: true }),
    }),
  });
  const config = Object.values(t.findResources("AWS::CloudFront::Distribution"))[0]!.Properties.DistributionConfig;
  for (const behavior of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) assert.equal(behavior.ViewerProtocolPolicy, "redirect-to-https");
  // A missing file is a 404 that shows the app's not-found page, never a 403 from S3 or the app's page with a 200.
  assert.deepEqual(
    config.CustomErrorResponses.map((e: { ErrorCode: number; ResponseCode: number; ResponsePagePath: string }) => [e.ErrorCode, e.ResponseCode, e.ResponsePagePath]),
    [[403, 404, "/404.html"], [404, 404, "/404.html"]],
  );
});

test("every response carries the security headers, and the pages nobody should find also say noindex", () => {
  const t = prod.template;
  const policies = t.findResources("AWS::CloudFront::ResponseHeadersPolicy");
  assert.equal(Object.keys(policies).length, 2);
  const config = Object.values(t.findResources("AWS::CloudFront::Distribution"))[0]!.Properties.DistributionConfig;
  const policyOf = (behavior: { ResponseHeadersPolicyId: { Ref: string } }) => policies[behavior.ResponseHeadersPolicyId.Ref]!.Properties.ResponseHeadersPolicyConfig;
  const headersOf = (c: { CustomHeadersConfig?: { Items: { Header: string; Value: string }[] } }) => Object.fromEntries((c.CustomHeadersConfig?.Items ?? []).map((i) => [i.Header, i.Value]));
  for (const behavior of [config.DefaultCacheBehavior, ...config.CacheBehaviors]) {
    const c = policyOf(behavior);
    assert.equal(c.SecurityHeadersConfig.StrictTransportSecurity.AccessControlMaxAgeSec, 63072000);
    assert.equal(c.SecurityHeadersConfig.StrictTransportSecurity.IncludeSubdomains, true);
    assert.equal(c.SecurityHeadersConfig.StrictTransportSecurity.Preload, true);
    assert.equal(c.SecurityHeadersConfig.FrameOptions.FrameOption, "DENY");
    assert.equal(c.SecurityHeadersConfig.ContentTypeOptions.Override, true);
    assert.equal(c.SecurityHeadersConfig.ReferrerPolicy.ReferrerPolicy, "strict-origin-when-cross-origin");
    assert.equal(c.SecurityHeadersConfig.ContentSecurityPolicy.ContentSecurityPolicy, contentSecurityPolicy(settings, settings.account));
    assert.equal(headersOf(c)["Supports-Loading-Mode"], "credentialed-prerender");
  }
  assert.equal(headersOf(policyOf(config.DefaultCacheBehavior))["X-Robots-Tag"], undefined, "the landing page and the policy pages are meant to be found");
  const noindexed = config.CacheBehaviors.filter((b: { PathPattern: string }) => NOINDEX_PATTERNS.includes(b.PathPattern));
  assert.deepEqual(noindexed.map((b: { PathPattern: string }) => b.PathPattern).sort(), [...NOINDEX_PATTERNS].sort());
  for (const b of noindexed) assert.equal(headersOf(policyOf(b))["X-Robots-Tag"], "noindex, nofollow", b.PathPattern);
});

test("the Content-Security-Policy lets the page reach its own API, files and Google Maps, and nothing that weakens it; it fits CloudFront's limit", () => {
  const csp = contentSecurityPolicy(settings, settings.account);
  const ours = directivesOf(csp);
  assert.ok(ours.get("connect-src")!.includes("https://sms-api.figbloom.org"));
  // The private files bucket, by its exact regional address (the browser PUTs and GETs signed links there), and never a wildcard over every bucket.
  for (const name of ["connect-src", "img-src", "media-src"]) assert.ok(ours.get(name)!.includes(filesOrigin(settings, settings.account)), `${name} has the files bucket`);
  assert.ok(!/\*\.s3[.\w-]*amazonaws\.com/.test(csp), "no wildcard over every bucket in the region");
  // Google Maps loads its main script from maps.gstatic.com and its tiles from *.googleapis.com; the Figbloom bar loads its script from erp.figbloom.org.
  assert.ok(ours.get("script-src")!.includes("https://*.gstatic.com") && ours.get("script-src")!.includes("https://*.googleapis.com"));
  assert.ok(ours.get("script-src")!.includes("https://erp.figbloom.org"));
  assert.ok(ours.get("img-src")!.includes("https://*.googleapis.com"));
  assert.ok(!ours.get("script-src")!.includes("'unsafe-inline'") && !ours.get("script-src")!.includes("'unsafe-eval'"));
  assert.deepEqual(ours.get("object-src"), ["'none'"]);
  assert.deepEqual(ours.get("frame-ancestors"), ["'none'"]);
  assert.ok(!csp.includes("unsafe-eval"));
  assert.ok(!/supabase\.co|livekit\.cloud/.test(csp), "the Supabase and LiveKit hosts are gone");
  // CloudFront refuses a header value over 1,783 characters (docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/cloudfront-limits.html).
  assert.ok(contentSecurityPolicy(settings, settings.account).length <= 1783, `${contentSecurityPolicy(settings, settings.account).length} characters`);
  assert.ok(contentSecurityPolicy(settingsFor("staging", [ORIGIN]), "374254524440").length <= 1783);
});

test("each stage's page can reach its own API and files and not the other stage's", () => {
  const stagingCsp = contentSecurityPolicy(settingsFor("staging", [ORIGIN]), "374254524440");
  assert.ok(stagingCsp.includes("https://sms-api-staging.figbloom.org"));
  assert.ok(stagingCsp.includes("figbloom-schools-api-files-374254524440-eu-west-1.s3.eu-west-1.amazonaws.com"));
  assert.ok(!stagingCsp.includes("https://sms-api.figbloom.org"));
  assert.ok(!stagingCsp.includes("304550796505"));
  const prodCsp = contentSecurityPolicy(settings, "304550796505");
  assert.ok(!prodCsp.includes("sms-api-staging") && !prodCsp.includes("374254524440"));
});

test("a path with no file extension is the app, a file is itself, and the short policy addresses are kept", () => {
  for (const uri of ["/", "/signin", "/accept-invite", "/s/alliance/admin/report-cards", "/org/x/y", "/platform/schools", "/auth/figbloom/callback"]) assert.equal(rewritten(uri), "/index.html", uri);
  for (const uri of ["/assets/index-1a2b3c.js", "/assets/x.css", "/privacy.html", "/delete-account.html", "/robots.txt", "/sitemap.xml", "/404.html", "/images/a.png"]) assert.equal(rewritten(uri), uri, uri);
  for (const [short, file] of Object.entries(STATIC_ALIASES)) assert.equal(rewritten(short), file);
  // Every alias names a file the web build really has.
  const publicFiles = new Set(readdirSync(join(repoRoot, "apps/web/public")));
  for (const file of Object.values(STATIC_ALIASES)) assert.ok(publicFiles.has(file.slice(1)), `${file} is in apps/web/public`);
});

test("every page an e-mail from the API links to loads the app", () => {
  // The link templates are in accountEmail.ts, which both the Resend and the SES notifier use.
  const links = [...read("apps/api/src/modules/account/accountEmail.ts").matchAll(/\$\{linkBaseUrl\}(\/[a-z/-]+)\?/g)].map((m) => m[1]!);
  for (const link of ["/accept-invite", "/reset-password", "/signup/verify"]) assert.ok(links.includes(link), `the e-mails link to ${link}`);
  for (const link of new Set(links)) assert.equal(rewritten(link), "/index.html", link);
});

test("every page the web app routes on the client loads the app, and the sign-in and signed-in pages are not indexed", () => {
  const routes = new Set<string>();
  for (const name of readdirSync(join(repoRoot, "apps/web/src/api"))) {
    if (!name.endsWith(".tsx") || name.endsWith(".test.tsx")) continue;
    for (const m of read(`apps/web/src/api/${name}`).matchAll(/<Route[^>]*path="(\/[^"]*)"/g)) routes.add(m[1]!);
  }
  assert.ok(routes.size > 10 && routes.has("/auth/figbloom/callback") && routes.has("/auth/figbloom/signed-out"), "the router was read");
  for (const route of routes) {
    const parts = route.split("/").filter(Boolean);
    const address = parts.some((p) => p.startsWith(":") || p === "*") ? `/${parts[0]}/x` : route;
    assert.equal(rewritten(address), "/index.html", route);
  }
  // The pages an e-mailed or returned-to link opens (they carry a one-time token), and the sign-in and signed-in pages.
  for (const path of ["/signin", "/signup", "/signup/verify", "/org-picker", "/reset-password", "/forgot-password", "/accept-invite", "/invite", "/hr/launch", "/auth/figbloom/callback", "/auth/figbloom/signed-out", "/platform/x", "/s/alliance/admin", "/org/x/y"]) {
    assert.ok(NOINDEX_PATTERNS.some((p) => matches(p, path)), `${path} is noindex`);
  }
  // ...and the ones meant to be found are not.
  for (const path of ["/", "/privacy", "/privacy.html", "/delete-account.html", "/robots.txt", "/assets/index-1a2b3c.js"]) {
    assert.ok(!NOINDEX_PATTERNS.some((p) => matches(p, path)), `${path} is not noindex`);
  }
  // CloudFront takes at most 25 behaviours (cache behaviours per distribution): the noindex list plus the three file folders.
  assert.ok(NOINDEX_PATTERNS.length + 3 <= 25);
});

test("hashed assets are cached for good, the pages are not, and nothing is pruned", () => {
  assert.equal(Object.keys(prod.template.findResources("Custom::CDKBucketDeployment")).length, 0, "no upload without a build");
  const { template } = webTemplate(settings, distWith(["index.html", "assets/index-1a2b3c.js", "images/a.png", "portals/p.png", "privacy.html"]));
  const deployments = Object.values(template.findResources("Custom::CDKBucketDeployment")).map((r) => r.Properties);
  assert.equal(deployments.length, 3);
  const by = (include: string) => deployments.find((d) => JSON.stringify(d.Include ?? []).includes(include))!;
  assert.deepEqual(by("assets/*").SystemMetadata, { "cache-control": CACHE_CONTROL.immutable });
  assert.deepEqual(by("images/*").SystemMetadata, { "cache-control": CACHE_CONTROL.images });
  const pages = deployments.find((d) => d.DistributionId !== undefined)!;
  assert.deepEqual(pages.SystemMetadata, { "cache-control": CACHE_CONTROL.pages });
  assert.deepEqual(pages.DistributionPaths, ["/*"]);
  assert.deepEqual(pages.Exclude, ["assets/*", "images/*", "portals/*"]);
  for (const d of deployments) assert.equal(d.Prune, false);
  // The files go first, the pages (and the clearing of CloudFront's copies) last.
  const all = template.findResources("Custom::CDKBucketDeployment");
  const pagesEntry = Object.entries(all).find(([, r]) => r.Properties.DistributionId !== undefined)!;
  for (const [id] of Object.entries(all).filter(([id]) => id !== pagesEntry[0])) assert.ok(pagesEntry[1].DependsOn.includes(id), `the pages wait for ${id}`);
});

test("the scripts name the same web addresses as the settings", () => {
  const cdkSh = readFileSync(join(infraRoot, "scripts/cdk.sh"), "utf8");
  assert.ok(cdkSh.includes(`WEB_DOMAIN=${webDomainOf(settings)}`), "prod web address in cdk.sh");
  assert.ok(cdkSh.includes("--region us-east-1"), "the web certificate is looked up in us-east-1");
  assert.ok(cdkSh.includes("VITE_BACKEND=api"), "the site is built for the API");
  assert.ok(cdkSh.includes(`SchoolsWeb-$STAGE`) && webStackName(settings) === "SchoolsWeb-prod");
});

test("plain diff and deploy target only the API stacks so web upload helpers are preserved", () => {
  const cdkSh = readFileSync(join(infraRoot, "scripts/cdk.sh"), "utf8");
  const deployBlock = cdkSh.match(/\n {2}deploy\)([\s\S]*?)\n {2}diff\)/)?.[1] ?? "";
  const diffBlock = cdkSh.match(/\n {2}diff\)([\s\S]*?)\n {2}\*\)/)?.[1] ?? "";
  assert.ok(deployBlock && diffBlock, "deploy and diff branches exist");
  assert.match(deployBlock, /exec npx cdk deploy "SchoolsApiData-\$STAGE" "SchoolsApi-\$STAGE"/);
  assert.match(diffBlock, /exec npx cdk diff "SchoolsApiData-\$STAGE" "SchoolsApi-\$STAGE"/);
  assert.doesNotMatch(deployBlock, /--all/);
  assert.doesNotMatch(diffBlock, /--all/);
  assert.match(cdkSh, /web-diff\)/);
  assert.match(cdkSh, /web-deploy\)/);
  assert.match(cdkSh, /web-release\)/);
});

// The entry point: the web stack is added only when its certificate is given, and an upload needs a build.
function runEntry(extra: Record<string, string>) {
  const outdir = mkdtempSync(join(tmpdir(), "figbloom-entry-"));
  const context = JSON.stringify({ certificateArn: "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000", ...extra });
  const run = spawnSync(process.execPath, ["--import", "tsx", "bin/figbloom-api.ts"], {
    cwd: infraRoot,
    encoding: "utf8",
    env: { ...process.env, CDK_CONTEXT_JSON: context, CDK_DEFAULT_ACCOUNT: settings.account, CDK_OUTDIR: outdir },
  });
  const stacks = run.status === 0 ? Object.keys(JSON.parse(readFileSync(join(outdir, "manifest.json"), "utf8")).artifacts).filter((k) => !k.endsWith(".assets") && k !== "Tree") : [];
  return { run, stacks };
}

test("the entry point adds the web stack only when it has the web certificate, and refuses an upload without a build", () => {
  const without = runEntry({});
  assert.equal(without.run.status, 0, without.run.stderr);
  assert.ok(!without.stacks.includes("SchoolsWeb-prod"), "the API's stacks deploy as they always did");
  const infraOnly = runEntry({ webCertificateArn: CERT });
  assert.equal(infraOnly.run.status, 0, infraOnly.run.stderr);
  assert.ok(infraOnly.stacks.includes("SchoolsWeb-prod"));
  assert.ok(infraOnly.stacks.includes("SchoolsApi-prod") && infraOnly.stacks.includes("SchoolsApiData-prod"));
  const noCert = runEntry({ webDist: distWith(["index.html"]) });
  assert.notEqual(noCert.run.status, 0);
  assert.match(noCert.run.stderr, /webDist needs -c webCertificateArn/);
  const noBuild = runEntry({ webCertificateArn: CERT, webDist: mkdtempSync(join(tmpdir(), "figbloom-empty-")) });
  assert.notEqual(noBuild.run.status, 0);
  assert.match(noBuild.run.stderr, /No index\.html/);
  const full = runEntry({ webCertificateArn: CERT, webDist: distWith(["index.html", "assets/a.js"]) });
  assert.equal(full.run.status, 0, full.run.stderr);
});
