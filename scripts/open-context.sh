#!/usr/bin/env bash
set -euo pipefail
profile="${AWS_PROFILE:-cn}"
region="${AWS_REGION:-cn-northwest-1}"
case "$region" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
local_port="${1:-8082}"
instance=$(aws --profile "$profile" --region "$region" cloudformation describe-stacks --stack-name SageRuntime \
  --query "Stacks[0].Outputs[?OutputKey=='SessionInstanceId'].OutputValue | [0]" --output text)
if [[ "$instance" != i-* ]]; then
  echo 'SageRuntime 需要启用 sessionAccess。' >&2
  exit 1
fi
printf '保持会话开启并访问 http://127.0.0.1:%s/\n' "$local_port"
exec aws --profile "$profile" --region "$region" ssm start-session --target "$instance" \
  --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=workbench.context.sage.internal,portNumber=8080,localPortNumber=$local_port"
