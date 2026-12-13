#!/bin/sh
# Runs the CDK CLI on the FigBloom API's stacks with the right profile, region and certificate. Production by default;
# STAGE=staging runs the rehearsal in the staging account (see below).
#
#   sh infra/scripts/cdk.sh diff            # always first: shows what would change
#   sh infra/scripts/cdk.sh deploy          # asks before widening any permission or network access
#   sh infra/scripts/cdk.sh synth
#   sh infra/scripts/cdk.sh web-release     # builds apps/web for the API and uploads it to the web stack (infra/README.md, "The web app")
#
# ALERT_EMAILS=a@x.org,b@x.org has CloudFormation subscribe those addresses to the alert topic (infra/README.md, "Alerts"). Production
# leaves it unset and subscribes once by hand: a deploy that forgets the variable would otherwise remove the subscription.
#
# STAGE=staging needs WEB_ORIGIN, the staging web app's address (https://..., comma-separated for more than one: the first is where
# e-mails link), and defaults the profile to figbloom-staging:
#   STAGE=staging WEB_ORIGIN=https://schools-staging.example.org sh infra/scripts/cdk.sh diff
#
# AWS_PROFILE defaults to figbloom-prod (figbloom-staging for staging). Region and domains match infra/lib/settings.ts
# (infra/test/stacks.test.ts checks it).
# Without a terminal (CI, an agent) the approval question cannot be answered: after reading the diff, run
# CDK_REQUIRE_APPROVAL=never sh infra/scripts/cdk.sh deploy. (The CLI refuses --require-approval twice.)
set -eu
export MSYS_NO_PATHCONV=1 # Git Bash on Windows: do not rewrite /paths in arguments

cd "$(dirname "$0")/.."
STAGE="${STAGE:-prod}"
REGION=eu-west-1
case "$STAGE" in
  prod) PROFILE="${AWS_PROFILE:-figbloom-prod}"; DOMAIN=sms-api.figbloom.org; WEB_DOMAIN=schoolmanagement.figbloom.org; STAGE_ARGS="" ;;
  staging)
    PROFILE="${AWS_PROFILE:-figbloom-staging}"; DOMAIN=sms-api-staging.figbloom.org
    [ -n "${WEB_ORIGIN:-}" ] || { echo "STAGE=staging needs WEB_ORIGIN, the staging web app's address (https://...)." >&2; exit 64; }
    WEB_DOMAIN=$(printf '%s' "${WEB_ORIGIN%%,*}" | sed 's#^https://##; s#:[0-9]*$##')
    STAGE_ARGS="-c stage=staging -c webOrigin=$WEB_ORIGIN" ;;
  *) echo "STAGE must be prod or staging (got '$STAGE')." >&2; exit 64 ;;
esac

cmd="${1:-}"
[ -n "$cmd" ] || { echo "usage: sh infra/scripts/cdk.sh diff|deploy|synth [cdk options]" >&2; exit 64; }
shift

CERT=$(aws acm list-certificates --profile "$PROFILE" --region "$REGION" --certificate-statuses ISSUED \
  --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn | [0]" --output text)
if [ -z "$CERT" ] || [ "$CERT" = "None" ]; then
  echo "No ISSUED certificate for $DOMAIN in $REGION (infra/README.md, step 2)." >&2
  exit 1
fi

# The web app's certificate lives in us-east-1 (CloudFront reads certificates only from there). Without an ISSUED one the web stack is
# left out, so the API's stacks deploy exactly as before.
WEB_CERT=$(aws acm list-certificates --profile "$PROFILE" --region us-east-1 --certificate-statuses ISSUED   --query "CertificateSummaryList[?DomainName=='$WEB_DOMAIN'].CertificateArn | [0]" --output text)
if [ -z "$WEB_CERT" ] || [ "$WEB_CERT" = "None" ]; then
  WEB_ARGS=""
  echo "Note: no ISSUED certificate for $WEB_DOMAIN in us-east-1, so SchoolsWeb-$STAGE is left out (infra/README.md, 'The web app')." >&2
else
  WEB_ARGS="-c webCertificateArn=$WEB_CERT"
fi

ALERT_ARGS=""
[ -z "${ALERT_EMAILS:-}" ] || ALERT_ARGS="-c alertEmails=$ALERT_EMAILS"

case "$cmd" in
  web-release)
    # Builds the web app for the API (the only backend the AWS site has) and uploads it: hashed files first, then the pages, then
    # CloudFront's copies are cleared. The Google keys (VITE_GOOGLE_*) are read from the environment or apps/web/.env.production.local.
    [ -n "$WEB_ARGS" ] || { echo "No web certificate: deploy the web stack first (infra/README.md, 'The web app')." >&2; exit 1; }
    ROOT=$(cd .. && { pwd -W 2>/dev/null || pwd; })
    ( cd "$ROOT" && VITE_BACKEND=api VITE_API_URL="https://$DOMAIN" npm run build --workspace @figbloom/web )
    [ -f "$ROOT/apps/web/dist/index.html" ] || { echo "The web build produced no apps/web/dist/index.html." >&2; exit 1; }
    # shellcheck disable=SC2086
    exec npx cdk deploy "SchoolsWeb-$STAGE" --profile "$PROFILE" -c certificateArn="$CERT" $STAGE_ARGS $WEB_ARGS -c webDist="$ROOT/apps/web/dist" --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  # STAGE_ARGS is two "-c key=value" pairs and is meant to split into words.
  # shellcheck disable=SC2086
  deploy) exec npx cdk deploy --all --profile "$PROFILE" -c certificateArn="$CERT" $STAGE_ARGS $WEB_ARGS $ALERT_ARGS --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  # shellcheck disable=SC2086
  *) exec npx cdk "$cmd" --all --profile "$PROFILE" -c certificateArn="$CERT" $STAGE_ARGS $WEB_ARGS $ALERT_ARGS "$@" ;;
esac
