// What must stay true of the production stacks. Run: npm test (in infra/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { DataStack } from "../lib/data-stack.js";
import { ServiceStack } from "../lib/service-stack.js";
import { settings } from "../lib/settings.js";

const env = { account: "111111111111", region: settings.region };
const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
const data = new DataStack(app, "Data", { env, terminationProtection: true });
const service = new ServiceStack(app, "Service", {
  env,
  data,
  certificateArn: "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000",
  repoRoot: fileURLToPath(new URL("../../", import.meta.url)),
});
const dataT = Template.fromStack(data);
const serviceT = Template.fromStack(service);
const both = [dataT, serviceT];

type ContainerDef = { Name: string; Secrets?: { Name: string }[]; Environment?: { Name: string; Value: unknown }[]; DependsOn?: unknown[]; Essential?: boolean; Command?: string[] };
function containers(family: string): ContainerDef[] {
  const defs = serviceT.findResources("AWS::ECS::TaskDefinition", { Properties: { Family: family } });
  const [def] = Object.values(defs);
  assert.ok(def, `task definition ${family}`);
  return def.Properties.ContainerDefinitions as ContainerDef[];
}
const API = `figbloom-${settings.component}`;
const WORKER = `figbloom-${settings.component}-worker`;
const secretNames = (c: ContainerDef) => (c.Secrets ?? []).map((s) => s.Name).sort();
const envValue = (c: ContainerDef, name: string) => c.Environment?.find((e) => e.Name === name)?.Value;
const imports = (t: Template) => [...new Set(JSON.stringify(t.toJSON()).match(/"Fn::ImportValue":"[^"]+"/g) ?? [])].map((s) => s.slice('"Fn::ImportValue":"'.length, -1));

test("the API process never receives the owner's or the worker's credentials", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  assert.deepEqual(secretNames(api), [
    "APP_DB_PASSWORD",
    "CELCOM_SMS_CONFIG",
    "IDEMPOTENCY_FINGERPRINT_KEY",
    "MFA_ENCRYPTION_KEY",
    "MPESA_CALLBACK_SECRET",
    "MPESA_CREDENTIALS_KEY",
    "RESEND_API_KEY",
    "SESSION_MINT_HMAC_KEY",
  ]);
  assert.equal(envValue(api, "MIGRATION_DATABASE_URL"), undefined);
});

test("the worker process holds only its own password, the M-Pesa credentials encryption key and the SMS account", () => {
  const worker = containers(WORKER).find((c) => c.Name === "worker")!;
  assert.deepEqual(secretNames(worker), ["CELCOM_SMS_CONFIG", "MPESA_CREDENTIALS_KEY", "WORKER_DB_PASSWORD"]);
});

test("the Celcom SMS account reaches the API and worker only, never the release step or the ops task", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  const worker = containers(WORKER).find((c) => c.Name === "worker")!;
  assert.ok(secretNames(api).includes("CELCOM_SMS_CONFIG"));
  assert.ok(secretNames(worker).includes("CELCOM_SMS_CONFIG"));
  const others = [...containers(API), ...containers(WORKER), ...containers(`figbloom-${settings.component}-ops`)].filter(
    (c) => c !== api && c !== worker,
  );
  assert.ok(others.length >= 3);
  for (const c of others) assert.ok(!secretNames(c).includes("CELCOM_SMS_CONFIG"), c.Name);
  // Created with the three fields empty (SMS off); the real values are stored by hand (infra/README.md).
  const sms = Object.values(dataT.findResources("AWS::SecretsManager::Secret")).find((r) => r.Properties.Name === "figbloom/schools-api/sms-celcom");
  assert.ok(sms, "figbloom/schools-api/sms-celcom");
  assert.deepEqual(JSON.parse(sms.Properties.GenerateSecretString.SecretStringTemplate), { apiKey: "", partnerId: "", senderId: "" });
  assert.equal(sms.Properties.GenerateSecretString.GenerateStringKey, "placeholder");
});

