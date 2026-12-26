#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""

case "${1:-}" in
  fixture-synth|fixture-diff|fixture-deploy)
    exec npx --no-install cdk "${1#fixture-}" SageT6Data --app 'npx --no-install tsx bin/domains.ts' \
      -c domainsT6=fixture --profile cn --output "${SAGE_T6_FIXTURE_CDK_OUT:-.sage-local/t6-fixture-cdk}" "${@:2}"
    ;;
  domains-synth|domains-diff|domains-deploy)
    if [[ "$1" == domains-deploy ]]; then
      for component in backend adapter ui; do
        [[ -f ".sage-local/t6-$component.ready" ]] || { echo "T6 $component is not ready." >&2; exit 2; }
      done
    fi
    export SAGE_T6_RDF4J_SG SAGE_T5_DOMAINS_CDK_OUT
    SAGE_T6_RDF4J_SG=$(aws cloudformation list-stack-resources --stack-name SageExtensions \
      --query "StackResourceSummaries[?starts_with(LogicalResourceId, 'Applications') && ResourceType=='AWS::EC2::SecurityGroup'].PhysicalResourceId | [0]" \
      --output text)
    [[ "$SAGE_T6_RDF4J_SG" == sg-* ]]
    SAGE_T5_DOMAINS_CDK_OUT="${SAGE_T6_DOMAINS_CDK_OUT:-.sage-local/t6-domains-cdk}"
    exec bash scripts/t5-ningxia.sh "$1" -c domainsT6=true "${@:2}"
    ;;
  *)
    echo 'Usage: bash scripts/t6-ningxia.sh {fixture-{synth,diff,deploy}|domains-{synth,diff,deploy}}' >&2
    exit 2
    ;;
esac
