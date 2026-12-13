import { CfnOutput, Duration, RemovalPolicy, Stack } from "aws-cdk-lib";
import * as cloudwatch from "aws-cdk-lib/aws-cloudwatch";
import * as cwActions from "aws-cdk-lib/aws-cloudwatch-actions";
import type * as ecs from "aws-cdk-lib/aws-ecs";
import type * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as events from "aws-cdk-lib/aws-events";
import * as eventTargets from "aws-cdk-lib/aws-events-targets";
import * as iam from "aws-cdk-lib/aws-iam";
import * as lambda from "aws-cdk-lib/aws-lambda";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as sns from "aws-cdk-lib/aws-sns";
import * as subscriptions from "aws-cdk-lib/aws-sns-subscriptions";
import type { Construct } from "constructs";
import { fileURLToPath } from "node:url";
import type { Settings } from "./settings.js";

export interface MonitoringProps {
  settings: Settings;
  cluster: ecs.ICluster;
  apiService: ecs.FargateService;
  workerService: ecs.FargateService;
  /** The API's target group on the shared load balancer. */
  targetGroup: elbv2.ApplicationTargetGroup;
  /** The shared load balancer's name as CloudWatch spells it ("app/<name>/<id>"). */
  loadBalancerFullName: string;
  /**
   * E-mail addresses CloudFormation subscribes to the alert topic. Leave empty for production: a subscription CloudFormation owns
   * disappears from the topic the day a deploy forgets to pass it. Subscribe once by hand instead (the SubscribeCommand output).
   */
  alertEmails?: readonly string[];
}

const FIVE_MINUTES = Duration.minutes(5);
const ONE_MINUTE = Duration.minutes(1);

/**
 * The alerts of the Schools API: a topic, the alarms that publish to it, and the one-minute outside-in probe (lib/uptime-probe).
 * Everything here watches; nothing here can change the system. A threshold is a number read from 14 days of production metrics
 * (2026-11-30 to 2026-12-13: database CPU averaging 4.5 %, at most 11 connections, no 5xx at all, 1 GiB free memory), set far
 * enough above them that the alarm means something and a quiet system stays quiet. Change one here and deploy.
 */
