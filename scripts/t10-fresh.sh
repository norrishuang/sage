#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=''
: "${SAGE_FRESH_NAMESPACE:?Set a dedicated namespace such as sage-t10f.}"
[[ "$SAGE_FRESH_NAMESPACE" =~ ^sage-[a-z][a-z0-9]{2,9}$ ]] || exit 2
namespace=$SAGE_FRESH_NAMESPACE
action=${1:-}
unset SAGE_FRESH_LOG_CLEANUP
unset SAGE_T2_SIGNING_PROFILE

output() {
  aws cloudformation describe-stacks --stack-name "$namespace-$1" \
    --query "Stacks[0].Outputs[?OutputKey=='$2'].OutputValue | [0]" --output text
}

load_identity() {
  export SAGE_T2_SIGNING_KEY_ARN
  SAGE_T2_SIGNING_KEY_ARN=$(output Identity SigningKeyArn)
  [[ "$SAGE_T2_SIGNING_KEY_ARN" == arn:aws-cn:kms:cn-northwest-1:*:key/* ]]
}

observe() (
  if [[ -n "${SAGE_FRESH_OBSERVE_CONFIG:-}" ]]; then export AWS_CONFIG_FILE="$SAGE_FRESH_OBSERVE_CONFIG"; fi
  aws --profile "${SAGE_FRESH_OBSERVE_PROFILE:-cn}" "$@"
)

cdk_run() {
  local principal
  principal=${SAGE_FRESH_OPERATOR_ARN:-$(aws sts get-caller-identity --query Arn --output text)}
  npx --no-install cdk "$@" --profile cn --app 'npx --no-install tsx bin/fresh.ts' \
    --output "cdk.out/$namespace-$action" -c "sageFreshNamespace=$namespace" -c "seedPrincipalArn=$principal" \
    -c sessionAccess=true -c ontopPortal=true -c agentCoreMode=active -c lakeFormationQueryGrants=database
}

case "$action" in
  synth)
    export SAGE_OIDC_JWKS_JSON='{"keys":[]}'
    # The Workbench template is generated without a live key for static inspection.
    cdk_run synth --strict
    ;;
  foundation)
    unset SAGE_OIDC_JWKS_JSON SAGE_FRESH_BOOTSTRAP_INVOCATION
    cdk_run diff "$namespace-Identity" "$namespace-Data" "$namespace-Runtime" "$namespace-Sources" \
      "$namespace-VocBenchCredentials" "$namespace-Quality" "$namespace-Supply" --no-change-set
    cdk_run deploy "$namespace-Identity" "$namespace-Data" "$namespace-Runtime" "$namespace-Sources" \
      "$namespace-VocBenchCredentials" "$namespace-Quality" "$namespace-Supply" --concurrency 4 --require-approval never
    ;;
  services)
    unset SAGE_OIDC_JWKS_JSON SAGE_FRESH_BOOTSTRAP_INVOCATION
    cdk_run diff "$namespace-Rdf4j" "$namespace-VocBench" "$namespace-Metrics" "$namespace-Release" --no-change-set
    cdk_run deploy "$namespace-Rdf4j" "$namespace-VocBench" "$namespace-Metrics" "$namespace-Release" \
      --concurrency 4 --require-approval never
    ;;
  bootstrap)
    unset SAGE_OIDC_JWKS_JSON
    node scripts/t10-fresh-check.mjs vocbench-ready
    export SAGE_FRESH_BOOTSTRAP_MODE="${2:-new-instance}"
    export SAGE_FRESH_BOOTSTRAP_INVOCATION
    SAGE_FRESH_BOOTSTRAP_INVOCATION=$(node -p 'crypto.randomUUID()')
    cdk_run deploy "$namespace-VocBenchBootstrap" --exclusively --require-approval never
    cluster=$(output VocBench Cluster)
    task=$(output VocBenchBootstrap BootstrapTaskArn)
    [[ "$task" == arn:aws-cn:ecs:cn-northwest-1:*:task/"$cluster/"* ]]
    observe ecs wait tasks-stopped --cluster "$cluster" --tasks "$task"
    code=$(observe ecs describe-tasks --cluster "$cluster" --tasks "$task" --query 'tasks[0].containers[0].exitCode' --output text)
    printf 'VocBench bootstrap exit=%s\n' "$code"
    [[ "$code" == 0 ]]
    ;;
  workbench)
    load_identity
    unset SAGE_FRESH_BOOTSTRAP_INVOCATION
    export SAGE_OIDC_JWKS_JSON
    SAGE_OIDC_JWKS_JSON=$(node scripts/t2-identity.mjs public-jwks)
    cdk_run diff "$namespace-Workbench" --exclusively --no-change-set
    cdk_run deploy "$namespace-Workbench" --exclusively --require-approval never
    ;;
  seed)
    load_identity
    node scripts/t7-api.mjs register
    node scripts/t6-api.mjs prepare
    node scripts/t8-api.mjs seed
    node scripts/t8-api.mjs validate
    node scripts/t9-api.mjs register
    node scripts/t9-api.mjs prepare
    node scripts/t9-api.mjs publish
    ;;
  checks)
    load_identity
    node scripts/t9-api.mjs checks
    node scripts/t10-fresh-check.mjs
    ;;
  extensions)
    exec node scripts/t10-fresh-check.mjs extensions
    ;;
  browser)
    load_identity
    exec node scripts/open-t3.mjs "${@:2}"
    ;;
  tunnel)
    case "${2:-}" in
      api) host=$(output Workbench ServiceHost); remote=8080 ;;
      web) host=$(output Runtime WebHost); remote=$(output Runtime WebPort) ;;
      ontop) host=$(output Runtime OntopPortalHost); remote=8080 ;;
      rdf4j) host=$(output Rdf4j Rdf4jAddress); host=${host%:*}; remote=8080 ;;
      cube) host=$(output Metrics ServiceHost); remote=14000 ;;
      vocbench) host=$(output VocBench VocBenchHost); remote=1979 ;;
      *) exit 2 ;;
    esac
    port=${3:?Provide a local TCP port.}
    [[ "$port" =~ ^[1-9][0-9]{3,4}$ ]] && ((port >= 1024 && port <= 65535))
    if [[ "${2}" != web ]]; then [[ "$host" == *".$namespace.sage.internal" ]]; fi
    connector=$(output Runtime SessionInstanceId)
    [[ "$connector" == i-* ]]
    exec aws ssm start-session --target "$connector" --document-name AWS-StartPortForwardingSessionToRemoteHost \
      --parameters "host=$host,portNumber=$remote,localPortNumber=$port"
    ;;
  destroy)
    unset SAGE_FRESH_BOOTSTRAP_INVOCATION
    export SAGE_OIDC_JWKS_JSON='{"keys":[]}'
    owned=()
    # Check the stack tag in addition to the requested name prefix.
    stack_list=$(aws cloudformation list-stacks --query \
      "StackSummaries[?starts_with(StackName, '$namespace-') && StackName!='$namespace-PurgeLogs' && StackStatus!='DELETE_COMPLETE'].StackName" --output text)
    for stack in $stack_list; do
      tag=$(aws cloudformation describe-stacks --stack-name "$stack" \
        --query "Stacks[0].Tags[?Key=='SageFreshNamespace'].Value | [0]" --output text)
      [[ "$tag" == "$namespace" ]] || { echo "Ownership tag missing on $stack." >&2; exit 2; }
      owned+=("$stack")
    done
    if (("${#owned[@]}" > 0)); then cdk_run destroy "${owned[@]}" --force; fi
    ;;
  purge-logs)
    unset SAGE_FRESH_BOOTSTRAP_INVOCATION SAGE_OIDC_JWKS_JSON
    remaining=$(aws cloudformation list-stacks --query \
      "StackSummaries[?starts_with(StackName, '$namespace-') && StackName!='$namespace-PurgeLogs' && StackStatus!='DELETE_COMPLETE'].StackName" \
      --output json)
    [[ "$remaining" == '[]' ]] || { echo 'Destroy the application stacks before purging log groups.' >&2; exit 2; }
    anchor=$(aws cloudformation list-stacks --query \
      "StackSummaries[?StackName=='$namespace-Identity' && StackStatus=='DELETE_COMPLETE'].StackId | [0]" --output text)
    [[ "$anchor" == arn:aws-cn:cloudformation:cn-northwest-1:*:stack/"$namespace-Identity/"* ]]
    tag=$(aws cloudformation describe-stacks --stack-name "$anchor" \
      --query "Stacks[0].Tags[?Key=='SageFreshNamespace'].Value | [0]" --output text)
    [[ "$tag" == "$namespace" ]] || { echo 'Missing ownership tag on the deleted identity stack.' >&2; exit 2; }
    agent_prefix="/aws/bedrock-agentcore/runtimes/${namespace//-/_}_"
    SAGE_FRESH_LOG_CLEANUP=$({
      for prefix in "$namespace-" "/aws/lambda/$namespace-" "$agent_prefix"; do
        observe logs describe-log-groups --log-group-name-prefix "$prefix" --query 'logGroups[].logGroupName' --output json
      done
    } | jq -cs 'add | unique')
    if [[ "$SAGE_FRESH_LOG_CLEANUP" != '[]' ]]; then
      export SAGE_FRESH_LOG_CLEANUP
      cdk_run deploy "$namespace-PurgeLogs" --exclusively --require-approval never
      cdk_run destroy "$namespace-PurgeLogs" --force
    fi
    ;;
  *)
    echo 'Usage: scripts/t10-fresh.sh {synth|foundation|services|bootstrap [new-instance|reconcile]|workbench|seed|checks|extensions|browser|tunnel|destroy|purge-logs}' >&2
    exit 2 ;;
esac
