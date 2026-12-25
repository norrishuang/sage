#!/usr/bin/env bash
set -euo pipefail
cd "$(dirname "$0")/.."
run="sage-local-$$"
db="$run-db"
ontop="$run-ontop"
agent="$run-agent"
: "${SAGE_POSTGRES_JDBC:?Set SAGE_POSTGRES_JDBC to a readable PostgreSQL JDBC jar}"
test -r "$SAGE_POSTGRES_JDBC"
cleanup() {
  docker rm -f "$agent" "$ontop" "$db" >/dev/null 2>&1 || true
  docker network rm "$run" >/dev/null 2>&1 || true
}
trap cleanup EXIT

docker network create --internal "$run" >/dev/null
docker run -d --platform linux/amd64 --network "$run" --network-alias db --name "$db" \
  -e POSTGRES_HOST_AUTH_METHOD=trust postgres:16-alpine >/dev/null
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$db" pg_isready -h localhost -U postgres >/dev/null 2>&1; then break; fi
  sleep 1
done
{
  printf '%s\n' 'CREATE SCHEMA replenishment_poc; SET search_path = replenishment_poc;'
  sed "s/WITH (format = 'PARQUET') //" fixtures/athena/create-tables.sql
} | docker exec -i "$db" psql -v ON_ERROR_STOP=1 -U postgres
docker create --platform linux/amd64 --network "$run" --network-alias ontology --name "$ontop" \
  --entrypoint /opt/ontop/entrypoint.sh sage-ontop:local \
  --port 8080 --ontology /opt/ontop/replenishment-ontology.ttl --mapping /opt/ontop/replenishment.r2rml.ttl \
  --db-url jdbc:postgresql://db:5432/postgres --db-driver org.postgresql.Driver --db-user postgres \
  --db-password local-trust >/dev/null
docker cp "$SAGE_POSTGRES_JDBC" "$ontop:/opt/ontop/jdbc/postgresql.jar"
docker start "$ontop" >/dev/null
docker run -d --platform linux/amd64 --network "$run" --name "$agent" \
  -e SAGE_SPARQL_URL=http://ontology:8080/sparql sage-agent:local >/dev/null
for ((attempt = 0; attempt < 30; attempt++)); do
  if docker exec "$agent" node -e '
    fetch("http://ontology:8080/sparql?query=ASK%20%7B%7D")
      .then(r => { if (!r.ok) process.exit(1) }).catch(() => process.exit(1))
  '; then
    docker exec -i "$agent" node --input-type=module - < scripts/smoke.mjs
    exit
  fi
  if [[ $(docker inspect --format '{{.State.Running}}' "$ontop") != true ]]; then break; fi
  sleep 1
done
docker logs "$ontop"
exit 1
