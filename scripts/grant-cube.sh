#!/usr/bin/env bash
set -euo pipefail
export AWS_PROFILE="${AWS_PROFILE:-cn}" AWS_REGION="${AWS_REGION:-cn-northwest-1}"
case "$AWS_REGION" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
account=$(aws sts get-caller-identity --query Account --output text)
[[ "$account" =~ ^[0-9]{12}$ ]]
aws lakeformation grant-permissions \
  --principal "DataLakePrincipalIdentifier=arn:aws-cn:iam::$account:role/sage-cube-query-$AWS_REGION" \
  --resource "{\"Table\":{\"CatalogId\":\"$account\",\"DatabaseName\":\"replenishment_poc\",\"Name\":\"inventory_snapshot\"}}" \
  --permissions SELECT
