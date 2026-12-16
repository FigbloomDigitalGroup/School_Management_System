/**
 * Every choice in one place, for each stage the app runs in. Changing a value here and deploying changes the live
 * system of that stage, so read the note beside it first.
 *
 *   prod     the live system (AWS account figbloom-prod). `settings` below is this one, and every existing import keeps
 *            working: nothing about production changes because staging exists.
 *   staging  a rehearsal in the account's staging half (account figbloom-staging): the same stacks and the same image,
 *            smaller, with its own address, so a release can be tried before it reaches production.
 *
 * A stage is chosen with `-c stage=staging` (infra/scripts/cdk.sh does it with STAGE=staging). Without it: prod.
 */
export type Stage = "prod" | "staging";

export interface Settings {
  stage: Stage;
  /** The AWS account this stage lives in. The entry point refuses to deploy it anywhere else, so staging can never land in prod. */
  account: string;
  /** Ireland, where the rest of the FigBloom platform runs. */
  region: string;
  /** Stack names and tags follow the account's convention: <Component>-<stage>, Project=figbloom. */
  stacks: { data: string; service: string };
  /** Names for secrets (figbloom/<component>/...) and log groups (/figbloom/<component>/...). The accounts are separate, so the names repeat across stages. */
  component: string;
  /** The API's public address. Its certificate is attached to the shared load balancer (infra/README.md). */
  apiDomain: string;
  /**
   * Browser origins allowed to call the API (exact origins; the API refuses wildcards). The first is also where
   * account e-mails link (accept-invite, reset-password): the web app's address once it runs on the API.
   */
  webOrigins: readonly string[];
  /** Senders for Resend. figbloom.org must be verified in Resend, or every send is refused. */
  email: { accountFrom: string; billingFrom: string };
  /** The shared platform this app plugs into (lib/platform.ts). */
  platform: {
    vpcCidr: string;
    availabilityZones: readonly string[];
    /** Idle timeout of the shared load balancer. The API's keep-alive must be longer, or idle connections end in 502s. */
    loadBalancerIdleTimeoutSeconds: number;
    /** Priority of this app's host rule on the shared HTTPS listener. Must be unique on that listener. */
    listenerRulePriority: number;
  };
  database: {
    instanceIdentifier: string;
    name: string;
    /** The RDS master user. It owns every table and runs the migrations; the API never connects as it. */
    owner: string;
    instanceType: string;
    /** A standby in a second zone. Doubles the database cost; turn on when downtime during an AWS zone failure matters. */
    multiAz: boolean;
    storageGiB: number;
    maxStorageGiB: number;
    backupRetentionDays: number;
    /** UTC. */
    backupWindow: string;
    maintenanceWindow: string;
    /** On for the live system. A rehearsal stage switches it off so it can be torn down (a final snapshot is still taken). */
    deletionProtection: boolean;
  };
  api: {
    port: number;
    desiredCount: number;
    cpu: number;
    memoryMiB: number;
    /** Per task. Budget: tasks x (pool + cancel headroom) + worker + release, well under the database's connection limit. */
    poolMax: number;
  };
  worker: { desiredCount: number; cpu: number; memoryMiB: number };
  /**
   * Private bucket for the API's uploaded files and generated exports (lib/data-stack.ts). Nothing in it is public:
   * the API hands out short-lived signed links with its task role (infra/README.md, "File storage (S3)").
   */
  files: {
    /**
     * Bucket names are global to every AWS account, so the account and region are part of the name (which also keeps the
     * stages apart). {account} and {region} are filled in by the stack. Changing this later makes a NEW bucket (the old one is
     * kept, with its files).
     */
    bucketNamePattern: string;
    /** Abandoned multipart uploads are invisible in the console and still billed: clear them after this many days. */
    abortIncompleteMultipartUploadDays: number;
    /** How long a browser may cache the CORS answer for the bucket. Browsers cap this themselves (Chrome 2 hours). */
    corsMaxAgeSeconds: number;
    /**
     * Refuse signed download links for any file GuardDuty Malware Protection has not tagged clean
     * (GuardDutyMalwareScanStatus = NO_THREATS_FOUND). Only for a stage whose bucket GuardDuty scans: on any other stage
     * nothing is ever tagged, so every download would be refused. The scan plan lives in figbloomHR-platform
     * (MalwareProtection-<stage>).
     */
    serveOnlyScannedClean: boolean;
  };
  logs: {
    /** API and worker logs. They carry error classes and codes, not request bodies. */
    serviceRetentionDays: number;
    /** Release and operator commands. bootstrap-admin prints a single-use 30-minute setup token here. */
    opsRetentionDays: number;
  };
}

