#!/usr/bin/env bash
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}"
case "$AWS_REGION" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
local_port="${1:-8081}"
stack_output() {
  aws cloudformation describe-stacks --stack-name SageRuntime \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
instance=$(stack_output SessionInstanceId)
host=$(stack_output OntopPortalHost)
if [[ "$instance" != i-* || -z "$host" || "$host" == None ]]; then
  echo 'SageRuntime 需要启用 sessionAccess 和 ontopPortal。' >&2
  exit 1
fi
exec aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=$host,portNumber=8080,localPortNumber=$local_port"