test("M-Pesa per-school secrets and callback URL are scoped to the API and worker only", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  const worker = containers(WORKER).find((c) => c.Name === "worker")!;
  assert.equal(envValue(api, "MPESA_CALLBACK_URL"), `https://${settings.apiDomain}/v1/mpesa/callback`);
  assert.equal(envValue(worker, "MPESA_CALLBACK_URL"), undefined);
  assert.ok(secretNames(api).includes("MPESA_CREDENTIALS_KEY"));
  assert.ok(secretNames(worker).includes("MPESA_CREDENTIALS_KEY"));
  assert.ok(secretNames(api).includes("MPESA_CALLBACK_SECRET"));
  assert.ok(!secretNames(worker).includes("MPESA_CALLBACK_SECRET"));
  const others = [...containers(API), ...containers(WORKER), ...containers(`figbloom-${settings.component}-ops`)].filter(
    (c) => c !== api && c !== worker,
  );
  for (const c of others) {
    assert.ok(!secretNames(c).includes("MPESA_CREDENTIALS_KEY"), c.Name);
    assert.ok(!secretNames(c).includes("MPESA_CALLBACK_SECRET"), c.Name);
    assert.equal(envValue(c, "MPESA_CALLBACK_URL"), undefined, c.Name);
  }
});

test("API and worker start only after the release step succeeded", () => {
  for (const [family, name] of [[API, "api"], [WORKER, "worker"]] as const) {
    const defs = containers(family);
    const release = defs.find((c) => c.Name === "release")!;
    assert.deepEqual(release.Command, ["release"]);
    assert.equal(release.Essential, false);
    assert.ok(secretNames(release).includes("OWNER_DB_PASSWORD"));
    const main = defs.find((c) => c.Name === name)!;
    assert.deepEqual(main.DependsOn, [{ ContainerName: "release", Condition: "SUCCESS" }]);
  }
});

test("e-mail goes out from figbloom.org and account links open the web app (the CORS origin)", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  assert.equal(envValue(api, "ACCOUNT_EMAIL_FROM"), "FigBloom <no-reply@figbloom.org>");
  assert.equal(envValue(api, "EMAIL_FROM"), "FigBloom Billing <billing@figbloom.org>");
  assert.equal(envValue(api, "ACCOUNT_LINK_BASE_URL"), envValue(api, "CORS_ALLOWED_ORIGINS"));
  // Only the API sends e-mail: the worker and the release step never see the Resend key.
  for (const c of [...containers(WORKER), ...containers(API).filter((x) => x.Name !== "api")]) {
    assert.ok(!secretNames(c).includes("RESEND_API_KEY"), c.Name);
  }
});

test("API runs in production mode with optional two-step, exact CORS origin and one trusted proxy hop", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  assert.equal(envValue(api, "APP_ENV"), "production");
  assert.equal(envValue(api, "MFA_ENFORCEMENT"), "optional");
  assert.equal(envValue(api, "CORS_ALLOWED_ORIGINS"), "https://schoolmanagement.figbloom.org");
  assert.equal(envValue(api, "API_TRUST_PROXY_HOPS"), "1");
  assert.equal(envValue(api, "API_TRUST_PROXY_CIDRS"), settings.platform.vpcCidr);
  assert.equal(envValue(api, "HSTS_ENABLED"), "true");
});

test("the API keeps idle connections longer than the shared load balancer (no 502 on reuse)", () => {
  const api = containers(API).find((c) => c.Name === "api")!;
  const keepAlive = Number(envValue(api, "SERVER_KEEP_ALIVE_TIMEOUT_MS"));
  assert.ok(keepAlive > settings.platform.loadBalancerIdleTimeoutSeconds * 1000, String(keepAlive));
  assert.ok(Number(envValue(api, "SERVER_HEADERS_TIMEOUT_MS")) > keepAlive);
});

