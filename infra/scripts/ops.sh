#!/bin/sh
# Runs one operator command in the "ops" task (as the database owner) and prints its output. Production by default;
# STAGE=staging runs it in the staging account.
#
#   sh infra/scripts/ops.sh session-hmac status
#   sh infra/scripts/ops.sh release
#   BOOTSTRAP_ADMIN_EMAIL=you@example.org BOOTSTRAP_ADMIN_NAME="Your Name" FIGBLOOM_BOOTSTRAP_CONFIRM=yes \
#     sh infra/scripts/ops.sh bootstrap-admin
#   MFA_RESET_EMAIL=person@example.org MFA_RESET_REASON="who asked, who approved, why" FIGBLOOM_MFA_RESET_CONFIRM=yes \
#     sh infra/scripts/ops.sh mfa-reset
#   PLATFORM_ADMIN_ACTION=add PLATFORM_ADMIN_EMAIL=person@example.org PLATFORM_ADMIN_REASON="who asked, who approved, why" \
#   FIGBLOOM_PLATFORM_ADMIN_CONFIRM=yes sh infra/scripts/ops.sh platform-admin
#   DEMO_SCHOOL_SLUG=kijani-ridge FIGBLOOM_DEMO_LOGINS_CONFIRM=yes DEMO_LOGINS='[{"login_id":"TC-0001","role":"teacher","name":"..."}]' #     sh infra/scripts/ops.sh demo-logins
#
# Commands: infra/api/entrypoint.mjs. Output also stays in the /figbloom/schools-api/ops log group (kept 7 days).
# Starting a task needs iam:PassRole on the ops roles; the Deployer role lacks it, so use a deploy instead:
#   sh infra/scripts/cdk.sh deploy -c opsRun="<command>"   (infra/README.md, Operator commands)
# Only the bootstrap, mfa-reset, platform-admin, demo-logins, legacy-school and restore-check variables are passed through; never pass a secret here (task
# overrides are visible to anyone who can describe the task). The one exception is legacy-school's LEGACY_ADMIN_PASSWORD_HASH, a bcrypt hash.
set -eu
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: do not rewrite /figbloom/... into a Windows path

[ $# -gt 0 ] || { echo "usage: sh infra/scripts/ops.sh <command> [args]" >&2; exit 64; }
STAGE="${STAGE:-prod}"
case "$STAGE" in
  prod) PROFILE="${AWS_PROFILE:-figbloom-prod}" ;;
  staging) PROFILE="${AWS_PROFILE:-figbloom-staging}" ;;
  *) echo "STAGE must be prod or staging (got '$STAGE')." >&2; exit 64 ;;
esac
REGION=eu-west-1
aws_() { aws --profile "$PROFILE" --region "$REGION" "$@"; }
output() {
  aws_ cloudformation describe-stacks --stack-name "SchoolsApi-$STAGE" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text
}

CLUSTER=$(output ClusterName)
TASK_DEF=$(output OpsTaskDefinition)
SUBNETS=$(output OpsSubnets)
SG=$(output OpsSecurityGroup)
LOG_GROUP=$(output OpsLogGroup)

OVERRIDES=$(node -e '
  const env = ["BOOTSTRAP_ADMIN_EMAIL", "BOOTSTRAP_ADMIN_NAME", "FIGBLOOM_BOOTSTRAP_CONFIRM", "MFA_RESET_EMAIL", "MFA_RESET_REASON", "FIGBLOOM_MFA_RESET_CONFIRM", "PLATFORM_ADMIN_ACTION", "PLATFORM_ADMIN_EMAIL", "PLATFORM_ADMIN_NAME", "PLATFORM_ADMIN_REASON", "FIGBLOOM_PLATFORM_ADMIN_CONFIRM", "DEMO_SCHOOL_SLUG", "DEMO_LOGINS", "FIGBLOOM_DEMO_LOGINS_CONFIRM", "DEMO_ACTIVATE_SCHOOL", "DEMO_STEP_CODE", "LEGACY_SCHOOL_NAME", "LEGACY_SCHOOL_SLUG", "LEGACY_ORGANIZATION_NAME", "LEGACY_ADMIN_EMAIL", "LEGACY_ADMIN_NAME", "LEGACY_ADMIN_PASSWORD_HASH", "LEGACY_SCHOOL_REASON", "FIGBLOOM_LEGACY_SCHOOL_CONFIRM", "RESTORE_CHECK_HOST"]
    .filter((n) => process.env[n])
    .map((name) => ({ name, value: process.env[name] }));
  console.log(JSON.stringify({ containerOverrides: [{ name: "ops", command: process.argv.slice(1), environment: env }] }));
' "$@")

TASK=$(aws_ ecs run-task --cluster "$CLUSTER" --task-definition "$TASK_DEF" --launch-type FARGATE \
  --network-configuration "awsvpcConfiguration={subnets=[$SUBNETS],securityGroups=[$SG],assignPublicIp=DISABLED}" \
  --overrides "$OVERRIDES" --query 'tasks[0].taskArn' --output text)
echo "started ${TASK##*/}; waiting for it to finish..." >&2
aws_ ecs wait tasks-stopped --cluster "$CLUSTER" --tasks "$TASK"

aws_ logs get-log-events --log-group-name "$LOG_GROUP" --log-stream-name "ops/ops/${TASK##*/}" \
  --start-from-head --query 'events[].message' --output text | tr '\t' '\n'
EXIT=$(aws_ ecs describe-tasks --cluster "$CLUSTER" --tasks "$TASK" \
  --query "tasks[0].containers[?name=='ops'].exitCode | [0]" --output text)
echo "exit $EXIT" >&2
[ "$EXIT" = "0" ]
