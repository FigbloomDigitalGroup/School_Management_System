import { Duration, RemovalPolicy, Stack, type StackProps } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as iam from "aws-cdk-lib/aws-iam";
import * as logs from "aws-cdk-lib/aws-logs";
import * as rds from "aws-cdk-lib/aws-rds";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as secretsmanager from "aws-cdk-lib/aws-secretsmanager";
import type { Construct } from "constructs";
import { sharedVpc } from "./platform.js";
import { settings as prodSettings, type Settings } from "./settings.js";

export interface DataStackProps extends StackProps {
  /** The stage's settings (lib/settings.ts). Omitted: production. */
  config?: Settings;
}

/**
 * Everything that holds data or secrets: PostgreSQL, the private bucket for uploaded files, the generated keys and
 * the security groups that decide who may reach the database. Kept apart from the services, with termination
 * protection, so redeploying or even deleting the service stack can never take the database or the files with it.
 * The network is the account's shared one.
 */
export class DataStack extends Stack {
  readonly db: rds.DatabaseInstance;
  /** The owner's generated credentials (JSON: username, password, ...). */
  readonly ownerSecret: secretsmanager.ISecret;
  readonly appDbPassword: secretsmanager.Secret;
  readonly workerDbPassword: secretsmanager.Secret;
  readonly sessionMintHmacKey: secretsmanager.Secret;
  readonly idempotencyFingerprintKey: secretsmanager.Secret;
  readonly mfaEncryptionKey: secretsmanager.Secret;
  /** Resend API key. Created with a random placeholder (e-mail stays off) until someone stores the real "re_..." key. */
  readonly resendApiKey: secretsmanager.Secret;
  /** Seals each school's own Daraja credentials (API + worker). Losing or changing it makes saved connections unreadable. */
  readonly mpesaCredentialsKey: secretsmanager.Secret;
  /** Shared secret in MPESA_CALLBACK_URL?token=... authenticating Daraja STK callbacks (API only). */
  readonly mpesaCallbackSecret: secretsmanager.Secret;
  /**
   * Celcom Africa SMS account (apps/api/docs/SMS.md): JSON {"apiKey","partnerId","senderId"} for the API and worker. Created with all
   * three empty (SMS off) until someone stores the real values; never in code.
   */
  readonly smsCelcom: secretsmanager.Secret;
  /** Uploaded files and generated exports. Private; only the API and worker task roles are given access (service stack). */
  readonly filesBucket: s3.Bucket;
  /** One security group per kind of task, so the database lets in exactly these. */
  readonly apiSg: ec2.SecurityGroup;
  readonly workerSg: ec2.SecurityGroup;
  readonly opsSg: ec2.SecurityGroup;

