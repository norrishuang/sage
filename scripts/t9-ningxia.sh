#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""

output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

case "${1:-}" in
  data-synth|data-diff|data-deploy)
    exec npx --no-install cdk "${1#data-}" SageT9Data -c domainsT9=fixture \
      --app 'npx --no-install tsx bin/domains.ts' --profile cn \
      --output "${SAGE_T9_DATA_CDK_OUT:-cdk.out/t9-data}" "${@:2}"
    ;;
  runtime-synth|runtime-diff|runtime-deploy)
    seed_principal=$(aws sts get-caller-identity --query Arn --output text)
    template=$(aws cloudformation get-template --stack-name SageRuntime --query TemplateBody --output json)
    # Preserve the enrolled model and its existing ECS reference. This reads only deployment metadata.
    model_ref=$(jq -er '.Resources[] | select(.Type=="AWS::ECS::TaskDefinition") |
      .Properties.ContainerDefinitions[] | select(.Name=="Agent") |
      .Secrets[] | select(.Name=="DEEPSEEK_API_KEY") | .ValueFrom' <<< "$template")
    model_name=$(jq -er '.Resources[] | select(.Type=="AWS::ECS::TaskDefinition") |
      .Properties.ContainerDefinitions[] | select(.Name=="Agent") |
      .Environment[] | select(.Name=="DEEPSEEK_MODEL") | .Value' <<< "$template")
    [[ "$model_ref" == arn:aws-cn:secretsmanager:cn-northwest-1:*:secret:* && -n "$model_name" ]]
    ontop_nonce=$(jq -er '.Resources.OntopService70FE21AB.Properties.ForceNewDeployment.ForceNewDeploymentNonce // ""' <<< "$template")
    rollout=()
    if [[ -n "$ontop_nonce" ]]; then rollout+=(-c "ontopRolloutNonce=$ontop_nonce"); fi
    exec npx --no-install cdk "${1#runtime-}" SageRuntime --app 'npx --no-install tsx bin/sage.ts' --exclusively --profile cn \
      --output "${SAGE_T9_RUNTIME_CDK_OUT:-cdk.out/t9-runtime}" \
      -c "seedPrincipalArn=$seed_principal" -c sessionAccess=true -c lakeFormationQueryGrants=database \
      -c "deepSeekSecretArn=$model_ref" -c "deepSeekModel=$model_name" -c agentCoreMode=active \
      -c ontopPortal=true -c productionExtensions=true -c contextWorkbench=true "${rollout[@]}" "${@:2}"
    ;;
  domains-synth|domains-diff|domains-deploy)
    mode=${2:-}
    [[ "$mode" == candidate || "$mode" == active || "$mode" == rollback ]]
    export SAGE_T8_DOMAINS_CDK_OUT="${SAGE_T9_DOMAINS_CDK_OUT:-cdk.out/t9-domains}"
    if [[ "$mode" == rollback ]]; then
      exec bash scripts/t8-ningxia.sh "$1" "${@:3}"
    fi
    runtime=$(output SageRuntime AgentCoreRuntimeId)
    account=$(aws sts get-caller-identity --query Account --output text)
    export SAGE_AGENTCORE_ARN="arn:aws-cn:bedrock-agentcore:$AWS_REGION:$account:runtime/$runtime"
    export SAGE_AGENTCORE_QUALIFIER
    SAGE_AGENTCORE_QUALIFIER=$(output SageRuntime AgentCoreQualifier)
    [[ "$runtime" == sage_grounding-* && "$SAGE_AGENTCORE_QUALIFIER" == WEB ]]
    exec bash scripts/t8-ningxia.sh "$1" -c "domainsT9=$mode" "${@:3}"
    ;;
  *)
    echo 'Usage: bash scripts/t9-ningxia.sh {data-{synth,diff,deploy}|runtime-{synth,diff,deploy}|domains-{synth,diff,deploy} {candidate|active|rollback}}' >&2
    exit 2
    ;;
esac