test("it builds no network and no load balancer of its own: it uses the shared ones", () => {
  for (const t of both) {
    for (const type of ["AWS::EC2::VPC", "AWS::EC2::Subnet", "AWS::EC2::NatGateway", "AWS::ElasticLoadBalancingV2::LoadBalancer", "AWS::ElasticLoadBalancingV2::Listener"]) {
      t.resourceCountIs(type, 0);
    }
  }
  const used = new Set([...imports(dataT), ...imports(serviceT)]);
  // Only the shared platform's exports and this app's own data stack.
  for (const name of used) assert.match(name, new RegExp(`^(Network-prod|Edge-prod|${data.stackName}):`), name);
  assert.deepEqual(imports(dataT).filter((n) => !n.startsWith("Network-prod:")), [], "the data stack depends on the network only");
  assert.ok([...used].some((n) => n.startsWith("Edge-prod:ExportsOutputRefLbHttps")));
});

test("the shared listener gets our certificate and one host rule for our domain only", () => {
  serviceT.resourceCountIs("AWS::ElasticLoadBalancingV2::ListenerCertificate", 1);
  serviceT.resourceCountIs("AWS::ElasticLoadBalancingV2::ListenerRule", 1);
  serviceT.hasResourceProperties("AWS::ElasticLoadBalancingV2::ListenerRule", {
    Priority: settings.platform.listenerRulePriority,
    Conditions: [{ Field: "host-header", HostHeaderConfig: { Values: [settings.apiDomain] } }],
  });
  serviceT.hasResourceProperties("AWS::ElasticLoadBalancingV2::TargetGroup", { HealthCheckPath: "/readyz", Port: settings.api.port, TargetType: "ip" });
  serviceT.hasResource("AWS::ECS::Service", { DependsOn: Match.arrayWith([Match.stringLikeRegexp("HostRule")]) });
});

test("tasks run in the private subnets without public addresses", () => {
  const services = Object.values(serviceT.findResources("AWS::ECS::Service"));
  assert.equal(services.length, 2);
  for (const s of services) {
    assert.equal(s.Properties.NetworkConfiguration.AwsvpcConfiguration.AssignPublicIp, "DISABLED");
    assert.match(JSON.stringify(s.Properties.NetworkConfiguration.AwsvpcConfiguration.Subnets), /privateSubnet/);
  }
});

test("the API port is open to the shared load balancer only", () => {
  const rules = Object.values(serviceT.findResources("AWS::EC2::SecurityGroupIngress")).map((r) => r.Properties);
  const toApi = rules.filter((p) => p.FromPort === settings.api.port);
  assert.equal(toApi.length, 1);
  assert.deepEqual(toApi[0].SourceSecurityGroupId, { "Fn::ImportValue": "Edge-prod:ExportsOutputFnGetAttLbSecurityGroup89A8258DGroupId639A5917" });
  assert.equal(toApi[0].CidrIp, undefined);
  const taskSgs = dataT.findResources("AWS::EC2::SecurityGroup", { Properties: { GroupDescription: Match.stringLikeRegexp("^Schools API (tasks|worker tasks|one-off operator tasks) ") } });
  assert.equal(Object.keys(taskSgs).length, 3);
  for (const sg of Object.values(taskSgs)) assert.equal(sg.Properties.SecurityGroupIngress, undefined, sg.Properties.GroupDescription);
});

test("the shared load balancer may send to the API port, and only to our API tasks (it allows no outbound traffic by default)", () => {
  const egress = Object.values(serviceT.findResources("AWS::EC2::SecurityGroupEgress")).map((r) => r.Properties);
  assert.equal(egress.length, 1);
  assert.deepEqual(egress[0].GroupId, { "Fn::ImportValue": "Edge-prod:ExportsOutputFnGetAttLbSecurityGroup89A8258DGroupId639A5917" });
  assert.equal(egress[0].FromPort, settings.api.port);
  assert.equal(egress[0].ToPort, settings.api.port);
  assert.match(JSON.stringify(egress[0].DestinationSecurityGroupId), /ApiSg/);
  assert.equal(egress[0].CidrIp, undefined);
});