  constructor(scope: Construct, id: string, props: DataStackProps) {
    super(scope, id, props);
    const settings = props.config ?? prodSettings;
    const vpc = sharedVpc(this, settings);
    const name = (suffix: string) => `figbloom/${settings.component}/${suffix}`;

    // Tasks run in the shared private subnets and reach the internet (M-Pesa, push, ...) through the shared NAT.
    const sg = (id: string, description: string) => new ec2.SecurityGroup(this, id, { vpc, description, allowAllOutbound: true });
    this.apiSg = sg("ApiSg", "Schools API tasks (inbound only from the shared load balancer)");
    this.workerSg = sg("WorkerSg", "Schools API worker tasks (no inbound)");
    this.opsSg = sg("OpsSg", "Schools API one-off operator tasks (no inbound)");
    const dbSg = new ec2.SecurityGroup(this, "DbSg", {
      vpc,
      description: "Schools API PostgreSQL (inbound 5432 from the API, worker and operator tasks only)",
      allowAllOutbound: false,
    });
    for (const [peer, what] of [
      [this.apiSg, "API"],
      [this.workerSg, "worker"],
      [this.opsSg, "operator tasks"],
    ] as const) {
      dbSg.addIngressRule(peer, ec2.Port.tcp(5432), `PostgreSQL from the ${what}`);
    }

    const engine = rds.DatabaseInstanceEngine.postgres({ version: rds.PostgresEngineVersion.VER_16 });
    const parameterGroup = new rds.ParameterGroup(this, "DbParams", {
      engine,
      description: "Schools API PostgreSQL 16",
      parameters: {
        "rds.force_ssl": "1",
        password_encryption: "scram-sha-256",
        // Never write bound parameters (they can hold keys and personal data) into the server log.
        log_parameter_max_length: "0",
        log_parameter_max_length_on_error: "0",
      },
    });

    const db = settings.database;
    // Created here (not inside the instance) so it is kept if the stack is ever deleted: a snapshot is
    // useless without the owner's password.
    const ownerSecret = new rds.DatabaseSecret(this, "DbOwnerSecret", { username: db.owner, secretName: name("db-owner") });
    ownerSecret.applyRemovalPolicy(RemovalPolicy.RETAIN);
    this.db = new rds.DatabaseInstance(this, "Db", {
      engine,
      instanceIdentifier: db.instanceIdentifier,
      instanceType: new ec2.InstanceType(db.instanceType),
      vpc,
      vpcSubnets: { subnets: vpc.privateSubnets },
      securityGroups: [dbSg],
      publiclyAccessible: false,
      credentials: rds.Credentials.fromSecret(ownerSecret),
      databaseName: db.name,
      parameterGroup,
      multiAz: db.multiAz,
      allocatedStorage: db.storageGiB,
      maxAllocatedStorage: db.maxStorageGiB,
      storageType: rds.StorageType.GP3,
      storageEncrypted: true,
      caCertificate: rds.CaCertificate.RDS_CA_RSA2048_G1,
      backupRetention: Duration.days(db.backupRetentionDays),
      preferredBackupWindow: db.backupWindow,
      preferredMaintenanceWindow: db.maintenanceWindow,
      deleteAutomatedBackups: false,
      copyTagsToSnapshot: true,
      autoMinorVersionUpgrade: true,
      deletionProtection: db.deletionProtection,
      removalPolicy: RemovalPolicy.SNAPSHOT,
      cloudwatchLogsExports: ["postgresql"],
      cloudwatchLogsRetention: logs.RetentionDays.ONE_MONTH,
    });
    this.ownerSecret = ownerSecret;

    // Generated once and kept even if the stack is deleted. Letters and digits only, so they survive URLs
    // and the session-hmac script's "no whitespace" rule.
    const generated = (id: string, suffix: string, description: string, length: number) => {
      const secret = new secretsmanager.Secret(this, id, {
        secretName: name(suffix),
        description,
        generateSecretString: { passwordLength: length, excludePunctuation: true, includeSpace: false },
      });
      secret.applyRemovalPolicy(RemovalPolicy.RETAIN);
      return secret;
    };
    this.appDbPassword = generated("AppDbPassword", "app-db-password", "Login password of figbloom_app (the API)", 40);
    this.workerDbPassword = generated("WorkerDbPassword", "worker-db-password", "Login password of figbloom_worker (the worker)", 40);
    this.sessionMintHmacKey = generated(
      "SessionMintHmacKey",
      "session-mint-hmac-key",
      "SESSION_MINT_HMAC_KEY. Must match the database's active key; rotate only with apps/api/docs/SESSION-HMAC-PROVISIONING.md",
      64,
    );
    this.idempotencyFingerprintKey = generated("IdempotencyFingerprintKey", "idempotency-fingerprint-key", "IDEMPOTENCY_FINGERPRINT_KEY", 64);
    this.mfaEncryptionKey = generated(
      "MfaEncryptionKey",
      "mfa-encryption-key",
      "MFA_ENCRYPTION_KEY. Encrypts every user's two-step secret: changing or losing it locks everyone with two-step out",
      64,
    );
    // Not a key we can generate: the random value is a placeholder the API treats as "e-mail off" (a real key starts
    // with "re_"). Store the real one with `aws secretsmanager put-secret-value` (infra/README.md); never in code.
    this.resendApiKey = generated(
      "ResendApiKey",
      "resend-api-key",
      "RESEND_API_KEY for account and invoice e-mail. Placeholder until the real re_... key is stored; then redeploy the api service",
      32,
    );
    this.mpesaCredentialsKey = generated(
      "MpesaCredentialsKey",
      "mpesa-credentials-key",
      "MPESA_CREDENTIALS_KEY. Encrypts each school's own Daraja keys: losing or changing it makes saved connections unreadable",
      64,
    );
    this.mpesaCallbackSecret = generated(
      "MpesaCallbackSecret",
      "mpesa-callback-secret",
      "MPESA_CALLBACK_SECRET. Authenticates Safaricom Daraja callbacks on /v1/mpesa/callback",
      64,
    );
    // Not generated either: Figbloom's one Celcom Africa account, sent from one shared sender ID. The placeholder has the three
    // fields empty, which the API treats as "SMS off". Store the real JSON with `aws secretsmanager put-secret-value`
    // (infra/README.md, "Turning on SMS"); the random "placeholder" field is ignored.
    this.smsCelcom = new secretsmanager.Secret(this, "SmsCelcom", {
      secretName: name("sms-celcom"),
      description:
        "CELCOM_SMS_CONFIG for texts to parents: JSON {apiKey, partnerId, senderId}. Empty until the real values are stored; then redeploy the api and worker services",
      generateSecretString: {
        secretStringTemplate: JSON.stringify({ apiKey: "", partnerId: "", senderId: "" }),
        generateStringKey: "placeholder",
        passwordLength: 16,
        excludePunctuation: true,
        includeSpace: false,
      },
    });
    this.smsCelcom.applyRemovalPolicy(RemovalPolicy.RETAIN);

    // Files the API stores for schools (apps/api/docs/STORAGE-OWNER-TYPES.md). Nothing here is ever public: every
    // read and write goes through a signed link or the task role, and keys always start with tenants/<school id>/.
    const files = settings.files;
    this.filesBucket = new s3.Bucket(this, "FilesBucket", {
      bucketName: files.bucketNamePattern.replace("{account}", this.account).replace("{region}", this.region),
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      // Refuse any request that is not over TLS 1.2 or newer (a Deny statement in the bucket policy).
      enforceSSL: true,
      minimumTLSVersion: 1.2,
      // No ACLs at all: the bucket owner owns every object and only policies grant access.
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      // The files are the schools' records: deleting the stack (or replacing the bucket) must never delete them.
      removalPolicy: RemovalPolicy.RETAIN,
      lifecycleRules: [{ id: "abort-incomplete-multipart", abortIncompleteMultipartUploadAfter: Duration.days(files.abortIncompleteMultipartUploadDays) }],
      // The browser PUTs straight to a signed URL and GETs from a signed download link. The API's signature binds the
      // exact Content-Type and Content-Length, so the browser must be allowed to send them: allow every request header.
      cors: [
        {
          allowedOrigins: [...settings.webOrigins],
          allowedMethods: [s3.HttpMethods.PUT, s3.HttpMethods.GET, s3.HttpMethods.HEAD],
          allowedHeaders: ["*"],
          exposedHeaders: ["ETag"],
          maxAge: files.corsMaxAgeSeconds,
        },
      ],
    });

    // Signed download links only work for files GuardDuty has scanned and found clean. A file still being scanned (about
    // 2 seconds), found malicious, or that could not be scanned is refused with 403. The API's own calls (HEAD, and PUT
    // through a signed upload link) are not downloads and are not affected, nor is GuardDuty's scan.
    if (files.serveOnlyScannedClean) {
      this.filesBucket.addToResourcePolicy(
        new iam.PolicyStatement({
          sid: "SignedLinksOnlyForScannedCleanObjects",
          effect: iam.Effect.DENY,
          principals: [new iam.AnyPrincipal()],
          actions: ["s3:GetObject", "s3:GetObjectVersion"],
          resources: [this.filesBucket.arnForObjects("*")],
          conditions: {
            StringNotEquals: { "s3:ExistingObjectTag/GuardDutyMalwareScanStatus": "NO_THREATS_FOUND" },
            StringEquals: { "s3:authType": "REST-QUERY-STRING" },
          },
        }),
      );
    }
  }
}
