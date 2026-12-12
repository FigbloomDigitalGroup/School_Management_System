import { Fn } from "aws-cdk-lib";
import * as ec2 from "aws-cdk-lib/aws-ec2";
import * as elbv2 from "aws-cdk-lib/aws-elasticloadbalancingv2";
import type { Construct } from "constructs";
import { settings as prodSettings, type Settings } from "./settings.js";

/**
 * The account's shared platform, which every FigBloom app plugs into (HR, CRM, Fleet, Platform, the self-hosted
 * Supabase). It is owned by other stacks; this app only READS their CloudFormation exports. They were read from
 * the live accounts (`aws cloudformation list-exports`: production on 2026-11-24, staging on 2026-12-04). While this app
 * imports them, CloudFormation refuses to delete or change them, which is how the other apps already hold them.
 *
 *   Network-<stage>  one VPC, public and private subnets in eu-west-1a/b, one NAT gateway
 *   Edge-<stage>     one internet-facing load balancer; HTTPS:443 answers 404 unless an app's host rule matches,
 *                    HTTP:80 redirects to HTTPS; idle timeout 120 s
 *
 * Both stages were built from the same code, so an export's name is the same in each with the stage in place of "prod"
 * (checked for every name below on 2026-12-04).
 */
const exportsOf = (stage: Settings["stage"]) =>
  ({
    vpcId: `Network-${stage}:ExportsOutputRefVpc8378EB38272D6E3A`,
    privateSubnets: [
      `Network-${stage}:ExportsOutputRefVpcprivateSubnet1SubnetCEAD37168693D373`, // eu-west-1a
      `Network-${stage}:ExportsOutputRefVpcprivateSubnet2Subnet2DE7549CDF5ACE3D`, // eu-west-1b
    ],
    edgeHttpsListener: `Edge-${stage}:ExportsOutputRefLbHttpsFC95E725FABF72B9`,
    edgeSecurityGroup: `Edge-${stage}:ExportsOutputFnGetAttLbSecurityGroup89A8258DGroupId639A5917`,
  }) as const;

/** The shared VPC with its two private subnets (outbound internet through the shared NAT gateway). */
export function sharedVpc(scope: Construct, config: Settings = prodSettings): ec2.IVpc {
  const names = exportsOf(config.stage);
  return ec2.Vpc.fromVpcAttributes(scope, "SharedVpc", {
    vpcId: Fn.importValue(names.vpcId),
    vpcCidrBlock: config.platform.vpcCidr,
    availabilityZones: [...config.platform.availabilityZones],
    privateSubnetIds: names.privateSubnets.map((name) => Fn.importValue(name)),
  });
}

/** The shared load balancer's security group (immutable: this app never edits it). */
export function edgeSecurityGroup(scope: Construct, config: Settings = prodSettings): ec2.ISecurityGroup {
  return ec2.SecurityGroup.fromSecurityGroupId(scope, "EdgeLbSg", Fn.importValue(exportsOf(config.stage).edgeSecurityGroup), { mutable: false });
}

/** The shared load balancer's HTTPS listener. Apps add a certificate and a host rule to it. */
export function edgeHttpsListener(scope: Construct, securityGroup: ec2.ISecurityGroup, config: Settings = prodSettings): elbv2.IApplicationListener {
  return elbv2.ApplicationListener.fromApplicationListenerAttributes(scope, "EdgeHttps", {
    listenerArn: Fn.importValue(exportsOf(config.stage).edgeHttpsListener),
    securityGroup,
  });
}
