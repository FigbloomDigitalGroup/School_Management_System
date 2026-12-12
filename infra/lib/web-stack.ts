import { CfnOutput, Duration, RemovalPolicy, Size, Stack, type StackProps } from "aws-cdk-lib";
import * as acm from "aws-cdk-lib/aws-certificatemanager";
import * as cloudfront from "aws-cdk-lib/aws-cloudfront";
import * as origins from "aws-cdk-lib/aws-cloudfront-origins";
import * as s3 from "aws-cdk-lib/aws-s3";
import * as s3deploy from "aws-cdk-lib/aws-s3-deployment";
import type { Construct } from "constructs";
import { settings as prodSettings, type Settings } from "./settings.js";
import {
  CACHE_CONTROL, NOINDEX_PATTERNS, contentSecurityPolicy, securityHeaders, spaRewriteFunctionCode, webDomainOf,
} from "./web-headers.js";

export interface WebStackProps extends StackProps {
  /** Defaults to production's settings. */
  readonly config?: Settings;
  /**
   * An ISSUED certificate for the web address, in **us-east-1** (CloudFront reads certificates only from there, whatever region the
   * stack is in). infra/scripts/cdk.sh finds it by name; see infra/README.md "The web app".
   */
  readonly certificateArn: string;
  /**
   * The built web app (`apps/web/dist`). Given, the stack also uploads it (hashed assets first, then the pages) and clears
   * CloudFront's copies. Not given, the stack makes only the bucket and the distribution: the first deploy, which is where the
   * address to point DNS at comes from.
   */
  readonly distDir?: string;
}

/** The stack's name for a stage, which follows the account's convention (<Component>-<stage>). */
export const webStackName = (config: Pick<Settings, "stage">) => `SchoolsWeb-${config.stage}`;

/**
 * The web app (`apps/web`, built for the API: `VITE_BACKEND=api`) served from AWS instead of Vercel: a private S3 bucket behind
 * CloudFront, at the stage's web address (`settings.webOrigins[0]`, which is also the address the API allows and e-mails link to).
 *
 *  - The bucket is private; only this distribution can read it (origin access control). Nothing is public, there is no website
 *    endpoint, and plain HTTP is refused.
 *  - A viewer-request function sends every path with no file extension to `index.html` (the app routes on the client) and keeps the
 *    short addresses of the policy pages (lib/web-headers.ts). A path with an extension is a file, and a missing one is a 404.
 *  - The headers of apps/web/vercel.json (HSTS, frame, nosniff, referrer, Content-Security-Policy) are sent on every response, and
 *    `X-Robots-Tag: noindex` on the sign-in, invitation and signed-in pages.
 *  - The stack holds no data that cannot be rebuilt from `apps/web`: it is a cache of a build. Production's bucket is still kept on
 *    deletion, so a mistaken teardown does not take the live site's files with it.
 *
 * DNS is at the figbloom.org DNS host (cloudoon, not Route 53), so the stack makes no DNS record: it prints the name to point the
 * address at (`DistributionDomainName`), exactly as the API's address is a CNAME to the shared load balancer.
 */
export class WebStack extends Stack {
  readonly bucket: s3.Bucket;
  readonly distribution: cloudfront.Distribution;

