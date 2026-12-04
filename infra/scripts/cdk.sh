#!/bin/sh
# Runs the CDK CLI on the FigBloom API's stacks with the right profile, region and certificate. Production by default;
# STAGE=staging runs the rehearsal in the staging account (see below).
#
#   sh infra/scripts/cdk.sh diff            # always first: shows what would change
#   sh infra/scripts/cdk.sh deploy          # asks before widening any permission or network access
#   sh infra/scripts/cdk.sh synth
#
# STAGE=staging needs WEB_ORIGIN, the staging web app's address (https://..., comma-separated for more than one: the first is where
# e-mails link), and defaults the profile to figbloom-staging:
#   STAGE=staging WEB_ORIGIN=https://schools-staging.example.org sh infra/scripts/cdk.sh diff
#
# STAGE=staging NO_CERT=1 deploys the rehearsal without attaching a certificate (for the time before its DNS record exists; see
# infra/README.md, "Staging without a certificate"). Production refuses it.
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
  prod) PROFILE="${AWS_PROFILE:-figbloom-prod}"; DOMAIN=sms-api.figbloom.org; STAGE_ARGS="" ;;
  staging)
    PROFILE="${AWS_PROFILE:-figbloom-staging}"; DOMAIN=sms-api-staging.figbloom.org
    [ -n "${WEB_ORIGIN:-}" ] || { echo "STAGE=staging needs WEB_ORIGIN, the staging web app's address (https://...)." >&2; exit 64; }
    STAGE_ARGS="-c stage=staging -c webOrigin=$WEB_ORIGIN" ;;
  *) echo "STAGE must be prod or staging (got '$STAGE')." >&2; exit 64 ;;
esac

cmd="${1:-}"
[ -n "$cmd" ] || { echo "usage: sh infra/scripts/cdk.sh diff|deploy|synth [cdk options]" >&2; exit 64; }
shift

if [ "${NO_CERT:-}" = "1" ]; then
  [ "$STAGE" = "staging" ] || { echo "NO_CERT=1 is for STAGE=staging only: production always deploys with its certificate." >&2; exit 64; }
  CERT_ARGS="-c skipCertificate=true"
else
  CERT=$(aws acm list-certificates --profile "$PROFILE" --region "$REGION" --certificate-statuses ISSUED \
    --query "CertificateSummaryList[?DomainName=='$DOMAIN'].CertificateArn | [0]" --output text)
  if [ -z "$CERT" ] || [ "$CERT" = "None" ]; then
    echo "No ISSUED certificate for $DOMAIN in $REGION (infra/README.md, step 2)." >&2
    exit 1
  fi
  CERT_ARGS="-c certificateArn=$CERT"
fi

case "$cmd" in
  # CERT_ARGS and STAGE_ARGS are "-c key=value" pairs and are meant to split into words.
  # shellcheck disable=SC2086
  deploy) exec npx cdk deploy --all --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  # shellcheck disable=SC2086
  *) exec npx cdk "$cmd" --all --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS "$@" ;;
esac
