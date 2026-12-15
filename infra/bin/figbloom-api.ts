#!/usr/bin/env node
// The FigBloom API's infrastructure (AWS, eu-west-1): production, and a staging rehearsal of it. Runbook: infra/README.md.
//
//   sh infra/scripts/cdk.sh diff                  # production: always first
//   sh infra/scripts/cdk.sh deploy
//   STAGE=staging WEB_ORIGIN=https://<staging web address> sh infra/scripts/cdk.sh diff     # the staging account
import { App, Tags } from "aws-cdk-lib";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DataStack } from "../lib/data-stack.js";
import { opsRunFromContext } from "../lib/ops-run.js";
import { ServiceStack } from "../lib/service-stack.js";
import { isStage, settingsFor } from "../lib/settings.js";
import { WebStack, webStackName } from "../lib/web-stack.js";

const app = new App();

const stageContext: unknown = app.node.tryGetContext("stage") ?? "prod";
if (!isStage(stageContext)) throw new Error(`Unknown stage "${String(stageContext)}". Use -c stage=prod or -c stage=staging.`);
const webOrigin: string | undefined = app.node.tryGetContext("webOrigin");
const settings = settingsFor(
  stageContext,
  webOrigin
    ?.split(",")
    .map((o) => o.trim())
    .filter(Boolean),
);

const account: string | undefined = app.node.tryGetContext("account") ?? process.env.CDK_DEFAULT_ACCOUNT;
if (!account) throw new Error(`No AWS account. Run through infra/scripts/cdk.sh (it signs in with the ${settings.stage} profile), or pass -c account=<id>.`);
// A stage lives in one account. Deploying staging's stacks with production's credentials (or the reverse) would make a second,
// wrongly named copy next to the real thing, so it is refused here, before anything is built. (-c account=<id> is for the tests.)
if (account !== settings.account && app.node.tryGetContext("account") === undefined) {
  throw new Error(`Stage ${settings.stage} belongs to AWS account ${settings.account}, but the credentials are for ${account}. Sign in with the right profile.`);
}
// Addresses CloudFormation subscribes to the alert topic (lib/monitoring.ts). Production leaves it empty and subscribes once by hand.
const alertEmails = String(app.node.tryGetContext("alertEmails") ?? "")
  .split(",")
  .map((e) => e.trim())
  .filter(Boolean);
const certificateArn: string | undefined = app.node.tryGetContext("certificateArn");
// -c skipCertificate=true (NO_CERT=1 in cdk.sh) deploys the staging rehearsal WITHOUT attaching a certificate to the shared load
// balancer, for the time before its DNS record exists (infra/README.md, "Staging without a certificate"). The API is then reachable
// only by sending its host name to the load balancer with certificate checking off. Production always has its certificate.
const skipCertificate = String(app.node.tryGetContext("skipCertificate") ?? "false") === "true";
if (skipCertificate && settings.stage !== "staging") {
  throw new Error("-c skipCertificate=true is for the staging rehearsal only. Production always deploys with its certificate.");
}
if (skipCertificate && certificateArn) {
  throw new Error("Pass either -c certificateArn=<arn> or -c skipCertificate=true, not both.");
}
if (!certificateArn && !skipCertificate) {
  throw new Error(`No certificate. infra/scripts/cdk.sh finds the ISSUED certificate for ${settings.apiDomain}; or pass -c certificateArn=<arn>.`);
}
const env = { account, region: settings.region };

const data = new DataStack(app, settings.stacks.data, {
  env,
  config: settings,
  // The live system's data cannot be deleted by accident; the rehearsal's can be torn down.
  terminationProtection: settings.database.deletionProtection,
  description: `Figbloom Schools API (${settings.stage}): PostgreSQL on RDS, generated secrets, database security groups (stateful${settings.stage === "prod" ? "; termination protected" : ""})`,
});
const service = new ServiceStack(app, settings.stacks.service, {
  env,
  config: settings,
  data,
  // Undefined only for the staging rehearsal without a certificate (above).
  certificateArn,
  repoRoot: fileURLToPath(new URL("../../", import.meta.url)),
  // -c opsRun=<command>: run one operator command during this deploy (lib/ops-run.ts).
  opsRun: opsRunFromContext(app.node.tryGetContext("opsRun"), process.env),
  alertEmails,
  description: `Figbloom Schools API (${settings.stage}): image, ECS Fargate API and worker, operator task, host rule on the shared load balancer, alerts`,
});

// The web app (S3 + CloudFront, in place of Vercel). Its certificate must be in us-east-1, so it is a separate context value that
// infra/scripts/cdk.sh sets when it finds one; without it the stack is left out and the API's stacks deploy as they always did.
// -c webDist=<the built apps/web/dist> also uploads the site (infra/scripts/cdk.sh web-release does the build and passes it).
const webCertificateArn: string | undefined = app.node.tryGetContext("webCertificateArn");
const webDist: string | undefined = app.node.tryGetContext("webDist");
if (webDist && !webCertificateArn) {
  throw new Error("-c webDist needs -c webCertificateArn: the web stack needs the web address's certificate (infra/README.md, 'The web app').");
}
if (webDist && !existsSync(resolve(webDist, "index.html"))) {
  throw new Error(`No index.html in ${resolve(webDist)}. Build the web app first: infra/scripts/cdk.sh web-release does it.`);
}
const web = webCertificateArn
  ? new WebStack(app, webStackName(settings), {
      env,
      config: settings,
      certificateArn: webCertificateArn,
      distDir: webDist ? resolve(webDist) : undefined,
      // The live site's front door: deleting the stack would take the address down, so it needs a deliberate second step.
      terminationProtection: settings.stage === "prod",
      description: `Figbloom Schools web (${settings.stage}): the web app on S3 behind CloudFront, replacing Vercel`,
    })
  : undefined;

// The account's tag convention (every other stack carries these four).
Tags.of(app).add("Project", "figbloom");
Tags.of(app).add("ManagedBy", "cdk");
Tags.of(app).add("Environment", settings.stage);
Tags.of(data).add("Component", `${settings.component}-data`);
Tags.of(service).add("Component", settings.component);
if (web) Tags.of(web).add("Component", `${settings.component}-web`);
