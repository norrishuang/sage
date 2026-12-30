#!/usr/bin/env bash
set -euo pipefail

usage() {
  echo 'Usage: scripts/deploy.sh {synth|diff|deploy} CONFIG.json' >&2
  exit 2
}
[[ $# == 2 ]] || usage
action=$1
case "$action" in synth|diff|deploy) ;; *) usage ;; esac
export SAGE_DEPLOY_CONFIG="$(cd "$(dirname "$2")" && pwd)/$(basename "$2")"
cd "$(dirname "${BASH_SOURCE[0]}")/.."
namespace=$(jq -er '.namespace | select(test("^sage-[a-z][a-z0-9]{2,9}$"))' "$SAGE_DEPLOY_CONFIG")
account=$(jq -er '.account | select(test("^[0-9]{12}$"))' "$SAGE_DEPLOY_CONFIG")
# Amazon Web Services China region; cn-northwest-1 unless the configuration names another.
region=$(jq -er '(.region // "cn-northwest-1") | select(test("^cn-(northwest|north)-1$"))' "$SAGE_DEPLOY_CONFIG")
export AWS_REGION="$region" AWS_DEFAULT_REGION="$region" AWS_PAGER=''
cdk() { ./node_modules/.bin/cdk "$@"; }

if [[ "$action" != synth ]]; then
  if [[ "$(aws sts get-caller-identity --query Account --output text)" != "$account" ]]; then
    echo 'The selected AWS identity is outside the configured deployment account.' >&2
    exit 1
  fi
fi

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
esac