/** The live system. Values read from the live account on 2026-11-24. */
const prod: Settings = {
  stage: "prod",
  account: "304550796505",
  region: "eu-west-1",
  stacks: { data: "SchoolsApiData-prod", service: "SchoolsApi-prod" },
  component: "schools-api",
  apiDomain: "sms-api.figbloom.org",
  webOrigins: ["https://schoolmanagement.figbloom.org"],
  email: {
    accountFrom: "FigBloom <no-reply@figbloom.org>",
    billingFrom: "FigBloom Billing <billing@figbloom.org>",
  },
  platform: {
    vpcCidr: "10.20.0.0/16",
    availabilityZones: ["eu-west-1a", "eu-west-1b"],
    loadBalancerIdleTimeoutSeconds: 120,
    // In use on 2026-11-24: 100, 101 (HR), 500 (CRM).
    listenerRulePriority: 300,
  },
  database: {
    instanceIdentifier: "figbloom-schools-api-prod",
    name: "figbloom_api",
    owner: "figbloom_owner",
    // 2 vCPU burstable, 2 GiB. About 200 connections.
    instanceType: "t4g.small",
    multiAz: false,
    storageGiB: 20,
    maxStorageGiB: 100,
    backupRetentionDays: 14,
    // 03:00-04:00 and Sunday 04:30-05:30 in Nairobi.
    backupWindow: "00:00-01:00",
    maintenanceWindow: "sun:01:30-sun:02:30",
    deletionProtection: true,
  },
  api: {
    port: 4100,
    // Two tasks so one can fail or be replaced without an outage.
    desiredCount: 2,
    cpu: 512,
    memoryMiB: 1024,
    // 2 tasks x (10 + 10 cancel headroom) + worker + release, well under the database's ~200.
    poolMax: 10,
  },
  worker: { desiredCount: 1, cpu: 256, memoryMiB: 512 },
  files: {
    bucketNamePattern: "figbloom-schools-api-files-{account}-{region}",
    abortIncompleteMultipartUploadDays: 7,
    corsMaxAgeSeconds: 3600,
    // GuardDuty scans this bucket (figbloomHR-platform, MalwareProtection-prod) and tags each new file in about 2 seconds.
    serveOnlyScannedClean: true,
  },
  logs: { serviceRetentionDays: 90, opsRetentionDays: 7 },
};

/**
 * The rehearsal. Same code, same shape, smaller and cheaper. Read from the staging account on 2026-12-04 (read only): its
 * shared network is Network-staging (VPC 10.10.0.0/16, private subnets in eu-west-1a and 1b) and its shared load balancer is
 * Edge-staging (idle timeout 120 s), whose HTTPS listener holds rule priorities 100, 101, 200, 201, 300, 301, 400 and 410.
 * Its export names are the production ones with "staging" for "prod" (lib/platform.ts).
 *
 * The web origin is NOT set here: staging's web address is a decision (a Vercel project of its own), so `-c webOrigin=<origin>`
 * is required (bin/figbloom-api.ts). It is where the API allows browsers from and where e-mails link to.
 */
const staging: Settings = {
  ...prod,
  stage: "staging",
  account: "374254524440",
  stacks: { data: "SchoolsApiData-staging", service: "SchoolsApi-staging" },
  apiDomain: "sms-api-staging.figbloom.org",
  webOrigins: [],
  platform: {
    vpcCidr: "10.10.0.0/16",
    availabilityZones: ["eu-west-1a", "eu-west-1b"],
    loadBalancerIdleTimeoutSeconds: 120,
    listenerRulePriority: 500,
  },
  database: {
    ...prod.database,
    instanceIdentifier: "figbloom-schools-api-staging",
    // 2 vCPU burstable, 1 GiB. Enough for one school's rehearsal: the migrations and the release run on it.
    instanceType: "t4g.micro",
    maxStorageGiB: 50,
    backupRetentionDays: 7,
    deletionProtection: false,
  },
  api: { ...prod.api, desiredCount: 1 },
  // Staging's bucket is not scanned, so nothing there is ever tagged clean.
  files: { ...prod.files, serveOnlyScannedClean: false },
  logs: { serviceRetentionDays: 30, opsRetentionDays: 7 },
};

const stages: Record<Stage, Settings> = { prod, staging };

export function isStage(value: unknown): value is Stage {
  return value === "prod" || value === "staging";
}

/**
 * The settings of one stage, with the web origins of this deploy. Staging has none of its own (see above), so it needs them;
 * prod keeps its own unless some are given.
 */
export function settingsFor(stage: Stage, webOrigins?: readonly string[]): Settings {
  const base = stages[stage];
  const origins = webOrigins && webOrigins.length > 0 ? webOrigins : base.webOrigins;
  if (origins.length === 0) {
    throw new Error(
      `No web origin for ${stage}. Pass -c webOrigin=https://<the web app's address> (comma-separated for more than one; the first is where e-mails link).`,
    );
  }
  for (const o of origins) {
    if (!/^https:\/\/[a-z0-9.-]+(:\d+)?$/i.test(o)) {
      throw new Error(`Web origin "${o}" must be an https origin with no path, for example https://schools-staging.figbloom.org`);
    }
  }
  return { ...base, webOrigins: origins };
}

/** The live system's settings, as every existing import has always read them. */
export const settings: Settings = settingsFor("prod");
