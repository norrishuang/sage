#!/usr/bin/env bash
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}"
case "$AWS_REGION" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
local_port="${1:-8080}"
stack_output() {
  aws cloudformation describe-stacks --stack-name SageRuntime \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}
instance=$(stack_output SessionInstanceId)
host=$(stack_output WebHost)
port=$(stack_output WebPort)
if [[ "$instance" != i-* || "$host" == None || "$port" == None ]]; then
  echo 'SageRuntime 需要完成部署并启用 sessionAccess。' >&2
  exit 1
fi
exec aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=$host,portNumber=$port,localPortNumber=$local_port"