export function addMonitoring(scope: Construct, props: MonitoringProps): { topic: sns.Topic } {
  const { settings, cluster, apiService, workerService, targetGroup } = props;
  const stack = Stack.of(scope);
  const prefix = `figbloom-${settings.component}-${settings.stage}`;
  const dbId = settings.database.instanceIdentifier;

  // ---- where alerts go -----------------------------------------------------------------------------------------------
  // Not encrypted with a KMS key on purpose: CloudWatch alarms, EventBridge and RDS can publish to a plain topic, and a
  // customer-managed key would need a key policy for each of them. Alert text carries metric names and task ids, no personal data.
  const topic = new sns.Topic(scope, "AlertTopic", { topicName: `${prefix}-alerts`, displayName: `FigBloom Schools API (${settings.stage}) alerts` });
  for (const email of props.alertEmails ?? []) topic.addSubscription(new subscriptions.EmailSubscription(email));
  const action = new cwActions.SnsAction(topic);

  const alarm = (
    id: string,
    slug: string,
    description: string,
    metric: cloudwatch.IMetric,
    o: { threshold: number; op: cloudwatch.ComparisonOperator; periods: number; datapoints?: number; missing: cloudwatch.TreatMissingData },
  ) => {
    const a = new cloudwatch.Alarm(scope, id, {
      alarmName: `${prefix}-${slug}`,
      alarmDescription: description,
      metric,
      threshold: o.threshold,
      comparisonOperator: o.op,
      evaluationPeriods: o.periods,
      datapointsToAlarm: o.datapoints,
      treatMissingData: o.missing,
    });
    a.addAlarmAction(action);
    a.addOkAction(action); // "it is back" matters as much as "it is down".
    return a;
  };
  const LESS = cloudwatch.ComparisonOperator.LESS_THAN_THRESHOLD;
  const GREATER_OR_EQUAL = cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD;
  const GREATER = cloudwatch.ComparisonOperator.GREATER_THAN_THRESHOLD;
  const BREACHING = cloudwatch.TreatMissingData.BREACHING;
  const NOT_BREACHING = cloudwatch.TreatMissingData.NOT_BREACHING;

  // ---- the outside-in probe ------------------------------------------------------------------------------------------
  const service = settings.component;
  const probeTargets = [
    { name: "api", url: `https://${settings.apiDomain}/readyz`, expectStatus: 200 },
    { name: "web", url: `${settings.webOrigins[0]}/`, expectStatus: 200, expectType: "text/html" },
  ];
  const probeLogs = new logs.LogGroup(scope, "ProbeLogs", {
    logGroupName: `/figbloom/${settings.component}/uptime-probe`,
    retention: logs.RetentionDays.ONE_WEEK,
    removalPolicy: RemovalPolicy.DESTROY,
  });
  const probe = new lambda.Function(scope, "UptimeProbe", {
    functionName: `${prefix}-uptime-probe`,
    description: "Asks for the API's /readyz and the web front page every minute and reads the database's backup state (lib/uptime-probe)",
    runtime: lambda.Runtime.NODEJS_24_X,
    architecture: lambda.Architecture.ARM_64,
    handler: "index.handler",
    code: lambda.Code.fromAsset(fileURLToPath(new URL("./uptime-probe", import.meta.url)), { exclude: ["*.d.mts"] }),
    memorySize: 128,
    timeout: Duration.seconds(40),
    logGroup: probeLogs,
    environment: {
      PROBE_SERVICE: service,
      PROBE_TARGETS: JSON.stringify(probeTargets),
      PROBE_DB_ID: dbId,
    },
  });
  // Read only, and only about the one database: when its newest restorable time and newest automated snapshot are.
  probe.addToRolePolicy(
    new iam.PolicyStatement({
      sid: "ReadBackupState",
      actions: ["rds:DescribeDBInstances", "rds:DescribeDBSnapshots"],
      resources: [`arn:aws:rds:${stack.region}:${stack.account}:db:${dbId}`, `arn:aws:rds:${stack.region}:${stack.account}:snapshot:*`],
    }),
  );
  new events.Rule(scope, "ProbeSchedule", {
    ruleName: `${prefix}-uptime-probe`,
    schedule: events.Schedule.rate(ONE_MINUTE),
    targets: [new eventTargets.LambdaFunction(probe, { retryAttempts: 0 })],
  });

  const probeMetric = (target: string, name: string, statistic: string, period: Duration) =>
    new cloudwatch.Metric({ namespace: "Figbloom/Uptime", metricName: name, dimensionsMap: { Service: service, Target: target }, statistic, period });

  for (const t of probeTargets) {
    // Three failed minutes out of five. A minute with no result at all counts as a failure: if the probe itself stops, this says so too.
    alarm(
      `${t.name}Down`,
      `${t.name}-down`,
      `The ${t.name === "api" ? "API (/readyz)" : "web app's front page"} failed its outside check in 3 of the last 5 minutes, or the probe stopped reporting (look at the ${probeLogs.logGroupName} log group).`,
      probeMetric(t.name, "Up", "Minimum", ONE_MINUTE),
      { threshold: 1, op: LESS, periods: 5, datapoints: 3, missing: BREACHING },
    );
    alarm(
      `${t.name}CertExpiring`,
      `${t.name}-certificate-expiring`,
      `The TLS certificate of ${t.name === "api" ? settings.apiDomain : new URL(t.url).hostname} has under 14 days left. ACM renews on its own only while the validation CNAME stays at the DNS provider.`,
      probeMetric(t.name, "CertDaysLeft", "Minimum", Duration.hours(1)),
      { threshold: 14, op: LESS, periods: 1, missing: NOT_BREACHING },
    );
  }
  alarm(
    "BackupsStale",
    "database-restorable-time-stale",
    "The database's newest restorable time is more than 30 minutes old (it is normally about 5), or the backup check stopped reporting: point-in-time restore may not be working.",
    probeMetric("database", "RestorableLagMinutes", "Maximum", FIVE_MINUTES),
    { threshold: 30, op: GREATER, periods: 3, missing: BREACHING },
  );
  alarm(
    "SnapshotStale",
    "database-snapshot-stale",
    "The newest automated database snapshot is more than 30 hours old (one is taken every night), or the backup check stopped reporting.",
    probeMetric("database", "SnapshotAgeHours", "Maximum", FIVE_MINUTES),
    { threshold: 30, op: GREATER, periods: 3, missing: BREACHING },
  );

  // ---- the API behind the shared load balancer -----------------------------------------------------------------------
  const lb = (name: string, statistic: string, period: Duration) =>
    new cloudwatch.Metric({
      namespace: "AWS/ApplicationELB",
      metricName: name,
      dimensionsMap: { LoadBalancer: props.loadBalancerFullName, TargetGroup: targetGroup.targetGroupFullName },
      statistic,
      period,
    });
  alarm("NoHealthyTarget", "api-no-healthy-target", "The API has no healthy task behind the load balancer for 3 minutes.", lb("HealthyHostCount", "Minimum", ONE_MINUTE), {
    threshold: 1,
    op: LESS,
    periods: 3,
    missing: BREACHING,
  });
  alarm(
    "TaskUnhealthy",
    "api-task-unhealthy",
    "At least one API task has failed the load balancer's health check for 5 minutes (two run, so the API is up but with no spare).",
    lb("UnHealthyHostCount", "Maximum", ONE_MINUTE),
    { threshold: 1, op: GREATER_OR_EQUAL, periods: 5, missing: NOT_BREACHING },
  );
  alarm("ServerErrors", "api-server-errors", "The API answered with 10 or more server errors (5xx) in 5 minutes.", lb("HTTPCode_Target_5XX_Count", "Sum", FIVE_MINUTES), {
    threshold: 10,
    op: GREATER_OR_EQUAL,
    periods: 1,
    missing: NOT_BREACHING,
  });
  alarm(
    "ConnectErrors",
    "api-connect-errors",
    "The load balancer could not connect to an API task 5 or more times in 5 minutes.",
    lb("TargetConnectionErrorCount", "Sum", FIVE_MINUTES),
    { threshold: 5, op: GREATER_OR_EQUAL, periods: 1, missing: NOT_BREACHING },
  );
  alarm("Slow", "api-slow", "The API's 95th-percentile response time was over 2 seconds for 15 minutes in a row.", lb("TargetResponseTime", "p95", FIVE_MINUTES), {
    threshold: 2,
    op: GREATER,
    periods: 3,
    missing: NOT_BREACHING,
  });

  // ---- the tasks -----------------------------------------------------------------------------------------------------
  alarm(
    "ApiCpuHigh",
    "api-cpu-high",
    "The API tasks' average CPU was 85 % or more for 15 minutes.",
    apiService.metricCpuUtilization({ period: FIVE_MINUTES, statistic: "Average" }),
    { threshold: 85, op: GREATER_OR_EQUAL, periods: 3, missing: NOT_BREACHING },
  );
  alarm(
    "ApiMemoryHigh",
    "api-memory-high",
    "The API tasks' average memory use was 85 % or more for 15 minutes.",
    apiService.metricMemoryUtilization({ period: FIVE_MINUTES, statistic: "Average" }),
    { threshold: 85, op: GREATER_OR_EQUAL, periods: 3, missing: NOT_BREACHING },
  );
  alarm(
    "WorkerMemoryHigh",
    "worker-memory-high",
    "The worker's memory use was 90 % or more for 15 minutes (it peaked at 68 % in the 14 days before this alarm was set).",
    workerService.metricMemoryUtilization({ period: FIVE_MINUTES, statistic: "Average" }),
    { threshold: 90, op: GREATER_OR_EQUAL, periods: 3, missing: NOT_BREACHING },
  );

  // A task that crashes, or a deploy that rolled itself back, is not a metric: ECS reports it as an event.
  const toTopic = (message: events.RuleTargetInput) => new eventTargets.SnsTopic(topic, { message });
  new events.Rule(scope, "TaskStopped", {
    ruleName: `${prefix}-task-stopped`,
    description: "An API or worker task stopped because its container exited or it never started",
    eventPattern: {
      source: ["aws.ecs"],
      detailType: ["ECS Task State Change"],
      detail: {
        clusterArn: [cluster.clusterArn],
        lastStatus: ["STOPPED"],
        group: ["service:api", "service:worker"],
        stopCode: ["EssentialContainerExited", "TaskFailedToStart"],
      },
    },
    targets: [
      toTopic(
        events.RuleTargetInput.fromText(
          `FigBloom ${settings.stage}: ECS task stopped (${events.EventField.fromPath("$.detail.group")}): ${events.EventField.fromPath("$.detail.stopCode")}. ${events.EventField.fromPath("$.detail.stoppedReason")} Task: ${events.EventField.fromPath("$.detail.taskArn")}`,
        ),
      ),
    ],
  });
  new events.Rule(scope, "DeploymentFailed", {
    ruleName: `${prefix}-deployment-failed`,
    description: "An ECS service reported an error (a deployment failed and rolled back, or tasks cannot start)",
    eventPattern: {
      source: ["aws.ecs"],
      detailType: ["ECS Deployment State Change", "ECS Service Action"],
      resources: events.Match.prefix(`arn:aws:ecs:${stack.region}:${stack.account}:service/${cluster.clusterName}/`),
      detail: { eventType: ["ERROR"] },
    },
    targets: [
      toTopic(
        events.RuleTargetInput.fromText(
          `FigBloom ${settings.stage}: ECS ${events.EventField.fromPath("$.detail.eventName")}. ${events.EventField.fromPath("$.detail.reason")} Service: ${events.EventField.fromPath("$.resources[0]")}`,
        ),
      ),
    ],
  });

  // ---- the database --------------------------------------------------------------------------------------------------
  const db = (name: string, statistic: string, period: Duration) =>
    new cloudwatch.Metric({ namespace: "AWS/RDS", metricName: name, dimensionsMap: { DBInstanceIdentifier: dbId }, statistic, period });
  alarm("DbCpuHigh", "database-cpu-high", "The database's average CPU was 80 % or more for 15 minutes (it averages 4-5 %).", db("CPUUtilization", "Average", FIVE_MINUTES), {
    threshold: 80,
    op: GREATER_OR_EQUAL,
    periods: 3,
    missing: NOT_BREACHING,
  });
  alarm(
    "DbCreditsLow",
    "database-cpu-credits-low",
    "The database's burst CPU credits fell under 100 (the balance sits at its 576 maximum): sustained load is spending them faster than they build.",
    db("CPUCreditBalance", "Minimum", FIVE_MINUTES),
    { threshold: 100, op: LESS, periods: 3, missing: NOT_BREACHING },
  );
  alarm(
    "DbConnectionsHigh",
    "database-connections-high",
    "The database had 100 or more connections for 10 minutes (the busiest day in 14 had 11; the instance allows about 180).",
    db("DatabaseConnections", "Maximum", FIVE_MINUTES),
    { threshold: 100, op: GREATER_OR_EQUAL, periods: 2, missing: NOT_BREACHING },
  );
  alarm(
    "DbStorageLow",
    "database-storage-low",
    "The database has under 2 GiB of free storage. Storage grows on its own up to the maximum; this says it is happening, or that it cannot.",
    db("FreeStorageSpace", "Minimum", FIVE_MINUTES),
    { threshold: 2 * 1024 ** 3, op: LESS, periods: 1, missing: NOT_BREACHING },
  );
  alarm(
    "DbMemoryLow",
    "database-memory-low",
    "The database's free memory was under 200 MiB for 15 minutes (it sits near 1 GiB).",
    db("FreeableMemory", "Average", FIVE_MINUTES),
    { threshold: 200 * 1024 ** 2, op: LESS, periods: 3, missing: NOT_BREACHING },
  );
  // RDS sends its own events (failover, failure, recovery, low storage, deletion) through a topic it must be allowed to publish to.
  // Only this instance: a restore test or any other database in the account never reaches this topic.
  topic.addToResourcePolicy(
    new iam.PolicyStatement({
      sid: "RdsEvents",
      principals: [new iam.ServicePrincipal("events.rds.amazonaws.com")],
      actions: ["sns:Publish"],
      resources: [topic.topicArn],
      conditions: { StringEquals: { "aws:SourceAccount": stack.account } },
    }),
  );
  new rds.CfnEventSubscription(scope, "DbEvents", {
    snsTopicArn: topic.topicArn,
    sourceType: "db-instance",
    sourceIds: [dbId],
    eventCategories: ["availability", "failure", "failover", "low storage", "recovery", "deletion"],
    enabled: true,
  });

  new CfnOutput(scope, "AlertTopicArn", { value: topic.topicArn });
  new CfnOutput(scope, "SubscribeCommand", {
    value: `aws sns subscribe --profile figbloom-${settings.stage} --region ${settings.region} --topic-arn ${topic.topicArn} --protocol email --notification-endpoint <the team's alert address>`,
    description: "Run once after the first deploy, then confirm the e-mail AWS sends. Nobody receives alerts until this is done.",
  });
  return { topic };
}
