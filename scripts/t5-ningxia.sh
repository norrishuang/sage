#!/usr/bin/env bash
set -euo pipefail

cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""

resource() {
  aws cloudformation list-stack-resources --stack-name "$1" \
    --query "StackResourceSummaries[?starts_with(LogicalResourceId, '$2') && ResourceType=='$3'].PhysicalResourceId | [0]" --output text
}

output() {
  aws cloudformation describe-stacks --stack-name "$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

observe() {
  AWS_CONFIG_FILE="${SAGE_T5_OBSERVE_CONFIG:-.sage-local/observe-aws-config}" aws --profile sage-observe "$@"
}

load_network() {
  local service task image digest subnets
  export SAGE_T5_VPC_ID SAGE_T5_AZS SAGE_T5_SUBNETS SAGE_T5_CLUSTER
  export SAGE_T5_VOCBENCH_IMAGE SAGE_T5_DOMAINS_SG SAGE_T5_CONNECTOR_SG
  SAGE_T5_VPC_ID=$(resource SageRuntime Network AWS::EC2::VPC)
  SAGE_T5_CONNECTOR_SG=$(resource SageRuntime SessionSecurity AWS::EC2::SecurityGroup)
  SAGE_T5_DOMAINS_SG=$(resource SageDomains DomainsSecurity AWS::EC2::SecurityGroup)
  SAGE_T5_CLUSTER=$(resource SageExtensions Cluster AWS::ECS::Cluster)
  service=$(resource SageExtensions VocBenchService AWS::ECS::Service)
  task=$(observe ecs list-tasks --cluster "$SAGE_T5_CLUSTER" --service-name "$service" --query 'taskArns[0]' --output text)
  read -r image digest < <(observe ecs describe-tasks --cluster "$SAGE_T5_CLUSTER" --tasks "$task" \
    --query 'tasks[?lastStatus==`RUNNING`] | [0].containers[0].[image,imageDigest]' --output text)
  [[ "$image" == *.amazonaws.com.cn/*:* && "$digest" =~ ^sha256:[a-f0-9]{64}$ ]]
  SAGE_T5_VOCBENCH_IMAGE="${image%:*}@$digest"
  subnets=$(observe ecs describe-services --cluster "$SAGE_T5_CLUSTER" --services "$service" \
    --query 'services[0].networkConfiguration.awsvpcConfiguration.subnets' --output text)
  local subnet_ids
  read -ra subnet_ids <<< "$subnets"
  subnets=$(aws ec2 describe-subnets --subnet-ids "${subnet_ids[@]}" --output json)
  SAGE_T5_AZS=$(jq -er --arg vpc "$SAGE_T5_VPC_ID" '.Subnets | select(length > 0 and all(.VpcId == $vpc and .MapPublicIpOnLaunch == false)) | sort_by(.AvailabilityZone) | map(.AvailabilityZone) | join(",")' <<< "$subnets")
  SAGE_T5_SUBNETS=$(jq -er '.Subnets | sort_by(.AvailabilityZone) | map(.SubnetId) | join(",")' <<< "$subnets")
  [[ "$SAGE_T5_CONNECTOR_SG" == sg-* && "$SAGE_T5_DOMAINS_SG" == sg-* ]]
}

case "${1:-}" in
  bootstrap-synth|bootstrap-diff|bootstrap-deploy)
    load_network
    export SAGE_OIDC_ISSUER=https://t2-fixture.sage.invalid
    export SAGE_T5_VPC_ID SAGE_T5_VOCBENCH_SG
    SAGE_T5_VPC_ID=$(resource SageRuntime Network AWS::EC2::VPC)
    SAGE_T5_VOCBENCH_SG=$(output SageT5VocBench VocBenchSecurityGroup)
    [[ "$SAGE_T5_VOCBENCH_SG" == sg-* ]]
    exec npx --no-install cdk "${1#bootstrap-}" SageT5Bootstrap --app 'npx --no-install tsx bin/t5.ts' \
      -c t5Bootstrap=true --profile cn --output "${SAGE_T5_BOOTSTRAP_CDK_OUT:-.sage-local/t5-bootstrap-cdk}" "${@:2}"
    ;;
  bootstrap-run)
    mode=${2:?Expected new-instance, open-only, or reconcile.}
    case "$mode" in
      new-instance) flag=SAGE_T5_ST_BOOTSTRAP_NEW_INSTANCE ;;
      open-only) flag=SAGE_T5_ST_BOOTSTRAP_OPEN_ONLY ;;
      reconcile) flag=SAGE_T5_ST_BOOTSTRAP_RECONCILE ;;
      *) exit 2 ;;
    esac
    export SAGE_T5_BOOTSTRAP_FLAG="$flag" SAGE_T5_BOOTSTRAP_INVOCATION
    SAGE_T5_BOOTSTRAP_INVOCATION=$(node -p 'crypto.randomUUID()')
    bash scripts/t5-ningxia.sh bootstrap-deploy "${@:3}"
    SAGE_T5_CLUSTER=$(output SageT5VocBench Cluster)
    task=$(output SageT5Bootstrap BootstrapTaskArn)
    [[ "$task" == arn:aws-cn:ecs:cn-northwest-1:*:task/"$SAGE_T5_CLUSTER/"* ]]
    observe ecs wait tasks-stopped --cluster "$SAGE_T5_CLUSTER" --tasks "$task"
    code=$(observe ecs describe-tasks --cluster "$SAGE_T5_CLUSTER" --tasks "$task" --query 'tasks[0].containers[0].exitCode' --output text)
    printf 'T5 bootstrap mode=%s exit=%s\n' "$mode" "$code"
    [[ "$code" == 0 ]]
    ;;
  domains-synth|domains-diff|domains-deploy)
    action=${1#domains-}
    if [[ "$action" == deploy ]]; then
      for component in backend adapter ui; do
        [[ -f ".sage-local/t5-$component.ready" ]] || { echo "T5 $component is not ready." >&2; exit 2; }
      done
    fi
    export SAGE_T2_CDK_OUT="${SAGE_T5_DOMAINS_CDK_OUT:-.sage-local/t5-domains-cdk}"
    if [[ "$action" == synth ]]; then
      export SAGE_T2_OIDC_MODE=test
      SAGE_T2_SIGNING_KEY_ARN=$(output SageDomainsTestIdentity SigningKeyArn)
      export SAGE_T2_SIGNING_KEY_ARN
      exec bash scripts/t2-ningxia.sh synth -c domainsT4=true -c domainsT5=true "${@:2}"
    fi
    exec bash scripts/t4-ningxia.sh "$action" -c domainsT5=true "${@:2}"
    ;;
  credentials-synth|credentials-diff|credentials-deploy)
    exec npx --no-install cdk "${1#credentials-}" SageT5Credentials --app 'npx --no-install tsx bin/t5.ts' \
      -c t5Credentials=true --profile cn --output "${SAGE_T5_CREDENTIALS_CDK_OUT:-.sage-local/t5-credentials-cdk}" "${@:2}"
    ;;
  vocbench-synth|vocbench-diff|vocbench-deploy)
    load_network
    exec npx --no-install cdk "${1#vocbench-}" SageT5VocBench --app 'npx --no-install tsx bin/t5.ts' \
      --profile cn --output "${SAGE_T5_VOCBENCH_CDK_OUT:-.sage-local/t5-vocbench-cdk}" "${@:2}"
    ;;
  vocbench-tunnel)
    port=${2:-41979}
    [[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && ((port >= 1024 && port <= 65535)) || exit 2
    connector=$(output SageRuntime SessionInstanceId)
    host=$(output SageT5VocBench VocBenchHost)
    [[ "$connector" == i-* && "$host" == vocbench.t5.sage.internal ]]
    exec aws ssm start-session --target "$connector" \
      --document-name AWS-StartPortForwardingSessionToRemoteHost \
      --parameters "host=$host,portNumber=1979,localPortNumber=$port"
    ;;
  vocbench-probe)
    port=${2:-41979}
    [[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && ((port >= 1024 && port <= 65535)) || exit 2
    probe_log=$(mktemp)
    bash scripts/t5-ningxia.sh vocbench-tunnel "$port" >"$probe_log" 2>&1 </dev/null &
    tunnel_pid=$!
    stop_tunnel() {
      local session_id
      session_id=$(sed -nE 's/^Starting session with SessionId: ([A-Za-z0-9.@_+=,-]+).*$/\1/p' "$probe_log" | head -1)
      if [[ -n "$session_id" ]]; then
        aws ssm terminate-session --session-id "$session_id" >/dev/null 2>&1 || true
      fi
      kill "$tunnel_pid" 2>/dev/null || true
      wait "$tunnel_pid" 2>/dev/null || true
      rm -f "$probe_log"
    }
    trap stop_tunnel EXIT
    for ((attempt=0; attempt<45; attempt++)); do
      if ! kill -0 "$tunnel_pid" 2>/dev/null; then echo 'T5 isolated tunnel failed to open.' >&2; exit 1; fi
      if grep -q "Port $port opened for sessionId" "$probe_log" &&
        curl --noproxy '*' -fsS --max-time 2 -o /dev/null "http://127.0.0.1:$port/vocbench3/" 2>/dev/null; then
        python3 -B extensions/vocbench/t1_check.py probe "$port"
        exit
      fi
      sleep 1
    done
    echo 'T5 isolated VocBench did not answer the anonymous readiness probe.' >&2
    exit 1
    ;;
  *)
    echo 'Usage: bash scripts/t5-ningxia.sh {credentials-{synth,diff,deploy}|vocbench-{synth,diff,deploy,tunnel,probe}|bootstrap-{synth,diff,deploy}|bootstrap-run {new-instance,open-only,reconcile}|domains-{synth,diff,deploy}}' >&2
    exit 2
    ;;
esac
