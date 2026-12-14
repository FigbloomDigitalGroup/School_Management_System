// What must stay true of the alerts: who is told, what is watched, and that watching cannot change anything. Run: npm test (in infra/).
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
import { certDaysLeft, makeHandler } from "../lib/uptime-probe/index.mjs";

const CERT = "arn:aws:acm:eu-west-1:111111111111:certificate/00000000-0000-0000-0000-000000000000";
function build(extra: { monitoring?: boolean; alertEmails?: string[] } = {}) {
  const env = { account: "111111111111", region: settings.region };
  const app = new App({ outdir: mkdtempSync(join(tmpdir(), "figbloom-cdk-")) });
  const data = new DataStack(app, "Data", { env, terminationProtection: true });
  const service = new ServiceStack(app, "Service", { env, data, certificateArn: CERT, repoRoot: fileURLToPath(new URL("../../", import.meta.url)), ...extra });
  return Template.fromStack(service);
}
const t = build();
const alarms = Object.values(t.findResources("AWS::CloudWatch::Alarm")).map((a) => a.Properties as Record<string, unknown>);
const alarmNamed = (slug: string) => {
  const found = alarms.find((a) => a.AlarmName === `figbloom-${settings.component}-${settings.stage}-${slug}`);
  assert.ok(found, `alarm ${slug}`);
  return found;
};

test("there is one alert topic, and nobody is subscribed by CloudFormation unless asked", () => {
  t.resourceCountIs("AWS::SNS::Topic", 1);
  t.resourceCountIs("AWS::SNS::Subscription", 0);
  const withMail = build({ alertEmails: ["team@example.org"] });
  withMail.hasResourceProperties("AWS::SNS::Subscription", { Protocol: "email", Endpoint: "team@example.org" });
  // The one-time subscribe command is printed with the deploy, so nobody has to remember it.
  assert.ok(t.toJSON().Outputs.SubscribeCommand);
});

test("every alarm tells the topic when it fires and when it recovers", () => {
  assert.equal(alarms.length, 19);
  for (const a of alarms) {
    assert.equal((a.AlarmActions as unknown[]).length, 1, String(a.AlarmName));
    assert.deepEqual(a.OKActions, a.AlarmActions, String(a.AlarmName));
  }
});

test("an alarm that depends on a reading treats a missing reading as a failure", () => {
  for (const slug of ["api-down", "web-down", "api-no-healthy-target", "database-restorable-time-stale", "database-snapshot-stale"]) {
    assert.equal(alarmNamed(slug).TreatMissingData, "breaching", slug);
  }
  // Quiet metrics (no traffic means no errors) must not alarm on silence.
  for (const slug of ["api-server-errors", "api-connect-errors", "api-slow", "database-storage-low"]) {
    assert.equal(alarmNamed(slug).TreatMissingData, "notBreaching", slug);
  }
});

test("the thresholds are the ones read from production", () => {
  assert.deepEqual([alarmNamed("api-down").Threshold, alarmNamed("api-down").EvaluationPeriods, alarmNamed("api-down").DatapointsToAlarm], [1, 5, 3]);
  assert.equal(alarmNamed("api-server-errors").Threshold, 10);
  assert.equal(alarmNamed("database-cpu-high").Threshold, 80);
  assert.equal(alarmNamed("database-connections-high").Threshold, 100);
  assert.equal(alarmNamed("database-storage-low").Threshold, 2 * 1024 ** 3);
  assert.equal(alarmNamed("api-slow").ExtendedStatistic, "p95");
  assert.equal(alarmNamed("api-slow").Threshold, 2);
});

test("the API's load balancer alarms are scoped to this app's target group, not to the shared load balancer", () => {
  const dims = (alarmNamed("api-no-healthy-target").Dimensions as { Name: string }[]).map((d) => d.Name).sort();
  assert.deepEqual(dims, ["LoadBalancer", "TargetGroup"]);
});

