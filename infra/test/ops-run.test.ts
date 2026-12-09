// The one-off operator run during a deploy (-c opsRun=..., lib/ops-run.ts). Run: npm test (in infra/).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { App } from "aws-cdk-lib";
import { Match, Template } from "aws-cdk-lib/assertions";
import { DataStack } from "../lib/data-stack.js";
import { opsRunFromContext } from "../lib/ops-run.js";
import { ServiceStack } from "../lib/service-stack.js";
import { settings } from "../lib/settings.js";

function synth(opsRun?: ReturnType<typeof opsRunFromContext>) {
  const env = { account: "111111111111", region: settings.region };
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
  const data = new DataStack(app, "Data", { env });
  const service = new ServiceStack(app, "Service", {
    env,
    data,
    certificateArn: "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000",
    repoRoot: fileURLToPath(new URL("../../", import.meta.url)),
    opsRun,
  });
  return Template.fromStack(service);
}

const run = opsRunFromContext(
  "bootstrap-admin",
  { BOOTSTRAP_ADMIN_EMAIL: "a@figbloom.org", BOOTSTRAP_ADMIN_NAME: "A", FIGBLOOM_BOOTSTRAP_CONFIRM: "yes", OWNER_DB_PASSWORD: "x" },
  new Date("2026-11-24T10:00:00Z"),
);
const withRun = synth(run);
const opsRunResource = () => {
  const [r] = Object.values(withRun.findResources("Custom::OpsRun"));
  assert.ok(r, "Custom::OpsRun");
  return JSON.stringify(r.Properties);
};

test("a deploy without -c opsRun runs nothing", () => {
  synth(undefined).resourceCountIs("Custom::OpsRun", 0);
});

test("opsRun takes only the operator commands and passes only the bootstrap variables", () => {
  assert.equal(opsRunFromContext(undefined, {}), undefined);
  assert.equal(opsRunFromContext("", {}), undefined);
  assert.throws(() => opsRunFromContext("sh -c id", {}), /unknown command/);
  assert.throws(() => opsRunFromContext("api", {}), /unknown command/);
  assert.deepEqual(opsRunFromContext("session-hmac status", {})?.command, ["session-hmac", "status"]);
  assert.deepEqual(run?.environment, { BOOTSTRAP_ADMIN_EMAIL: "a@figbloom.org", BOOTSTRAP_ADMIN_NAME: "A", FIGBLOOM_BOOTSTRAP_CONFIRM: "yes" });
});

test("mfa-reset is an operator command and passes only its own three variables", () => {
  const reset = opsRunFromContext(
    "mfa-reset",
    { MFA_RESET_EMAIL: "p@figbloom.org", MFA_RESET_REASON: "Lost phone; asked and approved by A on 8 Dec", FIGBLOOM_MFA_RESET_CONFIRM: "yes", BOOTSTRAP_ADMIN_EMAIL: "x@figbloom.org", OWNER_DB_PASSWORD: "x", MFA_ENCRYPTION_KEY: "x" },
    new Date("2026-12-08T15:00:00Z"),
  );
  assert.deepEqual(reset?.command, ["mfa-reset"]);
  assert.deepEqual(reset?.environment, {
    BOOTSTRAP_ADMIN_EMAIL: "x@figbloom.org",
    MFA_RESET_EMAIL: "p@figbloom.org",
    MFA_RESET_REASON: "Lost phone; asked and approved by A on 8 Dec",
    FIGBLOOM_MFA_RESET_CONFIRM: "yes",
  });
  // The script and the entry point are the ones the command names; no secret can be passed through.
  assert.ok(!JSON.stringify(reset).includes("OWNER_DB_PASSWORD") && !JSON.stringify(reset).includes("MFA_ENCRYPTION_KEY"));
  const entry = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "api/entrypoint.mjs"), "utf8");
  assert.ok(entry.includes('case "mfa-reset"') && entry.includes("scripts/mfa-reset.mjs"));
  const opsSh = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "scripts/ops.sh"), "utf8");
  for (const name of ["MFA_RESET_EMAIL", "MFA_RESET_REASON", "FIGBLOOM_MFA_RESET_CONFIRM"]) assert.ok(opsSh.includes(name), `ops.sh passes ${name}`);
});

