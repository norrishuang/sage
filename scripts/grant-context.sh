#!/usr/bin/env bash
set -euo pipefail
profile="${AWS_PROFILE:-cn}"
region="${AWS_REGION:-cn-northwest-1}"
case "$region" in cn-north-1|cn-northwest-1) ;; *) echo '请选择 AWS 中国区。' >&2; exit 2 ;; esac
account=$(aws --profile "$profile" --region "$region" sts get-caller-identity --query Account --output text)
[[ "$account" =~ ^[0-9]{12}$ ]]
for table in inventory_snapshot bill_of_materials supplier_qualification supplier_quote; do
  aws --profile "$profile" --region "$region" lakeformation grant-permissions \
    --principal "DataLakePrincipalIdentifier=arn:aws-cn:iam::$account:role/sage-context-query-$region" \
    --resource "{\"Table\":{\"CatalogId\":\"$account\",\"DatabaseName\":\"replenishment_poc\",\"Name\":\"$table\"}}" \
    --permissions SELECT
  printf '已授权工作台读取 %s\n' "$table"
done
