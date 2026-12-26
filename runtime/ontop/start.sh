#!/bin/sh
set -eu
: "${SAGE_AWS_REGION:?missing China region}"
: "${SAGE_WORKGROUP:?missing Athena workgroup}"
: "${SAGE_DATABASE:?missing Glue database}"
: "${SAGE_OUTPUT:?missing S3 query output}"
case "$SAGE_AWS_REGION" in cn-north-1|cn-northwest-1) ;; *) exit 2 ;; esac
export ONTOP_DB_DRIVER=com.simba.athena.jdbc.Driver
export ONTOP_DB_URL="jdbc:awsathena://AwsRegion=$SAGE_AWS_REGION;Schema=$SAGE_DATABASE;Workgroup=$SAGE_WORKGROUP;S3OutputLocation=$SAGE_OUTPUT;AwsCredentialsProviderClass=com.simba.athena.amazonaws.auth.DefaultAWSCredentialsProviderChain"
set -- --port 8080 --ontology /opt/ontop/replenishment-ontology.ttl \
  --mapping /opt/ontop/replenishment.r2rml.ttl --lazy
if [ "${SAGE_ONTOP_PORTAL:-false}" != true ]; then
  set -- "$@" --disable-portal-page
fi
exec /opt/ontop/entrypoint.sh "$@"