test("platform-admin is an operator command and passes only its own five variables", () => {
  const run = opsRunFromContext(
    "platform-admin",
    {
      PLATFORM_ADMIN_ACTION: "add", PLATFORM_ADMIN_EMAIL: "data-load@figbloom.org", PLATFORM_ADMIN_REASON: "Copy a demo school; asked and approved by A on 9 Dec",
      FIGBLOOM_PLATFORM_ADMIN_CONFIRM: "yes", OWNER_DB_PASSWORD: "x", MFA_ENCRYPTION_KEY: "y",
    },
    new Date("2026-12-09T09:00:00Z"),
  );
  assert.deepEqual(run?.command, ["platform-admin"]);
  assert.deepEqual(run?.environment, {
    PLATFORM_ADMIN_ACTION: "add",
    PLATFORM_ADMIN_EMAIL: "data-load@figbloom.org",
    PLATFORM_ADMIN_REASON: "Copy a demo school; asked and approved by A on 9 Dec",
    FIGBLOOM_PLATFORM_ADMIN_CONFIRM: "yes",
  });
  assert.ok(!JSON.stringify(run).includes("OWNER_DB_PASSWORD") && !JSON.stringify(run).includes("MFA_ENCRYPTION_KEY"));
  const entry = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "api/entrypoint.mjs"), "utf8");
  assert.ok(entry.includes('case "platform-admin"') && entry.includes("scripts/platform-admin.mjs"));
  const opsSh = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "scripts/ops.sh"), "utf8");
  for (const name of ["PLATFORM_ADMIN_ACTION", "PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_NAME", "PLATFORM_ADMIN_REASON", "FIGBLOOM_PLATFORM_ADMIN_CONFIRM"]) {
    assert.ok(opsSh.includes(name), `ops.sh passes ${name}`);
  }
});

test("demo-logins is an operator command and passes only its own five variables", () => {
  const demo = opsRunFromContext(
    "demo-logins",
    { DEMO_SCHOOL_SLUG: "kijani-ridge", FIGBLOOM_DEMO_LOGINS_CONFIRM: "yes", DEMO_ACTIVATE_SCHOOL: "yes", DEMO_STEP_CODE: "123456", DEMO_LOGINS: '[{"login_id":"TC-0001","role":"teacher","name":"A"}]', MFA_RESET_EMAIL: "p@figbloom.org", OWNER_DB_PASSWORD: "x", DEMO_PASSWORD: "a-test-password-1" },
    new Date("2026-12-09T09:00:00Z"),
  );
  assert.deepEqual(demo?.command, ["demo-logins"]);
  assert.deepEqual(demo?.environment, {
    MFA_RESET_EMAIL: "p@figbloom.org",
    DEMO_SCHOOL_SLUG: "kijani-ridge",
    DEMO_LOGINS: '[{"login_id":"TC-0001","role":"teacher","name":"A"}]',
    FIGBLOOM_DEMO_LOGINS_CONFIRM: "yes",
    DEMO_ACTIVATE_SCHOOL: "yes",
    DEMO_STEP_CODE: "123456",
  });
  // No password is ever passed through the deploy: the operator sets each one through the API afterwards.
  assert.ok(!JSON.stringify(demo).includes("a-test-password-1") && !JSON.stringify(demo).includes("OWNER_DB_PASSWORD"));
  const entry = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "api/entrypoint.mjs"), "utf8");
  assert.ok(entry.includes('case "demo-logins"') && entry.includes("scripts/demo-logins.mjs"));
  const opsSh = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "scripts/ops.sh"), "utf8");
  for (const name of ["DEMO_SCHOOL_SLUG", "DEMO_LOGINS", "FIGBLOOM_DEMO_LOGINS_CONFIRM", "DEMO_ACTIVATE_SCHOOL", "DEMO_STEP_CODE"]) assert.ok(opsSh.includes(name), `ops.sh passes ${name}`);
});