test("the probe asks for the API's /readyz and the web front page, once a minute, and can only read backup state", () => {
  const [fn] = Object.values(t.findResources("AWS::Lambda::Function", { Properties: { FunctionName: `figbloom-${settings.component}-${settings.stage}-uptime-probe` } }));
  assert.ok(fn);
  const env = (fn.Properties.Environment as { Variables: Record<string, string> }).Variables;
  assert.deepEqual(JSON.parse(env.PROBE_TARGETS).map((x: { url: string }) => x.url), [`https://${settings.apiDomain}/readyz`, `${settings.webOrigins[0]}/`]);
  assert.equal(env.PROBE_DB_ID, settings.database.instanceIdentifier);
  t.hasResourceProperties("AWS::Events::Rule", { Name: `figbloom-${settings.component}-${settings.stage}-uptime-probe`, ScheduleExpression: "rate(1 minute)" });
  // No secret reaches it, and the only permissions beyond logging are two read-only RDS calls.
  assert.deepEqual(Object.keys(env).sort(), ["PROBE_DB_ID", "PROBE_SERVICE", "PROBE_TARGETS"]);
  const probePolicies = Object.entries(t.findResources("AWS::IAM::Policy")).filter(([id]) => id.startsWith("UptimeProbe"));
  assert.equal(probePolicies.length, 1);
  const actions = probePolicies.flatMap(([, p]) => (p.Properties.PolicyDocument.Statement as { Action: string | string[] }[]).flatMap((st) => st.Action));
  assert.deepEqual(actions.sort(), ["rds:DescribeDBInstances", "rds:DescribeDBSnapshots"]);
});

test("a crashed task and a failed deploy are announced, and RDS may publish only for this database", () => {
  t.hasResourceProperties("AWS::Events::Rule", {
    EventPattern: Match.objectLike({ "detail-type": ["ECS Task State Change"], detail: Match.objectLike({ stopCode: ["EssentialContainerExited", "TaskFailedToStart"] }) }),
  });
  t.hasResourceProperties("AWS::Events::Rule", { EventPattern: Match.objectLike({ detail: { eventType: ["ERROR"] } }) });
  t.hasResourceProperties("AWS::RDS::EventSubscription", { SourceType: "db-instance", SourceIds: [settings.database.instanceIdentifier], Enabled: true });
  t.hasResourceProperties("AWS::SNS::TopicPolicy", {
    PolicyDocument: Match.objectLike({
      Statement: Match.arrayWith([Match.objectLike({ Principal: { Service: "events.rds.amazonaws.com" }, Action: "sns:Publish" })]),
    }),
  });
});

test("monitoring can be left out, and then nothing of it is created", () => {
  const off = build({ monitoring: false });
  off.resourceCountIs("AWS::CloudWatch::Alarm", 0);
  off.resourceCountIs("AWS::SNS::Topic", 0);
  off.resourceCountIs("AWS::Lambda::Function", 0);
});

// ---- the probe's own code ---------------------------------------------------------------------------------------------
const env = {
  PROBE_SERVICE: "schools-api",
  PROBE_DB_ID: "db-1",
  PROBE_TARGETS: JSON.stringify([
    { name: "api", url: "https://api.example.org/readyz", expectStatus: 200 },
    { name: "web", url: "https://www.example.org/", expectStatus: 200, expectType: "text/html" },
  ]),
};
type Line = Record<string, unknown>;
function run(responses: Record<string, (n: number) => { status: number; type?: string } | Error>, over: Record<string, unknown> = {}) {
  const lines: Line[] = [];
  const calls: Record<string, number> = {};
  const handler = makeHandler({
    fetch: async (url: string) => {
      calls[url] = (calls[url] ?? 0) + 1;
      const r = responses[url]!(calls[url]!);
      if (r instanceof Error) throw r;
      return { status: r.status, headers: { get: () => r.type ?? "text/html" }, body: { cancel: async () => undefined } };
    },
    now: () => 1_000,
    pause: async () => undefined,
    certDaysLeft: async () => 80,
    databaseInfo: async () => ({ restorableLagMinutes: 5, snapshotAgeHours: 14.2 }),
    emit: (l: Line) => lines.push(l),
    ...over,
  });
  return { lines, calls, run: () => handler({}, {}, env) };
}
const metric = (lines: Line[], target: string) => lines.find((l) => l.Target === target)!;

