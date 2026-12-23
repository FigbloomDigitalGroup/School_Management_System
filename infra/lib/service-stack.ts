import { CfnOutput, Duration, IgnoreMode, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import { DockerImageAsset, Platform } from "aws-cdk-lib/aws-ecr-assets";
import * as ecs from "aws-cdk-lib/aws-ecs";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import type { Construct } from "constructs";
import type { DataStack } from "./data-stack.js";
import { addMonitoring } from "./monitoring.js";
import { addOpsRun, type OpsRun } from "./ops-run.js";
import { edgeHttpsListener, edgeSecurityGroup, sharedVpc } from "./platform.js";
import { settings as prodSettings, type Settings } from "./settings.js";

export interface ServiceStackProps extends StackProps {
  data: DataStack;
  /** The stage's settings (lib/settings.ts). Omitted: production. */
  config?: Settings;
  /**
   * ACM certificate for settings.apiDomain, ISSUED, in settings.region. Omitted only for the staging rehearsal that has no DNS
   * record yet (bin/figbloom-api.ts allows that for staging only): the host rule is still created, the certificate is not
   * attached, and a later deploy with the certificate adds it.
   */
  certificateArn?: string;
  /** The repository root (the image's build context). */
  repoRoot: string;
  /** One operator command to run during this deploy (`-c opsRun=...`, lib/ops-run.ts). */
  opsRun?: OpsRun;
  /** Alarms, the alert topic and the one-minute probe (lib/monitoring.ts). On unless `false`. */
  monitoring?: boolean;
  /** Addresses CloudFormation subscribes to the alert topic. Production leaves this empty and subscribes by hand (lib/monitoring.ts). */
  alertEmails?: readonly string[];
}

/**
 * The running parts: one image, three uses.
 *   API service      in the shared private subnets, reached through the shared load balancer by host name
 *   worker service   no inbound traffic
 *   ops task         for bootstrap-admin and session-hmac: by hand (infra/scripts/ops.sh, needs iam:PassRole)
 *                    or during a deploy (-c opsRun=..., lib/ops-run.ts)
 * Every API and worker task first runs the image's `release` command as an init container (migrate, role
 * passwords, session-mint key). The serving container starts only if that succeeded, and it never receives
 * the owner's credentials (apps/api: the serving process must not hold them).
 */
export class ServiceStack extends Stack {
  constructor(scope: Construct, id: string, props: ServiceStackProps) {
    super(scope, id, props);
    const { data } = props;
    const settings = props.config ?? prodSettings;
    const vpc = sharedVpc(this, settings);
    const privateSubnets = { subnets: vpc.privateSubnets };
    const immutable = (id: string, group: ec2.ISecurityGroup) =>
      // Used through immutable references so nothing here writes rules into the data stack (a cross-stack cycle).
      ec2.SecurityGroup.fromSecurityGroupId(this, id, group.securityGroupId, { mutable: false });

    const image = ecs.ContainerImage.fromDockerImageAsset(
      new DockerImageAsset(this, "ApiImage", {
        directory: props.repoRoot,
        file: "infra/api/Dockerfile",
        platform: Platform.LINUX_AMD64,
        ignoreMode: IgnoreMode.DOCKER,
      }),
    );

    const cluster = new ecs.Cluster(this, "Cluster", { vpc, clusterName: `figbloom-${settings.component}-${settings.stage}` });

    const logGroup = (id: string, suffix: string, days: number) =>
      new logs.LogGroup(this, id, {
        logGroupName: `/figbloom/${settings.component}/${suffix}`,
        retention: days as logs.RetentionDays,
        removalPolicy: RemovalPolicy.RETAIN,
      });
    const apiLogs = logGroup("ApiLogs", "api", settings.logs.serviceRetentionDays);
    const workerLogs = logGroup("WorkerLogs", "worker", settings.logs.serviceRetentionDays);
    const opsLogs = logGroup("OpsLogs", "ops", settings.logs.opsRetentionDays);

    const dbEnv: Record<string, string> = {
      // Both are strict modes of the API (config.ts): staging runs with production's safety checks, not the local ones.
      APP_ENV: settings.stage === "prod" ? "production" : "staging",
      NODE_ENV: "production",
      DB_HOST: data.db.dbInstanceEndpointAddress,
      DB_PORT: data.db.dbInstanceEndpointPort,
      DB_NAME: settings.database.name,
    };
    // File storage (infra/README.md, "File storage (S3)"). Only the processes that touch files get the bucket's name:
    // the API (signed upload/download links, checking and deleting files) and the worker (export files). The release
    // and operator commands never do. There are NO access keys: the API's code takes temporary credentials from its
    // task role, which ECS exposes to the container (AWS_CONTAINER_CREDENTIALS_RELATIVE_URI).
    const filesEnv: Record<string, string> = {
      S3_BUCKET: data.filesBucket.bucketName,
      S3_REGION: settings.region,
    };
    const secret = ecs.Secret.fromSecretsManager;
    const ownerSecrets = {
      OWNER_DB_USERNAME: secret(data.ownerSecret, "username"),
      OWNER_DB_PASSWORD: secret(data.ownerSecret, "password"),
      APP_DB_PASSWORD: secret(data.appDbPassword),
      WORKER_DB_PASSWORD: secret(data.workerDbPassword),
      SESSION_MINT_HMAC_KEY: secret(data.sessionMintHmacKey),
    };

    const taskDefinition = (id: string, family: string, cpu: number, memoryLimitMiB: number) =>
      new ecs.FargateTaskDefinition(this, id, {
        family,
        cpu,
        memoryLimitMiB,
        runtimePlatform: {
          cpuArchitecture: ecs.CpuArchitecture.X86_64,
          operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
        },
      });
    const linuxParameters = (id: string) => new ecs.LinuxParameters(this, id, { initProcessEnabled: true });
    const addRelease = (td: ecs.FargateTaskDefinition, prefix: string) =>
      td.addContainer("release", {
        image,
        command: ["release"],
        essential: false,
        environment: dbEnv,
        secrets: ownerSecrets,
        linuxParameters: linuxParameters(`${prefix}ReleaseLinux`),
        logging: ecs.LogDrivers.awsLogs({ logGroup: opsLogs, streamPrefix: `release-${prefix.toLowerCase()}` }),
      });

    // ---- API --------------------------------------------------------------------------------------------
    // The shared load balancer keeps idle connections for 120 s; the API must keep them longer, or it closes
    // a connection the balancer is about to reuse and the client gets a 502.
    const keepAliveMs = (settings.platform.loadBalancerIdleTimeoutSeconds + 5) * 1000;
    const apiTd = taskDefinition("ApiTask", `figbloom-${settings.component}`, settings.api.cpu, settings.api.memoryMiB);
    const apiRelease = addRelease(apiTd, "Api");
    const api = apiTd.addContainer("api", {
      image,
      command: ["api"],
      essential: true,
      environment: {
        ...dbEnv,
        ...filesEnv,
        API_HOST: "0.0.0.0",
        API_PORT: String(settings.api.port),
        RUNTIME_ROLE: "figbloom_app",
        APPLICATION_NAME: "figbloom-api",
        POOL_MAX: String(settings.api.poolMax),
        CORS_ALLOWED_ORIGINS: settings.webOrigins.join(","),
        // TLS ends at the shared load balancer, which redirects HTTP to HTTPS for every host.
        HSTS_ENABLED: "true",
        // The load balancer adds the client's address to X-Forwarded-For; trust exactly that one hop, from inside the VPC.
        API_TRUST_PROXY_HOPS: "1",
        API_TRUST_PROXY_CIDRS: settings.platform.vpcCidr,
        // Two-step is optional: nobody is forced to set it up, and a person who turns it on is asked for the code at every sign-in
        // (apps/api/docs/MFA-DESIGN.md, "Optional mode"). "enforce" brings back the role-based rule; "off" is refused here.
        MFA_ENFORCEMENT: "optional",
        // E-mail through Resend (on once RESEND_API_KEY holds a real key). Account links open the web app, which
        // must be the API build by then: until the switch these links reach the Supabase site and do not work.
        ACCOUNT_EMAIL_FROM: settings.email.accountFrom,
        ACCOUNT_LINK_BASE_URL: settings.webOrigins[0],
        EMAIL_FROM: settings.email.billingFrom,
        MPESA_CALLBACK_URL: `https://${settings.apiDomain}/v1/mpesa/callback`,
        SERVER_KEEP_ALIVE_TIMEOUT_MS: String(keepAliveMs),
        SERVER_HEADERS_TIMEOUT_MS: String(keepAliveMs + 1000),
        // ECS takes the task out of the load balancer (deregistration delay) before it sends SIGTERM,
        // so a short drain is enough. Hard limit must exceed grace + drain (the API checks).
        SHUTDOWN_DRAIN_DELAY_MS: "5000",
        SHUTDOWN_GRACE_MS: "10000",
        SHUTDOWN_HARD_TIMEOUT_MS: "20000",
      },
      secrets: {
        APP_DB_PASSWORD: secret(data.appDbPassword),
        SESSION_MINT_HMAC_KEY: secret(data.sessionMintHmacKey),
        IDEMPOTENCY_FINGERPRINT_KEY: secret(data.idempotencyFingerprintKey),
        MFA_ENCRYPTION_KEY: secret(data.mfaEncryptionKey),
        MPESA_CREDENTIALS_KEY: secret(data.mpesaCredentialsKey),
        MPESA_CALLBACK_SECRET: secret(data.mpesaCallbackSecret),
        RESEND_API_KEY: secret(data.resendApiKey),
        // Texts to parents through Celcom Africa (apps/api/docs/SMS.md). Empty fields = SMS off.
        CELCOM_SMS_CONFIG: secret(data.smsCelcom),
      },
      portMappings: [{ containerPort: settings.api.port }],
      stopTimeout: Duration.seconds(30),
      linuxParameters: linuxParameters("ApiLinux"),
      logging: ecs.LogDrivers.awsLogs({ logGroup: apiLogs, streamPrefix: "api" }),
    });
    api.addContainerDependencies({ container: apiRelease, condition: ecs.ContainerDependencyCondition.SUCCESS });

    // What the API may do to files: only inside tenants/ (every key the API makes starts with tenants/<school id>/).
    // Get covers the signed download links and the size check after an upload; Put the signed upload links; Delete
    // removing a file. The bucket-level List is not for listing (the API never lists): without it S3 answers 403 where a
    // key does not exist, and "finish upload" before the bytes arrived would say "could not verify" instead of 404.
    // The release container runs under this same task role (ECS has one role per task) but never reads S3_BUCKET.
    const fileObjects = data.filesBucket.arnForObjects("tenants/*");
    apiTd.addToTaskRolePolicy(
      new iam.PolicyStatement({ sid: "TenantFiles", actions: ["s3:GetObject", "s3:PutObject", "s3:DeleteObject"], resources: [fileObjects] }),
    );
    apiTd.addToTaskRolePolicy(
      new iam.PolicyStatement({ sid: "MissingKeysAre404", actions: ["s3:ListBucket"], resources: [data.filesBucket.bucketArn] }),
    );

    const apiService = new ecs.FargateService(this, "ApiService", {
      cluster,
      serviceName: "api",
      taskDefinition: apiTd,
      desiredCount: settings.api.desiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      assignPublicIp: false,
      vpcSubnets: privateSubnets,
      securityGroups: [immutable("ApiSgRef", data.apiSg)],
      healthCheckGracePeriod: Duration.seconds(90),
      circuitBreaker: { enable: true, rollback: true },
    });

    // Plug into the shared load balancer the way the other apps do: our certificate on its HTTPS listener,
    // and a rule that sends our host name to our tasks. Every other host is untouched.
    const edgeSg = edgeSecurityGroup(this, settings);
    const listener = edgeHttpsListener(this, edgeSg, settings);
    if (props.certificateArn) {
      new elbv2.ApplicationListenerCertificate(this, "Certificate", {
        listener,
        certificates: [elbv2.ListenerCertificate.fromArn(props.certificateArn)],
      });
    }
    const targets = new elbv2.ApplicationTargetGroup(this, "ApiTargets", {
      vpc,
      port: settings.api.port,
      protocol: elbv2.ApplicationProtocol.HTTP,
      targetType: elbv2.TargetType.IP,
      deregistrationDelay: Duration.seconds(30),
      healthCheck: {
        // Ready = database reachable AND the session-mint key matches (apps/api/docs/OPERATIONS.md).
        path: "/readyz",
        healthyHttpCodes: "200",
        interval: Duration.seconds(15),
        timeout: Duration.seconds(5),
        healthyThresholdCount: 2,
        unhealthyThresholdCount: 3,
      },
    });
    const hostRule = new elbv2.ApplicationListenerRule(this, "HostRule", {
      listener,
      priority: settings.platform.listenerRulePriority,
      conditions: [elbv2.ListenerCondition.hostHeaders([settings.apiDomain])],
      action: elbv2.ListenerAction.forward([targets]),
    });
    apiService.attachToApplicationTargetGroup(targets);
    // ECS refuses a target group that no load balancer uses yet: create the rule first.
    apiService.node.addDependency(hostRule);
    // Both directions are needed. The shared load balancer's security group allows NO outbound traffic by default:
    // each app adds its own rule (HR: 3001, CRM: 3000). Without it the balancer cannot reach the tasks (504) and the
    // first deployment's circuit breaker rolls the service back (seen 2026-11-24).
    new ec2.CfnSecurityGroupIngress(this, "EdgeToApi", {
      groupId: data.apiSg.securityGroupId,
      sourceSecurityGroupId: edgeSg.securityGroupId,
      ipProtocol: "tcp",
      fromPort: settings.api.port,
      toPort: settings.api.port,
      description: "API port from the shared load balancer only",
    });
    new ec2.CfnSecurityGroupEgress(this, "EdgeEgressToApi", {
      groupId: edgeSg.securityGroupId,
      destinationSecurityGroupId: data.apiSg.securityGroupId,
      ipProtocol: "tcp",
      fromPort: settings.api.port,
      toPort: settings.api.port,
      description: "Shared load balancer to the Schools API",
    });

    // ---- worker -----------------------------------------------------------------------------------------
    const workerTd = taskDefinition("WorkerTask", `figbloom-${settings.component}-worker`, settings.worker.cpu, settings.worker.memoryMiB);
    const workerRelease = addRelease(workerTd, "Worker");
    const worker = workerTd.addContainer("worker", {
      image,
      command: ["worker"],
      essential: true,
      environment: { ...dbEnv, ...filesEnv },
      secrets: {
        WORKER_DB_PASSWORD: secret(data.workerDbPassword),
        MPESA_CREDENTIALS_KEY: secret(data.mpesaCredentialsKey),
        // The worker sends announcement texts (job announcement.sms).
        CELCOM_SMS_CONFIG: secret(data.smsCelcom),
      },
      stopTimeout: Duration.seconds(30),
      linuxParameters: linuxParameters("WorkerLinux"),
      logging: ecs.LogDrivers.awsLogs({ logGroup: workerLogs, streamPrefix: "worker" }),
    });
    worker.addContainerDependencies({ container: workerRelease, condition: ecs.ContainerDependencyCondition.SUCCESS });
    // The worker's `export.generate` job (apps/api src/modules/reporting/exportService.ts) writes the finished export
    // file with putObject and nothing else: it never reads, deletes or lists. Download links are made by the API.
    workerTd.addToTaskRolePolicy(new iam.PolicyStatement({ sid: "WriteExportFiles", actions: ["s3:PutObject"], resources: [fileObjects] }));
    const workerService = new ecs.FargateService(this, "WorkerService", {
      cluster,
      serviceName: "worker",
      taskDefinition: workerTd,
      desiredCount: settings.worker.desiredCount,
      minHealthyPercent: 100,
      maxHealthyPercent: 200,
      assignPublicIp: false,
      vpcSubnets: privateSubnets,
      securityGroups: [immutable("WorkerSgRef", data.workerSg)],
      circuitBreaker: { enable: true, rollback: true },
    });

    // ---- alerts ----------------------------------------------------------------------------------------------
    if (props.monitoring !== false) {
      addMonitoring(this, {
        settings,
        cluster,
        apiService,
        workerService,
        targetGroup: targets,
        loadBalancerFullName: targets.firstLoadBalancerFullName,
        alertEmails: props.alertEmails,
      });
    }

    // ---- operator task (no service; run with infra/scripts/ops.sh) ---------------------------------------
    const opsTd = taskDefinition("OpsTask", `figbloom-${settings.component}-ops`, 256, 512);
    opsTd.addContainer("ops", {
      image,
      command: ["session-hmac", "status"],
      essential: true,
      environment: dbEnv,
      secrets: ownerSecrets,
      linuxParameters: linuxParameters("OpsLinux"),
      logging: ecs.LogDrivers.awsLogs({ logGroup: opsLogs, streamPrefix: "ops" }),
    });
    if (props.opsRun) {
      addOpsRun(this, {
        run: props.opsRun,
        cluster,
        taskDefinition: opsTd,
        containerName: "ops",
        subnets: vpc.privateSubnets,
        securityGroupId: data.opsSg.securityGroupId,
      });
    }

    new CfnOutput(this, "ApiUrl", { value: `https://${settings.apiDomain}` });
    new CfnOutput(this, "DnsNote", {
      value: `${settings.apiDomain} CNAME -> the LoadBalancerDns output of the Edge-${settings.stage} stack`,
    });
    new CfnOutput(this, "ClusterName", { value: cluster.clusterName });
    new CfnOutput(this, "OpsTaskDefinition", { value: opsTd.family });
    new CfnOutput(this, "OpsSubnets", { value: vpc.privateSubnets.map((s) => s.subnetId).join(",") });
    new CfnOutput(this, "OpsSecurityGroup", { value: data.opsSg.securityGroupId });
    new CfnOutput(this, "OpsLogGroup", { value: opsLogs.logGroupName });
  }
}
