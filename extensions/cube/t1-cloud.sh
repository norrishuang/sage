#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/../.."

export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=
stack=SageT1Cube
observe() {
  AWS_CONFIG_FILE="${T1_OBSERVE_CONFIG:-.sage-local/observe-aws-config}" AWS_PROFILE=sage-observe aws "$@"
}
resource() {
  aws cloudformation describe-stack-resource --stack-name "$1" --logical-resource-id "$2" \
    --query StackResourceDetail.PhysicalResourceId --output text
}
output() {
  observe cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
cdk() {
  ./node_modules/.bin/cdk --app 'node extensions/cube/t1-cdk.cjs' \
    --output "${T1_CDK_OUT:-${TMPDIR:-/tmp}/sage-t1-cube-cdk}" "$@" "$stack"
}
prepare() {
  export T1_ACCOUNT T1_VPC_ID T1_CONNECTOR_SG T1_SUBNETS T1_IMAGE_REPO T1_IMAGE_DIGEST
  T1_ACCOUNT=$(aws sts get-caller-identity --query Account --output text)
  T1_VPC_ID=$(resource SageRuntime Network1C6012B5)
  T1_CONNECTOR_SG=$(resource SageRuntime SessionSecurityFD83C366)
  T1_SUBNETS=$(resource SageRuntime NetworkPrivateSubnet1SubnetC4D46731),$(resource SageRuntime NetworkPrivateSubnet2SubnetB345BF84)
  local task image tag
  task=$(resource SageExtensions CubeTask8E669F98)
  image=$(observe ecs describe-task-definition --task-definition "$task" \
    --query 'taskDefinition.containerDefinitions[?name==`Cube`].image | [0]' --output text)
  T1_IMAGE_REPO=${image#*/}
  T1_IMAGE_REPO=${T1_IMAGE_REPO%:*}
  tag=${image##*:}
  T1_IMAGE_DIGEST=$(observe ecr describe-images --repository-name "$T1_IMAGE_REPO" --image-ids "imageTag=$tag" \
    --query 'imageDetails[0].imageDigest' --output text)
}

case "${1:-}" in
  deploy)
    prepare
    cdk synth --strict >/dev/null
    cdk diff --no-change-set
    cdk deploy --require-approval never
    ;;
  tunnel)
    cluster=$(output ClusterName)
    service=$(output ServiceName)
    if [[ -z $cluster || $cluster == None || -z $service || $service == None ]]; then
      echo 'Wait for SageT1Cube deployment to complete before opening the tunnel.' >&2
      exit 1
    fi
    task=$(observe ecs list-tasks --cluster "$cluster" --service-name "$service" \
      --desired-status RUNNING --query 'taskArns[0]' --output text)
    if [[ $task != arn:aws-cn:ecs:*:task/* ]]; then
      echo 'No running SageT1Cube task was found.' >&2
      exit 1
    fi
    host=$(observe ecs describe-tasks --cluster "$cluster" --tasks "$task" \
      --query "tasks[0].attachments[].details[?name=='privateIPv4Address'].value | [0][0]" --output text)
    instance=$(resource SageRuntime SessionConnector658D8C4F)
    port=${2:-15461}
    if [[ ! $host =~ ^[0-9]+\.[0-9]+\.[0-9]+\.[0-9]+$ || ! $port =~ ^[0-9]+$ ]]; then
      echo 'A running private task and a dedicated local port are required.' >&2
      exit 1
    fi
    exec aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSessionToRemoteHost \
      --parameters "host=$host,portNumber=14000,localPortNumber=$port"
    ;;
  smoke)
    exec node extensions/cube/t1-smoke.mjs "${2:-http://127.0.0.1:15461}"
    ;;
  destroy)
    prepare
    cdk destroy --force
    ;;
  *)
    echo 'Usage: bash extensions/cube/t1-cloud.sh {deploy|tunnel [LOCAL_PORT]|smoke [BASE_URL]|destroy}' >&2
    exit 2
    ;;
esac
