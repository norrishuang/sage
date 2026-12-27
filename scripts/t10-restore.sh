#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "${BASH_SOURCE[0]}")/.."
export AWS_PROFILE=cn AWS_REGION=cn-northwest-1 AWS_DEFAULT_REGION=cn-northwest-1 AWS_PAGER=""
stack=SageT10Restore

output() {
  aws cloudformation describe-stacks --stack-name "$stack" \
    --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue | [0]" --output text
}

case "${1:-}" in
  synth|diff|deploy)
    args=(-c "operatorArn=$(aws sts get-caller-identity --query Arn --output text)")
    for binding in context:SageContext store:SageData t4:SageT4Data t5:SageT5Credentials \
      t6:SageT6Data t7:SageT7Metrics t8:SageT8 t9:SageT9Data; do
      bucket=$(aws cloudformation list-stack-resources --stack-name "${binding#*:}" \
        --query 'StackResourceSummaries[?ResourceType==`AWS::S3::Bucket`].PhysicalResourceId' --output text)
      [[ "$bucket" =~ ^sage[a-z0-9-]+$ ]]
      args+=(-c "${binding%%:*}=$bucket")
    done
    exec npx --no-install cdk "$1" "$stack" --app 'npx --no-install tsx bin/t10-restore.ts' \
      --profile cn --output "${SAGE_T10_RESTORE_OUT:-cdk.out/t10-restore}" "${args[@]}" "${@:2}"
    ;;
  efs-synth|efs-diff|efs-deploy)
    args=(-c "operatorArn=$(aws sts get-caller-identity --query Arn --output text)")
    for binding in extensions:SageExtensions vocbench:SageT5VocBench; do
      fs=$(aws cloudformation list-stack-resources --stack-name "${binding#*:}" \
        --query 'StackResourceSummaries[?ResourceType==`AWS::EFS::FileSystem`].PhysicalResourceId' --output text)
      [[ "$fs" =~ ^fs-[a-f0-9]+$ ]]
      args+=(-c "${binding%%:*}=$fs")
    done
    exec npx --no-install cdk "${1#efs-}" SageT10RestoreEfs \
      --app 'npx --no-install tsx bin/t10-restore-efs.ts' --profile cn \
      --output "${SAGE_T10_RESTORE_EFS_OUT:-cdk.out/t10-restore-efs}" "${args[@]}" "${@:2}"
    ;;
  probe-synth|probe-diff|probe-deploy)
    [[ $# -ge 4 ]]
    source=$2
    if [[ "$source" == extensions ]]; then
      live_stack=SageExtensions
      live_container=Rdf4j
    elif [[ "$source" == vocbench ]]; then
      live_stack=SageT5VocBench
      live_container=VocBench
    else
      exit 2
    fi
    if [[ "$1" == probe-deploy ]]; then
      [[ -n "${SAGE_T10_RESTORE_PROBE_JOB:-}" ]]
      jq -e --arg source "$source" --arg run "$3" '
        .action=="restore-status" and .source==$source and .run==$run' "$SAGE_T10_RESTORE_PROBE_JOB" >/dev/null
      check=$(bash "$0" efs-invoke "$SAGE_T10_RESTORE_PROBE_JOB")
      jq -e --arg fs "$4" '.state=="COMPLETED" and (.restoredArn | endswith("/"+$fs))' <<< "$check" >/dev/null
    fi
    template=$(aws cloudformation get-template --stack-name "$live_stack" --query TemplateBody --output json)
    image=$(jq -er --arg name "$live_container" '
      .Resources[].Properties.ContainerDefinitions[]? | select(.Name==$name) |
      .Image | (if type=="string" then . else (.["Fn::Sub"] // (.["Fn::Join"][1][-1])) end) |
      capture("/(?<repo>cdk-hnb659fds-container-assets-[0-9]+-cn-northwest-1)[:@](?<image>(?:sha256:)?[a-f0-9]{64})$") |
      [.repo,.image] | @tsv' <<< "$template")
    read -r repo version <<< "$image"
    args=(-c "operatorArn=$(aws sts get-caller-identity --query Arn --output text)")
    for binding in extensions:SageExtensions vocbench:SageT5VocBench; do
      id=$(aws cloudformation list-stack-resources --stack-name "${binding#*:}" \
        --query 'StackResourceSummaries[?ResourceType==`AWS::EFS::FileSystem`].PhysicalResourceId' --output text)
      args+=(-c "${binding%%:*}=$id")
    done
    vpc=$(aws cloudformation list-stack-resources --stack-name SageRuntime \
      --query 'StackResourceSummaries[?ResourceType==`AWS::EC2::VPC`].PhysicalResourceId | [0]' --output text)
    subnet=$(aws cloudformation list-stack-resources --stack-name SageRuntime \
      --query 'StackResourceSummaries[?ResourceType==`AWS::EC2::Subnet` && contains(LogicalResourceId,`PrivateSubnet`)].PhysicalResourceId | [0]' --output text)
    exec npx --no-install cdk "${1#probe-}" "SageT10RestoreProbe-$source" \
      --app 'npx --no-install tsx bin/t10-restore-probe.ts' --profile cn \
      --output "${SAGE_T10_RESTORE_PROBE_OUT:-cdk.out/t10-restore-probe-$source}" "${args[@]}" \
      -c "source=$source" -c "run=$3" -c "restoredFs=$4" -c "vpc=$vpc" -c "subnet=$subnet" \
      -c "repository=$repo" -c "image=$version" "${@:5}"
    ;;
  invoke|efs-invoke|probe-invoke)
    if [[ "$1" == efs-invoke ]]; then stack=SageT10RestoreEfs; fi
    if [[ "$1" == probe-invoke ]]; then
      [[ "$2" == extensions || "$2" == vocbench ]]
      stack="SageT10RestoreProbe-$2"
      shift
    fi
    [[ $# == 2 ]]
    umask 077
    result=$(mktemp)
    trap 'rm -f "$result"' EXIT
    failed=$(aws lambda invoke --function-name "$(output CopyFunction)" --cli-binary-format raw-in-base64-out \
      --cli-read-timeout 910 --payload "file://$2" --query FunctionError --output text "$result")
    if [[ "$failed" != None ]]; then
      jq '{errorType, errorMessage}' "$result" >&2
      exit 1
    fi
    if ! jq -e '.ok == true' "$result" >/dev/null; then
      jq '{awsOperation, awsCode}' "$result" >&2
      exit 1
    fi
    cat "$result"
    ;;
  references)
    runtime=$(aws cloudformation get-template --stack-name SageRuntime --query TemplateBody --output json)
    domains=$(aws cloudformation get-template --stack-name SageDomains --query TemplateBody --output json)
    jq -c '[.Resources[].Properties.ContainerDefinitions[]? | select(.Name=="Agent") |
      {model: [.Environment[]? | select(.Name=="DEEPSEEK_MODEL") | .Value][0],
       secretRefs: [.Secrets[]? | select(.Name=="DEEPSEEK_API_KEY") | .ValueFrom]}][]' <<< "$runtime"
    jq -c '[.Resources[].Properties.ContainerDefinitions[]? | select(.Name=="Domains") |
      {oidc: [.Environment[]? | select(.Name=="SAGE_OIDC_ISSUER" or .Name=="SAGE_OIDC_AUDIENCE")],
       secretRefs: [.Environment[]? | select(.Name|startswith("T5_SECRET_ARN_"))]}][]' <<< "$domains"
    for ref_stack in SageRuntime SageDomainsTestIdentity SageT5Credentials; do
      aws cloudformation describe-stacks --stack-name "$ref_stack" \
        --query 'Stacks[0].{stack:StackName,config:Outputs[?starts_with(OutputKey,`AgentCore`) || ends_with(OutputKey,`Arn`)]}' --output json
    done
    ;;
  *)
    echo 'Usage: bash scripts/t10-restore.sh {synth|diff|deploy|invoke <request.json>|efs-synth|efs-diff|efs-deploy|efs-invoke <request.json>|probe-{synth,diff,deploy} <alias> <run> <restored-fs> [context]|probe-invoke <alias> <request.json>|references}' >&2
    exit 2
    ;;
esac
