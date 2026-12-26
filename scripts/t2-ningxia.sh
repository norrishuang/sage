#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}" AWS_PAGER=""
case "$AWS_REGION" in cn-northwest-1|cn-north-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac

cdk() {
  npx --no-install cdk "$@" --app 'npx --no-install tsx bin/domains.ts' \
    --profile "$AWS_PROFILE" --output "${SAGE_T2_CDK_OUT:-.sage-local/t2-cdk}"
}

load_network() {
  local resources subnets
  resources=$(aws cloudformation list-stack-resources --stack-name SageRuntime --output json)
  export SAGE_T2_VPC_ID SAGE_T2_CLUSTER SAGE_T2_CONNECTOR_SG SAGE_T2_AZS SAGE_T2_SUBNETS
  SAGE_T2_VPC_ID=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::VPC").PhysicalResourceId' <<< "$resources")
  SAGE_T2_CLUSTER=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::ECS::Cluster").PhysicalResourceId' <<< "$resources")
  SAGE_T2_CONNECTOR_SG=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::SecurityGroup" and (.LogicalResourceId | startswith("SessionSecurity"))).PhysicalResourceId' <<< "$resources")
  subnets=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::Subnet" and (.LogicalResourceId | startswith("NetworkPrivateSubnet"))).PhysicalResourceId' <<< "$resources")
  local subnet_ids=()
  while IFS= read -r subnet_id; do subnet_ids+=("$subnet_id"); done <<< "$subnets"
  subnets=$(aws ec2 describe-subnets --subnet-ids "${subnet_ids[@]}" --output json)
  SAGE_T2_AZS=$(jq -er --arg vpc "$SAGE_T2_VPC_ID" '.Subnets | select(length > 0 and all(.VpcId == $vpc and .MapPublicIpOnLaunch == false)) | sort_by(.AvailabilityZone) | map(.AvailabilityZone) | join(",")' <<< "$subnets")
  SAGE_T2_SUBNETS=$(jq -er '.Subnets | sort_by(.AvailabilityZone) | map(.SubnetId) | join(",")' <<< "$subnets")
}

case "${1:-}" in
  signer-diff|signer-deploy)
    : "${SAGE_T2_SIGNER_ARN:?Set the approved same-account IAM signing principal ARN}"
    action=${1#signer-}
    cdk "$action" SageDomainsTestIdentity -c domainsSigningKey=true "${@:2}"
    ;;
  synth|diff|deploy)
    load_network
    if [[ "${SAGE_T2_OIDC_MODE:-}" == test ]]; then
      export SAGE_OIDC_ISSUER="${SAGE_OIDC_ISSUER:-https://t2-fixture.sage.invalid}"
      export SAGE_OIDC_AUDIENCE="${SAGE_OIDC_AUDIENCE:-sage-t2-ningxia}"
      export SAGE_OIDC_JWKS_JSON
      SAGE_OIDC_JWKS_JSON=$(node scripts/t2-identity.mjs public-jwks)
    fi
    cdk "$1" SageDomains "${@:2}"
    ;;
  tunnel)
    local_port=${2:-8084}
    [[ "$local_port" =~ ^[1-9][0-9]{3,4}$ ]] && ((local_port >= 1024 && local_port <= 65535)) || exit 2
    connector=$(aws cloudformation describe-stacks --stack-name SageRuntime \
      --query "Stacks[0].Outputs[?OutputKey=='SessionInstanceId'].OutputValue | [0]" --output text)
    [[ "$connector" == i-* ]] || { echo 'SageRuntime 需要启用 sessionAccess。' >&2; exit 1; }
    exec aws ssm start-session --target "$connector" \
      --document-name AWS-StartPortForwardingSessionToRemoteHost \
      --parameters "host=api.domains.sage.internal,portNumber=8080,localPortNumber=$local_port"
    ;;
  *)
    echo 'Usage: bash scripts/t2-ningxia.sh {signer-diff|signer-deploy|synth|diff|deploy|tunnel [LOCAL_PORT]}' >&2
    exit 2
    ;;
esac
