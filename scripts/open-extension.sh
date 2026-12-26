#!/usr/bin/env bash
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}"
case "$AWS_REGION" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
case "${1:-}" in
  vocbench) service=vocbench; remote_port=1979; local_port="${2:-1979}"; path=/vocbench3/ ;;
  rdf4j) service=rdf4j; remote_port=8080; local_port="${2:-18082}"; path=/rdf4j-workbench/ ;;
  cube) service=cube; remote_port=14000; local_port="${2:-14000}"; path=/ ;;
  *) echo '用法: bash scripts/open-extension.sh {vocbench|rdf4j|cube} [LOCAL_PORT]' >&2; exit 2 ;;
esac
instance=$(aws cloudformation describe-stacks --stack-name SageRuntime \
  --query "Stacks[0].Outputs[?OutputKey=='SessionInstanceId'].OutputValue | [0]" --output text)
if [[ "$instance" != i-* ]]; then
  echo 'SageRuntime 需要启用 sessionAccess。' >&2
  exit 1
fi
printf '保持会话开启并访问 http://127.0.0.1:%s%s\n' "$local_port" "$path"
exec aws ssm start-session --target "$instance" --document-name AWS-StartPortForwardingSessionToRemoteHost \
  --parameters "host=$service.extensions.sage.internal,portNumber=$remote_port,localPortNumber=$local_port"