test("legacy-school is an operator command and passes only its own eight variables, the hash among them", () => {
  const hash = "$2a$10$abcdefghijklmnopqrstuuVXnBLFLU5JfGWbrHXddZ/3PyNLGYeqO";
  const legacy = opsRunFromContext(
    "legacy-school",
    {
      LEGACY_SCHOOL_NAME: "School", LEGACY_SCHOOL_SLUG: "school", LEGACY_ORGANIZATION_NAME: "Org", LEGACY_ADMIN_EMAIL: "a@example.org", LEGACY_ADMIN_NAME: "A",
      LEGACY_ADMIN_PASSWORD_HASH: hash, LEGACY_SCHOOL_REASON: "Moved from the old system; asked and approved by A", FIGBLOOM_LEGACY_SCHOOL_CONFIRM: "yes",
      MFA_RESET_EMAIL: "p@figbloom.org", OWNER_DB_PASSWORD: "x", MFA_ENCRYPTION_KEY: "y", LEGACY_PASSWORD: "plain-text-password-1",
    },
    new Date("2026-12-09T09:00:00Z"),
  );
  assert.deepEqual(legacy?.command, ["legacy-school"]);
  assert.deepEqual(Object.keys(legacy?.environment ?? {}).sort(), [
    "FIGBLOOM_LEGACY_SCHOOL_CONFIRM", "LEGACY_ADMIN_EMAIL", "LEGACY_ADMIN_NAME", "LEGACY_ADMIN_PASSWORD_HASH", "LEGACY_ORGANIZATION_NAME",
    "LEGACY_SCHOOL_NAME", "LEGACY_SCHOOL_REASON", "LEGACY_SCHOOL_SLUG", "MFA_RESET_EMAIL",
  ]);
  assert.equal(legacy?.environment.LEGACY_ADMIN_PASSWORD_HASH, hash);
  // Only the hash is allowed through, and only that: no password, no database or encryption secret.
  assert.ok(!JSON.stringify(legacy).includes("plain-text-password-1") && !JSON.stringify(legacy).includes("OWNER_DB_PASSWORD") && !JSON.stringify(legacy).includes("MFA_ENCRYPTION_KEY"));
  const entry = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "api/entrypoint.mjs"), "utf8");
  assert.ok(entry.includes('case "legacy-school"') && entry.includes("scripts/legacy-school.mjs"));
  const opsSh = readFileSync(join(fileURLToPath(new URL("../", import.meta.url)), "scripts/ops.sh"), "utf8");
  for (const name of ["LEGACY_SCHOOL_NAME", "LEGACY_SCHOOL_SLUG", "LEGACY_ORGANIZATION_NAME", "LEGACY_ADMIN_EMAIL", "LEGACY_ADMIN_NAME", "LEGACY_ADMIN_PASSWORD_HASH", "LEGACY_SCHOOL_REASON", "FIGBLOOM_LEGACY_SCHOOL_CONFIRM"]) {
    assert.ok(opsSh.includes(name), `ops.sh passes ${name}`);
  }
});

test("it starts the ops task once, privately, with the command and variables asked for", () => {
  withRun.resourceCountIs("Custom::OpsRun", 1);
  const props = opsRunResource();
  for (const fragment of [
    '\\"action\\":\\"RunTask\\"',
    '\\"launchType\\":\\"FARGATE\\"',
    '\\"assignPublicIp\\":\\"DISABLED\\"',
    '\\"command\\":[\\"bootstrap-admin\\"]',
    '\\"name\\":\\"BOOTSTRAP_ADMIN_EMAIL\\",\\"value\\":\\"a@figbloom.org\\"',
    "ops-run 2026-11-24T10:00:00.000Z",
  ]) {
    assert.ok(props.includes(fragment), `missing ${fragment}`);
  }
  assert.ok(!props.includes("OWNER_DB_PASSWORD"), "no other variable is passed");
});

test("its function may start only the ops task, in our cluster, and pass only the ops task's two roles to ECS", () => {
  const [policy] = Object.values(withRun.findResources("AWS::IAM::Policy", {
    Properties: { PolicyDocument: { Statement: Match.arrayWith([Match.objectLike({ Action: "iam:PassRole" })]) } },
  }));
  assert.ok(policy, "the custom resource's policy");
  const statements = policy.Properties.PolicyDocument.Statement as { Action: string; Resource: unknown; Condition?: unknown }[];
  assert.deepEqual(statements.map((s) => s.Action).sort(), ["ecs:RunTask", "iam:PassRole"]);
  const runTask = statements.find((s) => s.Action === "ecs:RunTask")!;
  assert.match(JSON.stringify(runTask.Resource), /OpsTask/);
  assert.match(JSON.stringify(runTask.Condition), /ecs:cluster/);
  const passRole = statements.find((s) => s.Action === "iam:PassRole")!;
  const roles = JSON.stringify(passRole.Resource);
  assert.match(roles, /OpsTaskExecutionRole/);
  assert.match(roles, /OpsTaskTaskRole/);
  assert.doesNotMatch(roles, /ApiTask|WorkerTask|\*/);
  assert.deepEqual(passRole.Condition, { StringEquals: { "iam:PassedToService": "ecs-tasks.amazonaws.com" } });
});