test("PostgreSQL 16 is private, encrypted, backed up, protected from deletion and forces TLS", () => {
  dataT.hasResourceProperties("AWS::RDS::DBInstance", {
    Engine: "postgres",
    EngineVersion: Match.stringLikeRegexp("^16"),
    DBInstanceIdentifier: settings.database.instanceIdentifier,
    PubliclyAccessible: false,
    StorageEncrypted: true,
    DeletionProtection: true,
    BackupRetentionPeriod: settings.database.backupRetentionDays,
    DBName: settings.database.name,
  });
  dataT.hasResource("AWS::RDS::DBInstance", { DeletionPolicy: "Snapshot", UpdateReplacePolicy: "Snapshot" });
  dataT.hasResourceProperties("AWS::RDS::DBParameterGroup", {
    Parameters: Match.objectLike({ "rds.force_ssl": "1", log_parameter_max_length: "0" }),
  });
  dataT.hasResourceProperties("AWS::RDS::DBSubnetGroup", { SubnetIds: Match.arrayWith([{ "Fn::ImportValue": Match.stringLikeRegexp("privateSubnet1") }]) });
});

test("the database admits only the API, worker and operator tasks", () => {
  const dbSgs = dataT.findResources("AWS::EC2::SecurityGroup", { Properties: { GroupDescription: Match.stringLikeRegexp("PostgreSQL") } });
  const [dbSgId] = Object.keys(dbSgs);
  assert.ok(dbSgId);
  assert.equal(dbSgs[dbSgId].Properties.SecurityGroupIngress, undefined, "no inline rules");
  const rules = Object.values(dataT.findResources("AWS::EC2::SecurityGroupIngress"))
    .map((r) => r.Properties)
    .filter((p) => JSON.stringify(p.GroupId).includes(dbSgId));
  assert.equal(rules.length, 3);
  for (const r of rules) {
    assert.equal(r.FromPort, 5432);
    assert.ok(r.SourceSecurityGroupId && !r.CidrIp, "a security group, never an address range");
  }
  const all = both.flatMap((t) => Object.values(t.findResources("AWS::EC2::SecurityGroupIngress")).map((r) => r.Properties));
  assert.equal(all.filter((p) => p.FromPort === 5432).length, 3);
});

test("every generated secret and the owner's credentials survive a stack deletion, under figbloom/schools-api/", () => {
  const secrets = dataT.findResources("AWS::SecretsManager::Secret");
  assert.equal(Object.keys(secrets).length, 10);
  for (const [id, s] of Object.entries(secrets)) {
    assert.equal(s.DeletionPolicy, "Retain", id);
    assert.match(s.Properties.Name, /^figbloom\/schools-api\//, id);
  }
});

test("the data stack is termination protected", () => {
  assert.equal(data.terminationProtection, true);
});

// ---- File storage (S3) -------------------------------------------------------------------------------------------
const FILES_BUCKET_NAME = `figbloom-schools-api-files-${env.account}-${settings.region}`;
type Statement = { Sid?: string; Effect: string; Action: string | string[]; Resource: unknown; Principal?: unknown; Condition?: unknown };
const list = <T>(v: T | T[]): T[] => (Array.isArray(v) ? v : [v]);
/** The S3 statements granted to each task role, by the role's logical id. A task definition has one task role. */
function s3GrantsByRole(): Map<string, Statement[]> {
  const out = new Map<string, Statement[]>();
  for (const policy of Object.values(serviceT.findResources("AWS::IAM::Policy"))) {
    const statements = list(policy.Properties.PolicyDocument.Statement as Statement | Statement[]).filter((s) =>
      list(s.Action).some((a) => a.startsWith("s3:")),
    );
    if (statements.length === 0) continue;
    for (const role of policy.Properties.Roles as { Ref: string }[]) out.set(role.Ref, [...(out.get(role.Ref) ?? []), ...statements]);
  }
  return out;
}
// "<the bucket's ARN, taken from the data stack>/tenants/*", whichever way the two stacks refer to each other.
const UNDER_TENANTS = /FilesBucket[^"]*"\}+,"\/tenants\/\*"\]\]\}$/;
const roleOf = (prefix: string) => [...s3GrantsByRole()].filter(([role]) => role.startsWith(prefix));