  constructor(scope: Construct, id: string, props: WebStackProps) {
    super(scope, id, props);
    const config = props.config ?? prodSettings;
    const domain = webDomainOf(config);
    const keep = config.stage === "prod";

    this.bucket = new s3.Bucket(this, "SiteBucket", {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      objectOwnership: s3.ObjectOwnership.BUCKET_OWNER_ENFORCED,
      removalPolicy: keep ? RemovalPolicy.RETAIN : RemovalPolicy.DESTROY,
      autoDeleteObjects: !keep,
    });

    const csp = contentSecurityPolicy(config, this.account);
    const headers = securityHeaders(csp);
    const policyFor = (id: string, extra: cloudfront.ResponseCustomHeader[] = []) =>
      new cloudfront.ResponseHeadersPolicy(this, id, {
        comment: `Figbloom Schools web (${config.stage}): security headers`,
        securityHeadersBehavior: {
          strictTransportSecurity: { accessControlMaxAge: Duration.seconds(63072000), includeSubdomains: true, preload: true, override: true },
          frameOptions: { frameOption: cloudfront.HeadersFrameOption.DENY, override: true },
          contentTypeOptions: { override: true },
          referrerPolicy: { referrerPolicy: cloudfront.HeadersReferrerPolicy.STRICT_ORIGIN_WHEN_CROSS_ORIGIN, override: true },
          contentSecurityPolicy: { contentSecurityPolicy: headers.contentSecurityPolicy, override: true },
        },
        customHeadersBehavior: {
          customHeaders: [{ header: "Supports-Loading-Mode", value: headers.supportsLoadingMode, override: true }, ...extra],
        },
      });
    const pagesPolicy = policyFor("HeadersPolicy");
    const noindexPolicy = policyFor("NoindexHeadersPolicy", [{ header: "X-Robots-Tag", value: "noindex, nofollow", override: true }]);

    const rewrite = new cloudfront.Function(this, "RewriteFunction", {
      comment: `Figbloom Schools web (${config.stage}): a path with no file extension is a page of the app (index.html)`,
      runtime: cloudfront.FunctionRuntime.JS_2_0,
      code: cloudfront.FunctionCode.fromInline(spaRewriteFunctionCode()),
    });
    const origin = origins.S3BucketOrigin.withOriginAccessControl(this.bucket);
    const common = {
      origin,
      viewerProtocolPolicy: cloudfront.ViewerProtocolPolicy.REDIRECT_TO_HTTPS,
      allowedMethods: cloudfront.AllowedMethods.ALLOW_GET_HEAD,
      compress: true,
    };
    // Pages change with every release, so CloudFront keeps none of them; the files below are named by their content, or change rarely.
    const page = {
      ...common,
      cachePolicy: cloudfront.CachePolicy.CACHING_DISABLED,
      functionAssociations: [{ function: rewrite, eventType: cloudfront.FunctionEventType.VIEWER_REQUEST }],
    };
    const file = { ...common, cachePolicy: cloudfront.CachePolicy.CACHING_OPTIMIZED, responseHeadersPolicy: pagesPolicy };

    this.distribution = new cloudfront.Distribution(this, "Distribution", {
      comment: `Figbloom Schools web (${config.stage}): ${domain}`,
      domainNames: [domain],
      certificate: acm.Certificate.fromCertificateArn(this, "Certificate", props.certificateArn),
      defaultRootObject: "index.html",
      minimumProtocolVersion: cloudfront.SecurityPolicyProtocol.TLS_V1_2_2021,
      httpVersion: cloudfront.HttpVersion.HTTP2_AND_3,
      // North America, Europe, Asia, the Middle East and Africa: the schools are in Kenya, which the cheaper class (no Africa) serves from Europe.
      priceClass: cloudfront.PriceClass.PRICE_CLASS_200,
      defaultBehavior: { ...page, responseHeadersPolicy: pagesPolicy },
      additionalBehaviors: {
        ...Object.fromEntries(NOINDEX_PATTERNS.map((pattern) => [pattern, { ...page, responseHeadersPolicy: noindexPolicy }])),
        "/assets/*": file,
        "/images/*": file,
        "/portals/*": file,
      },
      // Only a missing FILE reaches here (a page is rewritten to index.html before S3 is asked). S3 answers 403 for a key that is not
      // there (the role may not list the bucket), so both become a plain 404 that the app's own not-found page can show.
      errorResponses: [403, 404].map((httpStatus) => ({
        httpStatus,
        responseHttpStatus: 404,
        responsePagePath: "/404.html",
        ttl: Duration.seconds(10),
      })),
    });

    if (props.distDir) {
      // Hashed assets first, so a page that names a new file never reaches a visitor before the file does; the pages last, with the
      // clearing of CloudFront's copies. Nothing is pruned: a visitor with the app open still asks for last release's file names.
      const source = s3deploy.Source.asset(props.distDir);
      const common = { destinationBucket: this.bucket, prune: false, memoryLimit: 512, ephemeralStorageSize: Size.gibibytes(1) };
      const assets = new s3deploy.BucketDeployment(this, "DeployAssets", {
        ...common, sources: [source], exclude: ["*"], include: ["assets/*"], cacheControl: [s3deploy.CacheControl.fromString(CACHE_CONTROL.immutable)],
      });
      const images = new s3deploy.BucketDeployment(this, "DeployImages", {
        ...common, sources: [source], exclude: ["*"], include: ["images/*", "portals/*"], cacheControl: [s3deploy.CacheControl.fromString(CACHE_CONTROL.images)],
      });
      const pages = new s3deploy.BucketDeployment(this, "DeployPages", {
        ...common,
        sources: [source],
        exclude: ["assets/*", "images/*", "portals/*"],
        cacheControl: [s3deploy.CacheControl.fromString(CACHE_CONTROL.pages)],
        distribution: this.distribution,
        distributionPaths: ["/*"],
      });
      pages.node.addDependency(assets, images);
    }

    new CfnOutput(this, "WebAddress", { value: `https://${domain}`, description: "The address the web app answers at" });
    new CfnOutput(this, "DistributionDomainName", {
      value: this.distribution.distributionDomainName,
      description: `Make ${domain} a CNAME to this name at the figbloom.org DNS host (cloudoon)`,
    });
    new CfnOutput(this, "DistributionId", { value: this.distribution.distributionId });
    new CfnOutput(this, "SiteBucketName", { value: this.bucket.bucketName });
  }
}
