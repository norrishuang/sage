#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}" AWS_PAGER=""
[[ "$AWS_REGION" == cn-northwest-1 ]] || { echo 'T4 验收使用 AWS 宁夏。' >&2; exit 2; }

export AWS_DEFAULT_PROFILE="$AWS_PROFILE" AWS_DEFAULT_REGION="$AWS_REGION"

case "${1:-}" in
  fixture-diff|fixture-deploy)
    action=${1#fixture-}
    column=net_demand_7d_units
    select_permission=enabled
    case "${2:-baseline}" in
      baseline) ;;
      rename) column=planned_demand_7d_units ;;
      revoke) column=planned_demand_7d_units; select_permission=revoked ;;
      *) echo 'Fixture phase must be baseline, rename, or revoke.' >&2; exit 2 ;;
    esac
    args=("$action" SageT4Data)
    if [[ "$action" == deploy ]]; then
      args+=(--parameters "DemandColumn=$column" --parameters "ProbeSelect=$select_permission")
    fi
    exec npx --no-install cdk "${args[@]}" --app 'npx --no-install tsx bin/domains.ts' \
      -c domainsT4=fixture --profile "$AWS_PROFILE" --output "${SAGE_T4_FIXTURE_CDK_OUT:-.sage-local/t4-fixture-cdk}" \
      "${@:3}"
    ;;
  diff|deploy)
    export SAGE_T2_CDK_OUT="${SAGE_T2_CDK_OUT:-.sage-local/t4-service-cdk}"
    export SAGE_T2_OIDC_MODE="${SAGE_T2_OIDC_MODE:-test}"
    if [[ "$SAGE_T2_OIDC_MODE" == test && -z "${SAGE_T2_SIGNING_KEY_ARN:-}" ]]; then
      SAGE_T2_SIGNING_KEY_ARN=$(aws cloudformation describe-stacks --stack-name SageDomainsTestIdentity \
        --query "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]" --output text)
      export SAGE_T2_SIGNING_KEY_ARN
    fi
    exec bash scripts/t2-ningxia.sh "$1" -c domainsT4=true --exclusively "${@:2}"
    ;;
  *)
    echo 'Usage: bash scripts/t4-ningxia.sh {fixture-diff|fixture-deploy [baseline|rename|revoke]|diff|deploy}' >&2
    exit 2
    ;;
esac
