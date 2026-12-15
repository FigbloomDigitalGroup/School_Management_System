#!/bin/sh
# Runs the CDK CLI on the FigBloom API's stacks with the right profile, region and certificate. Production by default;
# STAGE=staging runs the rehearsal in the staging account (see below).
#
#   sh infra/scripts/cdk.sh diff            # always first: shows what would change (API stacks only)
#   sh infra/scripts/cdk.sh deploy          # asks before widening any permission or network access (API stacks only)
#   sh infra/scripts/cdk.sh synth
#   sh infra/scripts/cdk.sh web-diff        # diffs SchoolsWeb-$STAGE (keeps upload helpers if apps/web/dist exists)
#   sh infra/scripts/cdk.sh web-deploy      # deploys SchoolsWeb-$STAGE infra (first-time bucket/CloudFront setup)
#   sh infra/scripts/cdk.sh web-release     # builds apps/web for the API and uploads it to the web stack (infra/README.md, "The web app")
#
# ALERT_EMAILS=a@x.org,b@x.org has CloudFormation subscribe those addresses to the alert topic (infra/README.md, "Alerts"). Production
# leaves it unset and subscribes once by hand: a deploy that forgets the variable would otherwise remove the subscription.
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
  prod) PROFILE="${AWS_PROFILE:-figbloom-prod}"; DOMAIN=sms-api.figbloom.org; WEB_DOMAIN=schoolmanagement.figbloom.org; STAGE_ARGS="" ;;
  staging)
    PROFILE="${AWS_PROFILE:-figbloom-staging}"; DOMAIN=sms-api-staging.figbloom.org
    [ -n "${WEB_ORIGIN:-}" ] || { echo "STAGE=staging needs WEB_ORIGIN, the staging web app's address (https://...)." >&2; exit 64; }
    WEB_DOMAIN=$(printf '%s' "${WEB_ORIGIN%%,*}" | sed 's#^https://##; s#:[0-9]*$##')
    STAGE_ARGS="-c stage=staging -c webOrigin=$WEB_ORIGIN" ;;
  *) echo "STAGE must be prod or staging (got '$STAGE')." >&2; exit 64 ;;
esac

cmd="${1:-}"
[ -n "$cmd" ] || { echo "usage: sh infra/scripts/cdk.sh diff|deploy|synth|web-diff|web-deploy|web-release [cdk options]" >&2; exit 64; }
shift

HAS_TARGETS=0
skip_next=0
for arg in "$@"; do
  if [ "$skip_next" -eq 1 ]; then
    skip_next=0
    continue
  fi
  case "$arg" in
    -c|--context|-o|--output|--profile|--require-approval|-a|--app|-r|--role-arn|--proxy|--ca-bundle-path|--plugin|--change-set-name|--notification-arns|--parameters|--method|-m)
      skip_next=1 ;;
    --all)
      HAS_TARGETS=1 ;;
    -*) ;;
    *)
      HAS_TARGETS=1 ;;
  esac
done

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

# The web app's certificate lives in us-east-1 (CloudFront reads certificates only from there). Plain `diff`/`deploy` targets only the
# API stacks (`SchoolsApiData-$STAGE`, `SchoolsApi-$STAGE`) so deploying API changes or `-c opsRun=...` never removes the web upload
# helpers (`BucketDeployment`) added by `web-release`. Look up the web certificate only for web commands, `synth`, or explicit targets.
WEB_ARGS=""
case "$cmd" in
  web-release|web-diff|web-deploy|synth) NEED_WEB_CERT=1 ;;
  *) NEED_WEB_CERT="$HAS_TARGETS" ;;