test("probe: healthy answers are Up, carry the certificate's days left, and report the database", async () => {
  const p = run({ "https://api.example.org/readyz": () => ({ status: 200, type: "application/json" }), "https://www.example.org/": () => ({ status: 200 }) });
  await p.run();
  assert.equal(metric(p.lines, "api").Up, 1);
  assert.equal(metric(p.lines, "api").CertDaysLeft, 80);
  assert.equal(metric(p.lines, "web").Up, 1);
  assert.deepEqual([metric(p.lines, "database").RestorableLagMinutes, metric(p.lines, "database").SnapshotAgeHours], [5, 14.2]);
  const aws = (metric(p.lines, "api")._aws as { CloudWatchMetrics: { Namespace: string; Dimensions: string[][] }[] }).CloudWatchMetrics[0]!;
  assert.deepEqual([aws.Namespace, aws.Dimensions], ["Figbloom/Uptime", [["Service", "Target"]]]);
});

test("probe: one dropped request is retried and does not count as down", async () => {
  const p = run({ "https://api.example.org/readyz": (n) => (n === 1 ? new Error("socket hang up") : { status: 200 }), "https://www.example.org/": () => ({ status: 200 }) });
  await p.run();
  assert.equal(p.calls["https://api.example.org/readyz"], 2);
  assert.equal(metric(p.lines, "api").Up, 1);
});

test("probe: a refusal that lasts, a wrong status and a wrong content type are all Down", async () => {
  const p = run({
    "https://api.example.org/readyz": () => ({ status: 503 }),
    "https://www.example.org/": () => ({ status: 200, type: "application/octet-stream" }),
  });
  await p.run();
  assert.equal(metric(p.lines, "api").Up, 0);
  assert.equal(metric(p.lines, "api").HttpStatus, 503);
  assert.equal(metric(p.lines, "web").Up, 0);
});

test("probe: a timeout is Down and names the error class, never a message", async () => {
  const timeout = Object.assign(new Error("The operation was aborted due to timeout with details"), { name: "TimeoutError" });
  const p = run({ "https://api.example.org/readyz": () => timeout, "https://www.example.org/": () => ({ status: 200 }) });
  await p.run();
  assert.equal(metric(p.lines, "api").Up, 0);
  assert.equal(metric(p.lines, "api").Error, "TimeoutError");
  assert.doesNotMatch(JSON.stringify(p.lines), /with details/);
});

test("probe: a certificate that cannot be read leaves out that metric; a failing database check writes no database metric", async () => {
  const p = run(
    { "https://api.example.org/readyz": () => ({ status: 200 }), "https://www.example.org/": () => ({ status: 200 }) },
    {
      certDaysLeft: async () => undefined,
      databaseInfo: async () => {
        throw Object.assign(new Error("denied"), { name: "AccessDeniedException" });
      },
    },
  );
  await p.run();
  assert.equal("CertDaysLeft" in metric(p.lines, "api"), false);
  assert.equal(p.lines.some((l) => l.Target === "database"), false);
  assert.ok(p.lines.some((l) => l.level === "error" && l.error === "AccessDeniedException"));
});

test("probe: certificate days are counted down from the day the server's certificate ends", async () => {
  const connect = (_o: unknown, onSecure: () => void) => {
    const socket = {
      getPeerCertificate: () => ({ valid_to: "Jan 31 00:00:00 2027 GMT" }),
      destroy: () => undefined,
      on: () => socket,
    };
    queueMicrotask(onSecure);
    return socket;
  };
  assert.equal(await certDaysLeft("x.example.org", { connect: connect as never, now: () => Date.parse("2026-12-13T00:00:00Z") }), 49);
});