test("the files bucket is private, encrypted, never deleted with the stack, and cleans up abandoned uploads", () => {
  dataT.resourceCountIs("AWS::S3::Bucket", 1);
  dataT.hasResourceProperties("AWS::S3::Bucket", {
    BucketName: FILES_BUCKET_NAME,
    PublicAccessBlockConfiguration: { BlockPublicAcls: true, BlockPublicPolicy: true, IgnorePublicAcls: true, RestrictPublicBuckets: true },
    BucketEncryption: { ServerSideEncryptionConfiguration: [{ ServerSideEncryptionByDefault: { SSEAlgorithm: "AES256" } }] },
    OwnershipControls: { Rules: [{ ObjectOwnership: "BucketOwnerEnforced" }] },
    LifecycleConfiguration: {
      Rules: [{ Id: "abort-incomplete-multipart", Status: "Enabled", AbortIncompleteMultipartUpload: { DaysAfterInitiation: settings.files.abortIncompleteMultipartUploadDays } }],
    },
  });
  assert.equal(settings.files.abortIncompleteMultipartUploadDays, 7);
  dataT.hasResource("AWS::S3::Bucket", { DeletionPolicy: "Retain", UpdateReplacePolicy: "Retain" });
  const [bucket] = Object.values(dataT.findResources("AWS::S3::Bucket"));
  assert.equal(bucket!.Properties.WebsiteConfiguration, undefined, "not a website");
  assert.equal(bucket!.Properties.AccessControl, undefined, "no ACLs");
  assert.equal(bucket!.Properties.BucketName.length <= 63, true);
});

test("the files bucket refuses plain-HTTP and old-TLS requests, and no policy statement makes anything public", () => {
  const policies = Object.values(dataT.findResources("AWS::S3::BucketPolicy"));
  assert.equal(policies.length, 1);
  const statements = list(policies[0]!.Properties.PolicyDocument.Statement as Statement | Statement[]);
  const denies = statements.filter((s) => s.Effect === "Deny");
  assert.ok(
    denies.some((s) => JSON.stringify(s.Condition) === JSON.stringify({ Bool: { "aws:SecureTransport": "false" } }) && list(s.Action).includes("s3:*")),
    "TLS-only deny",
  );
  assert.ok(denies.some((s) => JSON.stringify(s.Condition).includes("s3:TlsVersion")), "TLS 1.2 minimum");
  assert.deepEqual(statements.filter((s) => s.Effect !== "Deny"), [], "the bucket policy only denies: access comes from the task roles");
});

test("the bucket's CORS allows exactly the web origins to PUT, GET and HEAD with the headers the signed link names", () => {
  const [bucket] = Object.values(dataT.findResources("AWS::S3::Bucket"));
  const rules = bucket!.Properties.CorsConfiguration.CorsRules as Record<string, unknown>[];
  assert.equal(rules.length, 1);
  assert.deepEqual(rules[0]!.AllowedOrigins, [...settings.webOrigins]);
  assert.deepEqual(rules[0]!.AllowedOrigins, ["https://schoolmanagement.figbloom.org"]);
  assert.deepEqual([...(rules[0]!.AllowedMethods as string[])].sort(), ["GET", "HEAD", "PUT"]);
  assert.deepEqual(rules[0]!.AllowedHeaders, ["*"]);
  assert.deepEqual(rules[0]!.ExposedHeaders, ["ETag"]);
  assert.equal(rules[0]!.MaxAge, settings.files.corsMaxAgeSeconds);
});

test("the API task role may only read, write and delete under tenants/, and ask the bucket about a missing key", () => {
  const grants = roleOf("ApiTaskTaskRole");
  assert.equal(grants.length, 1, "one task role carries the S3 grants");
  const statements = grants[0]![1];
  const objects = statements.find((s) => list(s.Action).includes("s3:GetObject"))!;
  assert.deepEqual([...list(objects.Action)].sort(), ["s3:DeleteObject", "s3:GetObject", "s3:PutObject"]);
  assert.match(JSON.stringify(objects.Resource), UNDER_TENANTS, "objects under tenants/ only");
  // The bucket itself (no object path), for the one action that makes S3 answer 404 instead of 403 for a missing key.
  const bucketLevel = statements.filter((s) => s !== objects);
  assert.equal(bucketLevel.length, 1);
  assert.deepEqual(list(bucketLevel[0]!.Action), ["s3:ListBucket"]);
  assert.doesNotMatch(JSON.stringify(bucketLevel[0]!.Resource), /tenants|\/\*/);
  for (const s of statements) {
    assert.equal(s.Effect, "Allow");
    assert.equal(s.Condition, undefined);
    assert.ok(!list(s.Action).some((a) => a === "s3:*" || a.endsWith("*")), "no wildcard action");
    assert.notEqual(JSON.stringify(s.Resource), '"*"');
  }
});

