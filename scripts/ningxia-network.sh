#!/usr/bin/env bash

load_network() {
  local resources subnets
  resources=$(aws cloudformation list-stack-resources --stack-name SageRuntime --output json)
  export SAGE_T2_VPC_ID SAGE_T2_CLUSTER SAGE_T2_CONNECTOR_SG SAGE_T2_AZS SAGE_T2_SUBNETS
  SAGE_T2_VPC_ID=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::VPC").PhysicalResourceId' <<< "$resources")
  SAGE_T2_CLUSTER=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::ECS::Cluster").PhysicalResourceId' <<< "$resources")
  SAGE_T2_CONNECTOR_SG=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::SecurityGroup" and (.LogicalResourceId | startswith("SessionSecurity"))).PhysicalResourceId' <<< "$resources")
  subnets=$(jq -er '.StackResourceSummaries[] | select(.ResourceType=="AWS::EC2::Subnet" and (.LogicalResourceId | startswith("NetworkPrivateSubnet"))).PhysicalResourceId' <<< "$resources")
  local subnet_ids=()
  while IFS= read -r subnet_id; do subnet_ids+=("$subnet_id"); done <<< "$subnets"
  subnets=$(aws ec2 describe-subnets --subnet-ids "${subnet_ids[@]}" --output json)
  SAGE_T2_AZS=$(jq -er --arg vpc "$SAGE_T2_VPC_ID" '.Subnets | select(length > 0 and all(.VpcId == $vpc and .MapPublicIpOnLaunch == false)) | sort_by(.AvailabilityZone) | map(.AvailabilityZone) | join(",")' <<< "$subnets")
  SAGE_T2_SUBNETS=$(jq -er '.Subnets | sort_by(.AvailabilityZone) | map(.SubnetId) | join(",")' <<< "$subnets")
}