esac
if [ "$NEED_WEB_CERT" -eq 1 ]; then
  WEB_CERT=$(aws acm list-certificates --profile "$PROFILE" --region us-east-1 --certificate-statuses ISSUED \
    --query "CertificateSummaryList[?DomainName=='$WEB_DOMAIN'].CertificateArn | [0]" --output text)
  if [ -z "$WEB_CERT" ] || [ "$WEB_CERT" = "None" ]; then
    echo "Note: no ISSUED certificate for $WEB_DOMAIN in us-east-1, so SchoolsWeb-$STAGE is left out (infra/README.md, 'The web app')." >&2
  else
    WEB_ARGS="-c webCertificateArn=$WEB_CERT"
  fi
fi

ALERT_ARGS=""
[ -z "${ALERT_EMAILS:-}" ] || ALERT_ARGS="-c alertEmails=$ALERT_EMAILS"

case "$cmd" in
  web-diff)
    [ -n "$WEB_ARGS" ] || { echo "No web certificate: request and validate it first (infra/README.md, 'The web app')." >&2; exit 1; }
    ROOT=$(cd .. && { pwd -W 2>/dev/null || pwd; })
    if [ -f "$ROOT/apps/web/dist/index.html" ]; then
      # shellcheck disable=SC2086
      exec npx cdk diff "SchoolsWeb-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS -c webDist="$ROOT/apps/web/dist" "$@"
    fi
    # shellcheck disable=SC2086
    exec npx cdk diff "SchoolsWeb-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS "$@" ;;
  web-deploy)
    [ -n "$WEB_ARGS" ] || { echo "No web certificate: request and validate it first (infra/README.md, 'The web app')." >&2; exit 1; }
    # shellcheck disable=SC2086
    exec npx cdk deploy "SchoolsWeb-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  web-release)
    # Builds the web app for the API (the only backend the AWS site has) and uploads it: hashed files first, then the pages, then
    # CloudFront's copies are cleared. The Google keys (VITE_GOOGLE_*) are read from the environment or apps/web/.env.production.local.
    [ -n "$WEB_ARGS" ] || { echo "No web certificate: deploy the web stack first (infra/README.md, 'The web app')." >&2; exit 1; }
    ROOT=$(cd .. && { pwd -W 2>/dev/null || pwd; })
    ( cd "$ROOT" && VITE_BACKEND=api VITE_API_URL="https://$DOMAIN" npm run build --workspace @figbloom/web )
    [ -f "$ROOT/apps/web/dist/index.html" ] || { echo "The web build produced no apps/web/dist/index.html." >&2; exit 1; }
    # shellcheck disable=SC2086
    exec npx cdk deploy "SchoolsWeb-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS -c webDist="$ROOT/apps/web/dist" --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  # CERT_ARGS and STAGE_ARGS are "-c key=value" pairs and are meant to split into words.
  deploy)
    if [ "$HAS_TARGETS" -eq 0 ]; then
      # shellcheck disable=SC2086
      exec npx cdk deploy "SchoolsApiData-$STAGE" "SchoolsApi-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $ALERT_ARGS --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@"
    fi
    # shellcheck disable=SC2086
    exec npx cdk deploy --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS $ALERT_ARGS --require-approval "${CDK_REQUIRE_APPROVAL:-broadening}" "$@" ;;
  diff)
    if [ "$HAS_TARGETS" -eq 0 ]; then
      # shellcheck disable=SC2086
      exec npx cdk diff "SchoolsApiData-$STAGE" "SchoolsApi-$STAGE" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $ALERT_ARGS "$@"
    fi
    # shellcheck disable=SC2086
    exec npx cdk diff --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS $ALERT_ARGS "$@" ;;
  *)
    if [ "$HAS_TARGETS" -eq 0 ]; then
      # shellcheck disable=SC2086
      exec npx cdk "$cmd" --all --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS $ALERT_ARGS "$@"
    fi
    # shellcheck disable=SC2086
    exec npx cdk "$cmd" --profile "$PROFILE" $CERT_ARGS $STAGE_ARGS $WEB_ARGS $ALERT_ARGS "$@" ;;
esac