test("the worker may only write export files under tenants/, and the operator task has no S3 access", () => {
  const worker = roleOf("WorkerTaskTaskRole");
  assert.equal(worker.length, 1);
  assert.equal(worker[0]![1].length, 1);
  assert.deepEqual(list(worker[0]![1][0]!.Action), ["s3:PutObject"]);
  assert.match(JSON.stringify(worker[0]![1][0]!.Resource), UNDER_TENANTS);
  assert.deepEqual(roleOf("OpsTaskTaskRole"), []);
  // Only these two task roles hold any S3 permission, in the whole service stack.
  assert.deepEqual([...s3GrantsByRole().keys()].map((r) => r.replace(/[0-9A-F]{8}$/, "")).sort(), ["ApiTaskTaskRole", "WorkerTaskTaskRole"]);
});

test("the API and worker are told the bucket, the operator and release steps are not, and nobody gets an access key", () => {
  // A reference to the data stack's bucket (an import in these tests, a stack-output lookup in a real synth), never a typed name.
  const bucketRef = (v: unknown) => assert.match(JSON.stringify(v), /^\{"Fn::(ImportValue|GetStackOutput)":.*FilesBucket[^"]*"\}\}?$/);
  const api = containers(API).find((c) => c.Name === "api")!;
  const worker = containers(WORKER).find((c) => c.Name === "worker")!;
  for (const c of [api, worker]) {
    bucketRef(envValue(c, "S3_BUCKET"));
    assert.equal(envValue(c, "S3_REGION"), settings.region);
  }
  // The release step runs inside the API and worker tasks, the ops task alone: none of them touches files.
  const others = [...containers(API), ...containers(WORKER), ...containers(`figbloom-${settings.component}-ops`)].filter((c) => c !== api && c !== worker);
  assert.ok(others.length >= 3);
  for (const c of others) {
    assert.ok(!(c.Environment ?? []).some((e) => e.Name.startsWith("S3_")), c.Name);
  }
  // The code uses the task role's temporary credentials: no static key in any container, no IAM user, no access key.
  for (const c of [...containers(API), ...containers(WORKER), ...containers(`figbloom-${settings.component}-ops`)]) {
    for (const name of ["S3_ACCESS_KEY_ID", "S3_SECRET_ACCESS_KEY", "S3_SESSION_TOKEN"]) {
      assert.equal(envValue(c, name), undefined, `${c.Name} ${name}`);
      assert.ok(!secretNames(c).includes(name), `${c.Name} ${name}`);
    }
  }
  for (const t of both) {
    t.resourceCountIs("AWS::IAM::User", 0);
    t.resourceCountIs("AWS::IAM::AccessKey", 0);
  }
});

test("signed download links work only for files GuardDuty has tagged clean", () => {
  const [policy] = Object.values(dataT.findResources("AWS::S3::BucketPolicy"));
  const statements = list(policy!.Properties.PolicyDocument.Statement as Statement | Statement[]);
  const gate = statements.find((s) => (s as { Sid?: string }).Sid === "SignedLinksOnlyForScannedCleanObjects");
  assert.ok(gate, "the scan gate is in the bucket policy");
  assert.equal(gate.Effect, "Deny");
  assert.deepEqual(list(gate.Action).sort(), ["s3:GetObject", "s3:GetObjectVersion"]);
  assert.deepEqual(gate.Condition, {
    StringNotEquals: { "s3:ExistingObjectTag/GuardDutyMalwareScanStatus": "NO_THREATS_FOUND" },
    StringEquals: { "s3:authType": "REST-QUERY-STRING" },
  });
});
