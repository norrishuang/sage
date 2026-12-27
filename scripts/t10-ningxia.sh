#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: bash scripts/t10-ningxia.sh {synth|diff|deploy|verify-live} {runtime|domains|data} ASSEMBLY' >&2
  echo 'For synth only, runtime accepts optional model-disabled and data accepts optional supply-blocked.' >&2
  exit 2
}

[[ $# -ge 3 && $# -le 4 ]] || usage
action=$1
target=$2
assembly=$3
mode=${4:-}
case "$action" in synth|diff|deploy|verify-live) ;; *) usage ;; esac
case "$target" in
  runtime) stack=SageRuntime ;;
  domains) stack=SageDomains ;;
  data) stack=SageT9Data ;;
  *) usage ;;
esac
[[ "$action" == synth || -z "$mode" ]] || usage

# Resolve paths relative to the caller before the underlying CDK launchers change directory.
case "$assembly" in /*) ;; *) assembly="$PWD/$assembly" ;; esac
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""

if [[ "$action" == synth ]]; then
  case "$target:$mode" in
    runtime:|data:) options=(--strict --quiet) ;;
    runtime:model-disabled) options=(-c externalModel=disabled --strict --quiet) ;;
    data:supply-blocked) options=(-c t9SupplyRead=blocked --strict --quiet) ;;
    domains:) options=(active --strict --quiet) ;;
    *) usage ;;
  esac
  # Reserve a new directory so a failed synth cannot overwrite the rollback assembly.
  (umask 077; mkdir "$assembly")
  export SAGE_T9_RUNTIME_CDK_OUT="$assembly" SAGE_T9_DOMAINS_CDK_OUT="$assembly" SAGE_T9_DATA_CDK_OUT="$assembly"
  exec bash scripts/t9-ningxia.sh "$target-synth" "${options[@]}"
fi

account=$(aws sts get-caller-identity --query Account --output text)
[[ "$account" =~ ^[0-9]{12}$ ]]
template=$(jq -er --arg stack "$stack" --arg environment "aws://$account/$AWS_REGION" '
  .artifacts[$stack] | select(.type == "aws:cloudformation:stack" and .environment == $environment) |
  .properties | select((.stackName // $stack) == $stack) | .templateFile |
  select(. == ($stack + ".template.json"))' "$assembly/manifest.json")
[[ -f "$assembly/$template" ]]

case "$action" in
  diff)
    exec npx --no-install cdk diff "$stack" --app "$assembly" --exclusively --profile cn
    ;;
  deploy)
    exec npx --no-install cdk deploy "$stack" --app "$assembly" --exclusively --profile cn --require-approval broadening
    ;;
  verify-live)
    # Ignore CDK construct paths and CLI metadata. Compare the deployed resource definitions and outputs.
    canonical='del(.Metadata, .Resources.CDKMetadata) | .Resources |= map_values(del(.Metadata))'
    live_hash=$(aws cloudformation get-template --stack-name "$stack" --template-stage Original \
      --query TemplateBody --output json | jq -cS "$canonical" | shasum -a 256 | cut -d ' ' -f1)
    expected_hash=$(jq -cS "$canonical" "$assembly/$template" | shasum -a 256 | cut -d ' ' -f1)
    if [[ "$live_hash" != "$expected_hash" ]]; then
      printf '%s template hashes differ. Live %s, assembly %s.\n' "$stack" "$live_hash" "$expected_hash" >&2
      exit 1
    fi
    printf '%s deployed template SHA-256 %s\n' "$stack" "$live_hash"
    ;;
esac
