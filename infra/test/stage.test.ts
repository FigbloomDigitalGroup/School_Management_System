// What must stay true of the stages: production is untouched by staging's existence, and staging cannot be mistaken for it.
// Run: npm test (in infra/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Template } from "aws-cdk-lib/assertions";
import { DataStack } from "../lib/data-stack.js";
import { ServiceStack } from "../lib/service-stack.js";
import { settings, settingsFor } from "../lib/settings.js";

const root = fileURLToPath(new URL("../", import.meta.url));
const CERT = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000";
const ORIGIN = "https://schools-staging.example.org";

function stacksFor(config: ReturnType<typeof settingsFor>) {
  const env = { account: "111111111111", region: config.region };
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
  const data = new DataStack(app, "Data", { env, config, terminationProtection: config.database.deletionProtection });
  const service = new ServiceStack(app, "Service", { env, config, data, certificateArn: CERT, repoRoot: fileURLToPath(new URL("../../", import.meta.url)) });
  return { data: Template.fromStack(data), service: Template.fromStack(service) };
}
const staging = settingsFor("staging", [ORIGIN]);
const stg = stacksFor(staging);
const imports = (t: Template) => [...new Set(JSON.stringify(t.toJSON()).match(/"Fn::ImportValue":"[^"]+"/g) ?? [])].map((s) => s.slice('"Fn::ImportValue":"'.length, -1));

test("production keeps the values it has always had", () => {
  assert.equal(settings.stage, "prod");
  assert.equal(settings.account, "304550796505");
  assert.deepEqual(settings.stacks, { data: "SchoolsApiData-prod", service: "SchoolsApi-prod" });
  assert.equal(settings.apiDomain, "sms-api.figbloom.org");
  assert.deepEqual(settings.webOrigins, ["https://schoolmanagement.figbloom.org"]);
  assert.equal(settings.platform.listenerRulePriority, 300);
  assert.equal(settings.database.instanceIdentifier, "figbloom-schools-api-prod");
  assert.equal(settings.database.deletionProtection, true);
  assert.equal(settings.api.desiredCount, 2);
});

test("staging plugs into staging's shared network and load balancer and nothing of production's", () => {
  for (const t of [stg.data, stg.service]) {
    // The service stack also imports the data stack's own outputs; only the shared platform's names are checked here.
    for (const name of imports(t).filter((n) => /^(Network|Edge)-/.test(n))) assert.match(name, /^(Network|Edge)-staging:/, name);
  }
  assert.ok(imports(stg.service).some((n) => n.startsWith("Edge-staging:")));
  const text = JSON.stringify([stg.data.toJSON(), stg.service.toJSON()]);
  assert.doesNotMatch(text, /(Network|Edge)-prod|sms-api\.figbloom\.org|schoolmanagement\.figbloom\.org|10\.20\./);
  assert.doesNotMatch(text, /figbloom-schools-api-prod|SchoolsApi(Data)?-prod/);
});

test("staging has its own address, rule priority, names and a smaller, removable database", () => {
  stg.service.hasResourceProperties("AWS::ElasticLoadBalancingV2::ListenerRule", { Priority: 500 });
  // In use on the staging listener on 2026-12-04: 100, 101, 200, 201, 300, 301, 400, 410.
  assert.ok(![100, 101, 200, 201, 300, 301, 400, 410].includes(staging.platform.listenerRulePriority));
  assert.equal(staging.apiDomain, "sms-api-staging.figbloom.org");
  stg.service.hasResourceProperties("AWS::ECS::Cluster", { ClusterName: "figbloom-schools-api-staging" });
  stg.data.hasResourceProperties("AWS::RDS::DBInstance", {
    DBInstanceIdentifier: "figbloom-schools-api-staging",
    DBInstanceClass: "db.t4g.micro",
    DeletionProtection: false,
    StorageEncrypted: true,
    PubliclyAccessible: false,
  });
  stg.service.resourceCountIs("AWS::ECS::Service", 2);
  stg.service.hasResourceProperties("AWS::ECS::Service", { ServiceName: "api", DesiredCount: 1 });
});

test("staging runs the API in its strict staging mode, allowed from and linking to the web address it was given", () => {
  const defs = stg.service.findResources("AWS::ECS::TaskDefinition", { Properties: { Family: "figbloom-schools-api" } });
  const api = (Object.values(defs)[0]!.Properties.ContainerDefinitions as { Name: string; Environment: { Name: string; Value: unknown }[] }[]).find((c) => c.Name === "api")!;
  const env = (name: string) => api.Environment.find((e) => e.Name === name)?.Value;
  assert.equal(env("APP_ENV"), "staging");
  assert.equal(env("MFA_ENFORCEMENT"), "optional");
  assert.equal(env("CORS_ALLOWED_ORIGINS"), ORIGIN);
  assert.equal(env("ACCOUNT_LINK_BASE_URL"), ORIGIN);
  assert.equal(env("API_TRUST_PROXY_CIDRS"), "10.10.0.0/16");
});

test("staging's files bucket is its own (named for its account), kept on teardown, and allowed from staging's web address only", () => {
  stg.data.resourceCountIs("AWS::S3::Bucket", 1);
  const [bucket] = Object.values(stg.data.findResources("AWS::S3::Bucket"));
  // The tests' account is 111111111111; the real one's number makes the name differ from production's.
  assert.equal(bucket!.Properties.BucketName, "figbloom-schools-api-files-111111111111-eu-west-1");
  assert.equal(bucket!.DeletionPolicy, "Retain");
  const rules = bucket!.Properties.CorsConfiguration.CorsRules as { AllowedOrigins: string[] }[];
  assert.deepEqual(rules[0]!.AllowedOrigins, [ORIGIN]);
});

test("staging needs a web address, and only an https origin", () => {
  assert.throws(() => settingsFor("staging"), /No web origin for staging/);
  assert.throws(() => settingsFor("staging", ["http://schools-staging.example.org"]), /https origin/);
  assert.throws(() => settingsFor("staging", ["https://schools-staging.example.org/app"]), /https origin/);
  assert.deepEqual(settingsFor("staging", ["https://a.example.org", "https://b.example.org"]).webOrigins, ["https://a.example.org", "https://b.example.org"]);
  // Production still needs none: it has its own.
  assert.deepEqual(settingsFor("prod").webOrigins, settings.webOrigins);
});

test("staging can be deployed without a certificate: the host rule is created, the certificate is not attached", () => {
  const env = { account: "111111111111", region: staging.region };
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
  const data = new DataStack(app, "Data", { env, config: staging, terminationProtection: false });
  const service = new ServiceStack(app, "Service", { env, config: staging, data, repoRoot: fileURLToPath(new URL("../../", import.meta.url)) });
  const t = Template.fromStack(service);
  t.resourceCountIs("AWS::ElasticLoadBalancingV2::ListenerCertificate", 0);
  t.hasResourceProperties("AWS::ElasticLoadBalancingV2::ListenerRule", { Priority: 500 });
  // With the certificate it is attached, as before.
  stg.service.resourceCountIs("AWS::ElasticLoadBalancingV2::ListenerCertificate", 1);
});

test("the scripts name the same addresses and profiles as the settings", () => {
  const cdkSh = readFileSync(join(root, "scripts/cdk.sh"), "utf8");
  assert.ok(cdkSh.includes(`DOMAIN=${settings.apiDomain}`), "prod domain in cdk.sh");
  assert.ok(cdkSh.includes(`DOMAIN=${staging.apiDomain}`), "staging domain in cdk.sh");
  assert.ok(cdkSh.includes("figbloom-staging") && cdkSh.includes("figbloom-prod"));
  // NO_CERT=1 passes the context the entry point reads, and only for staging.
  assert.ok(cdkSh.includes("-c skipCertificate=true") && cdkSh.includes('"$STAGE" = "staging"'));
});

// The entry point itself: a stage lives in one AWS account and the wrong credentials are refused before anything is built.
function runEntry(stage: string, account: string, extra: Record<string, string | undefined> = {}) {
  const context = JSON.stringify({ stage, webOrigin: ORIGIN, certificateArn: CERT, ...extra });
  return spawnSync(process.execPath, ["--import", "tsx", "bin/figbloom-api.ts"], {
    cwd: root,
    encoding: "utf8",
    env: { ...process.env, CDK_CONTEXT_JSON: context, CDK_DEFAULT_ACCOUNT: account, CDK_OUTDIR: mkdtempSync(join(tmpdir(), "figbloom-entry-")) },
  });
}

test("the entry point refuses a stage's stacks in the other stage's account", () => {
  const wrong = runEntry("staging", settings.account);
  assert.notEqual(wrong.status, 0);
  assert.match(wrong.stderr, /belongs to AWS account 374254524440/);
  const wrongProd = runEntry("prod", staging.account);
  assert.notEqual(wrongProd.status, 0);
  assert.match(wrongProd.stderr, /belongs to AWS account 304550796505/);
});

test("the entry point allows skipping the certificate for staging only, and not together with one", () => {
  const noCert = { certificateArn: undefined, skipCertificate: "true" };
  assert.equal(runEntry("staging", staging.account, noCert).status, 0);
  const prod = runEntry("prod", settings.account, noCert);
  assert.notEqual(prod.status, 0);
  assert.match(prod.stderr, /staging rehearsal only/);
  const both = runEntry("staging", staging.account, { skipCertificate: "true" });
  assert.notEqual(both.status, 0);
  assert.match(both.stderr, /not both/);
  // Neither a certificate nor the flag: still refused, as before.
  const neither = runEntry("staging", staging.account, { certificateArn: undefined });
  assert.notEqual(neither.status, 0);
  assert.match(neither.stderr, /No certificate/);
});

test("the entry point accepts each stage in its own account, and refuses an unknown stage", () => {
  assert.equal(runEntry("staging", staging.account).status, 0);
  assert.equal(runEntry("prod", settings.account).status, 0);
  const unknown = runEntry("qa", settings.account);
  assert.notEqual(unknown.status, 0);
  assert.match(unknown.stderr, /Unknown stage "qa"/);
});

test("staging's bucket is not scanned by GuardDuty, so it has no scan gate (every download would be refused)", () => {
  const policies = Object.values(stg.data.findResources("AWS::S3::BucketPolicy"));
  assert.ok(!JSON.stringify(policies).includes("GuardDutyMalwareScanStatus"));
});
