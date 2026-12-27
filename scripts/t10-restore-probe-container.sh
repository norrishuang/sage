set -euo pipefail
shopt -s nullglob
stage=mount
pid=
finish() {
  status=$?
  if [[ -n "$pid" ]]; then kill "$pid" 2>/dev/null || true; fi
  if [[ "$status" != 0 ]]; then
    printf 'SAGE_T10_EVIDENCE {"failedStage":"%s"}\n' "$stage"
  fi
}
trap finish EXIT
copies=(/recovered/aws-backup-restore_*)
[[ ${#copies[@]} == 1 && -d "${copies[0]}" ]]
snapshot=${copies[0]}
if [[ "$SAGE_PROBE" == extensions ]]; then
  stage=repository
  mapfile -t repositories < <(find "$snapshot/rdf4j" -maxdepth 5 -type d -path '*/repositories/sage-qualification')
  [[ ${#repositories[@]} == 1 && -d "${repositories[0]}" ]]
  mkdir -p /root/.RDF4J/server/repositories
  cp -a "${repositories[0]}" /root/.RDF4J/server/repositories/
  stage=start
  catalina.sh run >/tmp/rdf4j-recovery.log 2>&1 &
  pid=$!
  endpoint=http://127.0.0.1:8080/rdf4j-server
  for ((attempt=0; attempt<90; attempt++)); do
    if curl --fail --silent "$endpoint/protocol" > /tmp/protocol; then break; fi
    kill -0 "$pid"
    sleep 2
  done
  [[ "$(cat /tmp/protocol)" == 12 ]]
  stage=query
  repository=$endpoint/repositories/sage-qualification
  count=$(curl --fail --silent -H 'Accept: text/plain' "$repository/size")
  curl --fail --silent -H 'Accept: application/n-quads' "$repository/statements" > /tmp/graph.nq
  [[ ! $(grep -E '(^|[[:space:]])_:' /tmp/graph.nq) ]]
  hash=$(LC_ALL=C sort /tmp/graph.nq | LC_ALL=C sed '/^$/d' | sed -z 's/\n$//' | sha256sum | cut -d' ' -f1)
  stage=comparison
  [[ "$count" == "$SAGE_GRAPH_SIZE" && "$hash" == "$SAGE_GRAPH_SHA256" ]]
  printf 'SAGE_T10_EVIDENCE {"protocol":12,"statementCount":%s,"graphSha256":"%s"}\n' "$count" "$hash"
else
  stage=project
  storage="$snapshot/vocbench/SemanticTurkeyData"
  base="$storage/projects/sage-t5-replenishment-east"
  [[ -s "$base/project.info" ]]
  cat "$base/project.info" >/dev/null
  stage=sealed
  mapfile -t sealed < <(find "$storage" -maxdepth 8 -type d -name "$SAGE_SHARD")
  [[ ${#sealed[@]} == 1 ]]
  stage=primary
  primary=()
  for id in core main; do
    if [[ -d "$base/repositories/$id" ]]; then primary+=("$base/repositories/$id"); fi
  done
  [[ ${#primary[@]} == 1 ]]
  main_count=$(find "${primary[0]}" -type f -size +0c | wc -l)
  sealed_count=$(find "${sealed[0]}" -type f -size +0c | wc -l)
  [[ $main_count -gt 0 && $sealed_count -gt 0 ]]
  find "${primary[0]}" "${sealed[0]}" -type f -size +0c -exec cat {} + >/dev/null
  printf 'SAGE_T10_EVIDENCE {"projectReadable":true,"primaryFiles":%d,"sealedFiles":%d}\n' "$main_count" "$sealed_count"
fi
