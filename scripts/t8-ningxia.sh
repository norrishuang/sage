#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""
source scripts/ningxia-network.sh

case "${1:-}" in
  infra-synth|infra-diff|infra-deploy)
    action=${1#infra-}
    load_network
    export SAGE_T8_CUBE_NAMESPACE SAGE_T8_CUBE_TASK
    resources=$(aws cloudformation list-stack-resources --stack-name SageT7Metrics --output json)
    SAGE_T8_CUBE_NAMESPACE=$(jq -er '.StackResourceSummaries[] |
      select(.ResourceType == "AWS::ServiceDiscovery::PrivateDnsNamespace").PhysicalResourceId' <<< "$resources")
    SAGE_T8_CUBE_TASK=$(jq -er '.StackResourceSummaries[] |
      select(.ResourceType == "AWS::ECS::TaskDefinition").PhysicalResourceId' <<< "$resources")
    [[ "$SAGE_T8_CUBE_NAMESPACE" == ns-* && "$SAGE_T8_CUBE_TASK" == arn:aws-cn:ecs:cn-northwest-1:*:task-definition/* ]]
    exec npx --no-install cdk "$action" SageT8 -c domainsT8=infra --app 'npx --no-install tsx bin/domains.ts' \
      --profile cn --output "${SAGE_T8_INFRA_CDK_OUT:-cdk.out/t8-infra}" "${@:2}"
    ;;
  domains-synth|domains-diff|domains-deploy)
    exec env SAGE_T7_DOMAINS_CDK_OUT="${SAGE_T8_DOMAINS_CDK_OUT:-cdk.out/t8-domains}" \
      bash scripts/t7-ningxia.sh "$1" -c domainsT8=true "${@:2}"
    ;;
  *)
    echo 'Usage: bash scripts/t8-ningxia.sh {infra-{synth,diff,deploy}|domains-{synth,diff,deploy}}' >&2
    exit 2
    ;;
esac
