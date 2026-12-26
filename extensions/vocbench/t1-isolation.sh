#!/usr/bin/env bash
set -euo pipefail

root=$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1
stack=${VOCBENCH_T1_STACK:?Set VOCBENCH_T1_STACK to a unique SageT1VocBench- suffix}
[[ "$stack" =~ ^SageT1VocBench-[a-zA-Z0-9-]+$ ]] || exit 2

observe() {
  AWS_CONFIG_FILE="${VOCBENCH_OBSERVE_CONFIG:-$root/.sage-local/observe-aws-config}" \
    aws --profile sage-observe "$@"
}

extensions_resource() {
  aws cloudformation list-stack-resources --stack-name SageExtensions \
    --query "StackResourceSummaries[?starts_with(LogicalResourceId, '$1') && ResourceType=='$2'].PhysicalResourceId | [0]" \
    --output text
}

use_deploy_role() {
  account=$(aws sts get-caller-identity --query Account --output text)
  deploy_config=$(mktemp)
  trap 'unlink "$deploy_config"' EXIT
  config=${AWS_CONFIG_FILE:-$HOME/.aws/config}
  if [[ -f "$config" ]]; then cp "$config" "$deploy_config"; fi
  printf '\n[profile sage-t1-vocbench-deploy]\nrole_arn = arn:aws-cn:iam::%s:role/cdk-hnb659fds-deploy-role-%s-%s\nsource_profile = cn\nregion = %s\n' \
    "$account" "$account" "$AWS_REGION" "$AWS_REGION" >> "$deploy_config"
  export AWS_CONFIG_FILE="$deploy_config" AWS_PROFILE=sage-t1-vocbench-deploy
}

case "${1:-}" in
  deploy)
    cluster=$(extensions_resource Cluster AWS::ECS::Cluster)
    shared_service=$(extensions_resource VocBenchService AWS::ECS::Service)
    task=$(observe ecs describe-services --cluster "$cluster" --services "$shared_service" \
      --query 'services[0].taskDefinition' --output text)
    read -r image execution_role < <(observe ecs describe-task-definition --task-definition "$task" \
      --query 'taskDefinition.[containerDefinitions[0].image,executionRoleArn]' --output text)
    read -r subnets security_group < <(observe ecs describe-services --cluster "$cluster" \
      --services "$shared_service" \
      --query "services[0].networkConfiguration.awsvpcConfiguration.[join(',',subnets),securityGroups[0]]" \
      --output text)
    aws cloudformation validate-template --template-body "file://$root/extensions/vocbench/t1-isolation.yaml" \
      --query Description --output text
    use_deploy_role
    aws cloudformation deploy --stack-name "$stack" \
      --template-file "$root/extensions/vocbench/t1-isolation.yaml" \
      --role-arn "arn:aws-cn:iam::$account:role/cdk-hnb659fds-cfn-exec-role-$account-$AWS_REGION" \
      --parameter-overrides "Cluster=$cluster" "PrivateSubnets=$subnets" \
        "ApplicationSecurityGroup=$security_group" "ExecutionRole=$execution_role" "Image=$image" \
      --tags Purpose=SageT1VocBench --no-fail-on-empty-changeset
    ;;
  tunnel)
    port=${2:-31979}
    [[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && ((port >= 1024 && port <= 65535)) || exit 2
    cluster=$(extensions_resource Cluster AWS::ECS::Cluster)
    service=$(observe cloudformation describe-stacks --stack-name "$stack" \
      --query "Stacks[0].Outputs[?OutputKey=='Service'].OutputValue | [0]" --output text)
    [[ "$service" == */"$stack"-* ]] || { echo 'Cannot identify the isolated service.' >&2; exit 1; }
    task=$(observe ecs list-tasks --cluster "$cluster" --service-name "${service##*/}" \
      --query 'taskArns[0]' --output text)
    [[ "$task" == arn:* ]] || { echo 'The isolated service has no task.' >&2; exit 1; }
    host=$(observe ecs describe-tasks --cluster "$cluster" --tasks "$task" \
      --query "tasks[?lastStatus=='RUNNING'] | [0].attachments[0].details[?name=='privateIPv4Address'].value | [0]" \
      --output text)
    [[ "$host" =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ ]] || {
      echo 'The isolated task has no running private endpoint.' >&2; exit 1;
    }
    connector=$(aws cloudformation describe-stacks --stack-name SageRuntime \
      --query "Stacks[0].Outputs[?OutputKey=='SessionInstanceId'].OutputValue | [0]" --output text)
    [[ "$connector" == i-* ]] || exit 1
    printf 'Isolated service: http://127.0.0.1:%s/vocbench3/\n' "$port"
    exec aws ssm start-session --target "$connector" \
      --document-name AWS-StartPortForwardingSessionToRemoteHost \
      --parameters "host=$host,portNumber=1979,localPortNumber=$port"
    ;;
  destroy)
    use_deploy_role
    aws cloudformation delete-stack --stack-name "$stack"
    aws cloudformation wait stack-delete-complete --stack-name "$stack"
    ;;
  *)
    echo 'Usage: bash extensions/vocbench/t1-isolation.sh {deploy|tunnel [LOCAL_PORT]|destroy}' >&2
    exit 2
    ;;
esac
