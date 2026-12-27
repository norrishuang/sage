#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: scripts/deploy.sh {synth|diff|deploy|initialize} CONFIG.json [reconcile]' >&2
  exit 2
}
[[ $# -ge 2 && $# -le 3 ]] || usage
action=$1
case "$action" in synth|diff|deploy|initialize) ;; *) usage ;; esac
if [[ $# == 3 && ( "$action" != initialize || "$3" != reconcile ) ]]; then usage; fi
mode=${3:-new}
export SAGE_DEPLOY_CONFIG="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=''
namespace=$(jq -er '.namespace | select(test("^sage-[a-z][a-z0-9]{2,9}$"))' "$SAGE_DEPLOY_CONFIG")
account=$(jq -er '.account | select(test("^[0-9]{12}$"))' "$SAGE_DEPLOY_CONFIG")
cdk() { ./node_modules/.bin/cdk "$@"; }

if [[ "$action" != synth ]]; then
  if [[ "$(aws sts get-caller-identity --query Account --output text)" != "$account" ]]; then
    echo 'The selected AWS identity is outside the configured deployment account.' >&2
    exit 1
  fi
fi

output() {
  aws cloudformation describe-stacks --stack-name "$namespace-$1"     --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

case "$action" in
  synth) cdk synth --all --strict ;;
  diff) cdk diff --all ;;
  deploy)
    mkdir -p cdk.out/production
    assembly=$(mktemp -d "$PWD/cdk.out/production/$namespace.XXXXXX")
    cdk synth --all --strict --quiet --output "$assembly"
    printf 'Cloud assembly %s\n' "$assembly"
    cdk diff --app "$assembly" --all
    cdk deploy --app "$assembly" --all --require-approval broadening
    ;;
  initialize)
    cluster=$(output VocBench Cluster)
    service=$(output VocBench VocBenchService)
    task_definition=$(output VocBenchInitialization TaskDefinition)
    security_group=$(output VocBenchInitialization TaskSecurityGroup)
    subnets=$(output Runtime PrivateSubnets)
    aws ecs wait services-stable --cluster "$cluster" --services "$service"
    flag=SAGE_T5_ST_BOOTSTRAP_NEW_INSTANCE
    if [[ "$mode" == reconcile ]]; then flag=SAGE_T5_ST_BOOTSTRAP_RECONCILE; fi
    network=$(jq -cn --arg subnets "$subnets" --arg group "$security_group"       '{awsvpcConfiguration:{subnets:($subnets|split(",")),securityGroups:[$group],assignPublicIp:"DISABLED"}}')
    overrides=$(jq -cn --arg flag "$flag"       '{containerOverrides:[{name:"Bootstrap",environment:[{name:$flag,value:"1"}]}]}')
    task=$(aws ecs run-task --cluster "$cluster" --launch-type FARGATE --task-definition "$task_definition"       --count 1 --network-configuration "$network" --overrides "$overrides"       --output json | jq -er 'select(.failures | length == 0) | .tasks[0].taskArn')
    printf 'VocBench initialization task %s\n' "$task"
    aws ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
    code=$(aws ecs describe-tasks --cluster "$cluster" --tasks "$task"       --query 'tasks[0].containers[?name==`Bootstrap`].exitCode | [0]' --output text)
    if [[ "$code" != 0 ]]; then
      printf 'VocBench initialization failed. Inspect %s.\n' "$(output VocBenchInitialization LogGroup)" >&2
      exit 1
    fi
    ;;
esac
