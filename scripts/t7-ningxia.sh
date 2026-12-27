#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""

observe() (
  local config="${SAGE_T7_OBSERVE_CONFIG:-${AWS_CONFIG_FILE:-}}"
  if [[ -z "$config" && -f .sage-local/observe-aws-config ]]; then
    config=.sage-local/observe-aws-config
  fi
  if [[ -n "$config" ]]; then export AWS_CONFIG_FILE="$config"; fi
  aws --profile "${SAGE_T7_OBSERVE_PROFILE:-sage-observe}" "$@"
)

resource() {
  aws cloudformation list-stack-resources --stack-name "$1" \
    --query "StackResourceSummaries[?starts_with(LogicalResourceId, '$2') && ResourceType=='$3'].PhysicalResourceId | [0]" \
    --output text
}

load_cube() {
  local task image tag subnets
  export SAGE_T7_ACCOUNT SAGE_T7_VPC SAGE_T7_AZS SAGE_T7_SUBNETS SAGE_T7_CLUSTER
  export SAGE_T7_DOMAINS_SG SAGE_T7_IMAGE_DIGEST SAGE_T7_IMAGE_REPOSITORY
  SAGE_T7_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
  SAGE_T7_VPC=$(resource SageRuntime Network AWS::EC2::VPC)
  SAGE_T7_CLUSTER=$(resource SageRuntime Cluster AWS::ECS::Cluster)
  SAGE_T7_DOMAINS_SG=$(resource SageDomains DomainsSecurity AWS::EC2::SecurityGroup)
  task=$(resource SageExtensions CubeTask AWS::ECS::TaskDefinition)
  image=$(observe ecs describe-task-definition --task-definition "$task" \
    --query 'taskDefinition.containerDefinitions[?name==`Cube`].image | [0]' --output text)
  [[ "$image" == *.amazonaws.com.cn/*:* && "$SAGE_T7_DOMAINS_SG" == sg-* && "$SAGE_T7_CLUSTER" != None ]]
  SAGE_T7_IMAGE_REPOSITORY=${image#*/}
  SAGE_T7_IMAGE_REPOSITORY=${SAGE_T7_IMAGE_REPOSITORY%:*}
  tag=${image##*:}
  SAGE_T7_IMAGE_DIGEST=$(observe ecr describe-images --repository-name "$SAGE_T7_IMAGE_REPOSITORY" \
    --image-ids "imageTag=$tag" --query 'imageDetails[0].imageDigest' --output text)
  local subnet_ids
  read -ra subnet_ids <<< "$(aws cloudformation list-stack-resources --stack-name SageRuntime \
    --query "StackResourceSummaries[?starts_with(LogicalResourceId,'NetworkPrivateSubnet') && ResourceType=='AWS::EC2::Subnet'].PhysicalResourceId" \
    --output text)"
  subnets=$(aws ec2 describe-subnets --subnet-ids "${subnet_ids[@]}" --output json)
  SAGE_T7_AZS=$(jq -er --arg vpc "$SAGE_T7_VPC" '.Subnets | select(length > 0 and all(.VpcId == $vpc and .MapPublicIpOnLaunch == false)) | sort_by(.AvailabilityZone) | map(.AvailabilityZone) | join(",")' <<< "$subnets")
  SAGE_T7_SUBNETS=$(jq -er '.Subnets | sort_by(.AvailabilityZone) | map(.SubnetId) | join(",")' <<< "$subnets")
}

case "${1:-}" in
  cube-synth|cube-diff|cube-deploy)
    load_cube
    exec npx --no-install cdk "${1#cube-}" SageT7Metrics --app 'npx --no-install tsx bin/t7.ts' \
      --profile cn --output "${SAGE_T7_CUBE_CDK_OUT:-.sage-local/t7-cube-cdk}" "${@:2}"
    ;;
  domains-synth|domains-diff|domains-deploy)
    action=${1#domains-}
    export SAGE_T2_CDK_OUT="${SAGE_T7_DOMAINS_CDK_OUT:-.sage-local/t7-domains-cdk}"
    export SAGE_T2_OIDC_MODE=test SAGE_T2_SIGNING_KEY_ARN SAGE_T6_RDF4J_SG
    SAGE_T2_SIGNING_KEY_ARN=$(aws cloudformation describe-stacks --stack-name SageDomainsTestIdentity \
      --query "Stacks[0].Outputs[?OutputKey=='SigningKeyArn'].OutputValue | [0]" --output text)
    SAGE_T6_RDF4J_SG=$(resource SageExtensions Applications AWS::EC2::SecurityGroup)
    [[ "$SAGE_T2_SIGNING_KEY_ARN" == arn:aws-cn:kms:cn-northwest-1:*:key/* && "$SAGE_T6_RDF4J_SG" == sg-* ]]
    options=(-c domainsT4=true -c domainsT5=true -c domainsT6=true -c domainsT7=true)
    if [[ "$action" != synth ]]; then options+=(--exclusively); fi
    exec bash scripts/t2-ningxia.sh "$action" "${options[@]}" "${@:2}"
    ;;
  *)
    echo 'Usage: bash scripts/t7-ningxia.sh {cube-{synth,diff,deploy}|domains-{synth,diff,deploy}}' >&2
    exit 2
    ;;
esac
