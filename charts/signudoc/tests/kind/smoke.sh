#!/usr/bin/env bash
# Installs the chart on a throwaway kind cluster and checks that SignuDoc runs.
#
# PostgreSQL and the chart are installed one right after the other, with no
# wait for the database in between: the migration Job has to cope with a
# database that is still starting.
#
# Needs docker, kind, kubectl, helm, jq, curl and openssl. Both images must
# exist locally:
#   docker build --target runner -t signudoc:dev .
#   docker build --target migrate -t signudoc:dev-migrate .
#
# Settings (environment):
#   RUNNER_IMAGE     app image, name:tag (default signudoc:dev)
#   MIGRATE_IMAGE    migration image, name:tag (default signudoc:dev-migrate)
#   KIND_NODE_IMAGE  kind node image (default: the one pinned below)
#   KIND_CLUSTER_NAME  cluster name (default: signudoc-smoke- plus a random suffix)
#   KEEP_CLUSTER=1   leave the cluster and its kubeconfig in place for debugging
#
# The script uses its own kubeconfig in a temporary directory and never reads
# or changes ~/.kube/config. It deletes only the cluster it created itself.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
CHART="$HERE/../.."
PDF_FONTS_SOURCE="$HERE/../../../../src/lib/services/pdf-fonts.ts"
RUNNER_IMAGE=${RUNNER_IMAGE:-signudoc:dev}
MIGRATE_IMAGE=${MIGRATE_IMAGE:-signudoc:dev-migrate}
# The default node image of kind v0.33.0, Kubernetes 1.37.0.
KIND_NODE_IMAGE=${KIND_NODE_IMAGE:-kindest/node:v1.37.0@sha256:a1ed56cfb0e7b93589bdf97c8cd566405a265939e3620fc4f5de89adff580ae5}
KIND_CLUSTER_NAME=${KIND_CLUSTER_NAME:-signudoc-smoke-$(openssl rand -hex 3)}
KEEP_CLUSTER=${KEEP_CLUSTER:-0}
POSTGRES_IMAGE=postgres:17-alpine
NS=signudoc
NS_NO_TOKEN=signudoc-no-setup-token

TMP=$(mktemp -d)
export KUBECONFIG="$TMP/kubeconfig"
CLUSTER_CREATED=0
PROXY_PID=""
PROXY_URL=""

log() { printf '\n==> %s\n' "$*"; }

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# poll <what> <seconds> <command...>: runs the command every 2 seconds until it
# succeeds. Stops the script with a message naming <what> when time runs out.
poll() {
  local what=$1 seconds=$2
  shift 2
  local deadline=$((SECONDS + seconds))
  until "$@" >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      fail "timed out after ${seconds}s waiting for: $what"
    fi
    sleep 2
  done
}

diagnose() {
  [ -s "$KUBECONFIG" ] || return 0
  local ns
  printf '\n==== Diagnostics (no Secret objects are printed) ====\n' >&2
  for ns in "$NS" "$NS_NO_TOKEN"; do
    kubectl get namespace "$ns" >/dev/null 2>&1 || continue
    printf '\n---- namespace %s ----\n' "$ns" >&2
    kubectl -n "$ns" get pods,jobs,cronjobs,pvc -o wide >&2 || true
    kubectl -n "$ns" get events --sort-by=.lastTimestamp >&2 || true
    kubectl -n "$ns" describe pods >&2 || true
    local pod
    for pod in $(kubectl -n "$ns" get pods -o name 2>/dev/null); do
      printf '\n---- logs %s ----\n' "$pod" >&2
      kubectl -n "$ns" logs "$pod" --all-containers --tail=60 >&2 || true
    done
  done
}

cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [ "$status" -ne 0 ]; then
    diagnose
  fi
  if [ -n "$PROXY_PID" ]; then
    kill "$PROXY_PID" 2>/dev/null
  fi
  if [ "$KEEP_CLUSTER" = 1 ] && [ "$CLUSTER_CREATED" = 1 ]; then
    printf '\nKEEP_CLUSTER=1: cluster %s kept. Use it with:\n  export KUBECONFIG=%s\nDelete it with:\n  kind delete cluster --name %s --kubeconfig %s\n' \
      "$KIND_CLUSTER_NAME" "$KUBECONFIG" "$KIND_CLUSTER_NAME" "$KUBECONFIG" >&2
  else
    if [ "$CLUSTER_CREATED" = 1 ]; then
      log "Deleting cluster $KIND_CLUSTER_NAME"
      kind delete cluster --name "$KIND_CLUSTER_NAME" --kubeconfig "$KUBECONFIG"
    fi
    rm -rf "$TMP"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

require_tools() {
  local tool
  for tool in docker kind kubectl helm jq curl openssl; do
    command -v "$tool" >/dev/null || fail "$tool is not installed or not in PATH"
  done
}

# Splits name:tag into the repository and tag values the chart takes.
image_repository() { printf '%s' "${1%:*}"; }
image_tag() { printf '%s' "${1##*:}"; }

require_image() {
  local image=$1
  [[ ${image##*/} == *:* ]] || fail "image '$image' must be written as name:tag"
  docker image inspect "$image" >/dev/null 2>&1 ||
    fail "image '$image' does not exist locally. Build it first, see the header of this script"
}

create_cluster() {
  if kind get clusters 2>/dev/null | grep -Fxq "$KIND_CLUSTER_NAME"; then
    fail "a kind cluster named $KIND_CLUSTER_NAME already exists. It was not created by this run, so it is left alone. Set KIND_CLUSTER_NAME to another name"
  fi
  log "Creating kind cluster $KIND_CLUSTER_NAME"
  CLUSTER_CREATED=1
  kind create cluster --name "$KIND_CLUSTER_NAME" --image "$KIND_NODE_IMAGE" \
    --kubeconfig "$KUBECONFIG" --wait 180s
  log "Loading images into the cluster"
  kind load docker-image "$RUNNER_IMAGE" "$MIGRATE_IMAGE" --name "$KIND_CLUSTER_NAME"
  # Pull the database image now, so the time to download it does not count
  # against the migration Job's retries. The database itself is not started.
  docker exec "$KIND_CLUSTER_NAME-control-plane" crictl pull "docker.io/library/$POSTGRES_IMAGE"
}

write_values() {
  cat >"$TMP/values.yaml" <<EOF
image:
  repository: $(image_repository "$RUNNER_IMAGE")
  tag: "$(image_tag "$RUNNER_IMAGE")"
migration:
  image:
    repository: $(image_repository "$MIGRATE_IMAGE")
    tag: "$(image_tag "$MIGRATE_IMAGE")"
appUrl: http://localhost
clientIpHeader: x-real-ip
storage:
  size: 1Gi
EOF
}

# create_secrets <namespace> <with setup token: yes|no>
create_secrets() {
  local ns=$1 with_token=$2 password
  password=$(openssl rand -hex 16)
  kubectl create namespace "$ns" >/dev/null
  printf 'POSTGRES_PASSWORD=%s\n' "$password" >"$TMP/postgres.env"
  {
    printf 'DATABASE_URL=postgres://signudoc:%s@postgres:5432/signudoc\n' "$password"
    printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'CRON_SECRET=%s\n' "$(openssl rand -hex 32)"
    if [ "$with_token" = yes ]; then
      printf 'SETUP_TOKEN=%s\n' "$(openssl rand -hex 16)"
    fi
  } >"$TMP/signudoc.env"
  kubectl -n "$ns" create secret generic postgres-auth --from-env-file="$TMP/postgres.env" >/dev/null
  kubectl -n "$ns" create secret generic signudoc-env --from-env-file="$TMP/signudoc.env" >/dev/null
  rm -f "$TMP/postgres.env" "$TMP/signudoc.env"
}

helm_install() {
  helm upgrade --install signudoc "$CHART" --namespace "$NS" \
    -f "$TMP/values.yaml" --wait --timeout 10m "$@"
}

# The migration Job is a hook that Helm deletes after it succeeds, but the
# events that name the pods it created stay. The database starts late (see
# postgres.yaml), so more than one pod proves that the first attempt failed and
# the Job tried again.
check_migration_retried() {
  local pods
  pods=$(kubectl -n "$NS" get events -o json |
    jq '[.items[] | select(.involvedObject.kind == "Job" and .involvedObject.name == "signudoc-migrate" and .reason == "SuccessfulCreate")] | length')
  echo "migration Job created $pods pod(s)"
  [ "$pods" -ge 2 ] ||
    fail "the migration Job created $pods pod(s), expected a retry: its first attempt should have met a database that was not ready"
}

app_pod_uids() {
  kubectl -n "$NS" get pods -l app.kubernetes.io/name=signudoc,app.kubernetes.io/instance=signudoc -o json |
    jq -r '.items[] | select(.metadata.deletionTimestamp == null) | .metadata.uid'
}

single_app_pod_uid() {
  local uids
  uids=$(app_pod_uids)
  [ "$(printf '%s\n' "$uids" | grep -c .)" = 1 ] && printf '%s\n' "$uids"
}

start_proxy() {
  # The API server's proxy reaches the Service without a port-forward that
  # would break whenever the pod is replaced.
  kubectl proxy --port=0 --address=127.0.0.1 >"$TMP/proxy.log" 2>&1 &
  PROXY_PID=$!
  poll "kubectl proxy to start" 30 grep -q 'Starting to serve on' "$TMP/proxy.log"
  PROXY_URL="http://$(sed -n 's/.*Starting to serve on //p' "$TMP/proxy.log")"
  PROXY_URL="$PROXY_URL/api/v1/namespaces/$NS/services/signudoc:80/proxy"
}

http_status() { curl -s -o /dev/null --max-time 10 -w '%{http_code}' "$PROXY_URL$1"; }

expect_status() {
  local path=$1 want=$2 got=""
  local deadline=$((SECONDS + 60))
  while [ "$got" != "$want" ]; do
    got=$(http_status "$path" || true)
    if [ "$got" = "$want" ]; then
      break
    fi
    if ((SECONDS >= deadline)); then
      fail "GET $path answered ${got:-nothing}, expected $want (waited 60s)"
    fi
    sleep 2
  done
  echo "GET $path -> $got"
}

job_succeeded() { [ "$(kubectl -n "$NS" get job "$1" -o jsonpath='{.status.succeeded}')" = 1 ]; }

run_cronjob() {
  local cronjob=$1 job=$1-smoke
  kubectl -n "$NS" create job --from="cronjob/$cronjob" "$job" >/dev/null
  local deadline=$((SECONDS + 180))
  until job_succeeded "$job"; do
    if [ "$(kubectl -n "$NS" get job "$job" -o jsonpath='{.status.failed}')" -ge 1 ] 2>/dev/null; then
      kubectl -n "$NS" logs "job/$job" >&2 || true
      fail "job $job (from cronjob/$cronjob) failed"
    fi
    if ((SECONDS >= deadline)); then
      fail "timed out after 180s waiting for job $job (from cronjob/$cronjob) to complete"
    fi
    sleep 2
  done
  echo "cronjob/$cronjob ran to completion"
}

psql_app() {
  kubectl -n "$NS" exec postgres-0 -- psql -U signudoc -d signudoc -v ON_ERROR_STOP=1 -tA -c "$1"
}

check_data_survives_upgrade() {
  local marker uid_before uid_after path=/app/.data/storage/smoke.txt
  marker=$(openssl rand -hex 8)

  log "Writing a database row and a document file"
  [ "$(psql_app "SELECT to_regclass('public.\"user\"') IS NOT NULL")" = t ] ||
    fail "the migration did not create the app schema (table \"user\" is missing)"
  psql_app "CREATE TABLE smoke_marker (value text PRIMARY KEY); INSERT INTO smoke_marker VALUES ('$marker')" >/dev/null
  # exec runs as the pod's user, the same one that writes documents.
  kubectl -n "$NS" exec deploy/signudoc -- sh -c "printf %s '$marker' > $path"
  [ "$(kubectl -n "$NS" exec deploy/signudoc -- stat -c %u "$path")" = 1000 ] ||
    fail "the test file in /app/.data/storage is not owned by UID 1000"
  uid_before=$(single_app_pod_uid) || fail "expected exactly one app pod before the upgrade"

  log "Upgrading with a changed setting so that a new pod starts"
  helm_install --set config.SMOKE_REVISION=2
  poll "exactly one app pod after the upgrade" 120 single_app_pod_uid
  uid_after=$(single_app_pod_uid)
  [ "$uid_before" != "$uid_after" ] ||
    fail "the app pod was not replaced by the upgrade (UID $uid_before)"
  echo "app pod replaced: $uid_before -> $uid_after"

  [ "$(psql_app "SELECT value FROM smoke_marker")" = "$marker" ] ||
    fail "the database row did not survive the upgrade"
  [ "$(kubectl -n "$NS" exec deploy/signudoc -- cat "$path")" = "$marker" ] ||
    fail "the file in /app/.data/storage did not survive the upgrade"
  echo "database row and document file survived the upgrade"
  expect_status /api/health/ready 204
}

# Prints the files that src/lib/services/pdf-fonts.ts reads at run time, as
# paths below the working directory of the app. It reads the paths from the
# module, so that a new font or a moved file is checked without a change here.
pdf_runtime_files() {
  local directory fonts subsetter
  [ -r "$PDF_FONTS_SOURCE" ] || fail "cannot read $PDF_FONTS_SOURCE"
  directory=$(sed -n 's/^const FONT_DIRECTORY = path.join(process.cwd(), \(.*\));$/\1/p' "$PDF_FONTS_SOURCE" |
    grep -o '"[^"]*"' | tr -d '"' | paste -sd/ -)
  fonts=$(grep -o 'path.join(FONT_DIRECTORY, "[^"]*")' "$PDF_FONTS_SOURCE" | sed 's/.*, "//; s/")$//')
  subsetter=$(awk '/^const SUBSETTER_PATH = path.join\($/ {inside = 1; next} inside && /^\);$/ {exit} inside' "$PDF_FONTS_SOURCE" |
    grep -o '"[^"]*"' | tr -d '"' | paste -sd/ -)
  if [ -z "$directory" ] || [ -z "$fonts" ] || [ -z "$subsetter" ]; then
    fail "found no font files or subsetter in $PDF_FONTS_SOURCE: update pdf_runtime_files in this script"
  fi
  printf '%s\n' "$fonts" | sed "s|^|$directory/|"
  printf '%s\n' "$subsetter"
}

# Finishing a document reads fonts and a WebAssembly file from the image. No
# other test notices if one is missing.
check_pdf_files() {
  local files file count=0
  # An assignment keeps the exit status of the command, so a failure stops the script.
  files=$(pdf_runtime_files)
  while read -r file; do
    kubectl -n "$NS" exec deploy/signudoc -- test -s "/app/$file" ||
      fail "/app/$file is missing or empty in the app image: finishing a document would fail"
    count=$((count + 1))
  done <<<"$files"
  echo "all $count files that pdf-fonts.ts reads exist in the app image and are not empty"
}

describe_no_token_pod() {
  kubectl -n "$NS_NO_TOKEN" describe pod -l app.kubernetes.io/name=signudoc
}

names_missing_token() { describe_no_token_pod | grep -q "couldn't find key SETUP_TOKEN"; }

check_missing_setup_token() {
  log "A Secret without SETUP_TOKEN must be named in the pod description"
  create_secrets "$NS_NO_TOKEN" no
  # No --wait and no migration: the pod is expected to never start.
  helm upgrade --install signudoc "$CHART" --namespace "$NS_NO_TOKEN" \
    -f "$TMP/values.yaml" --set migration.mode=disabled >/dev/null
  poll "kubectl describe pod to name the missing key SETUP_TOKEN" 120 names_missing_token
  describe_no_token_pod | grep -m1 "couldn't find key SETUP_TOKEN"
}

main() {
  require_tools
  require_image "$RUNNER_IMAGE"
  require_image "$MIGRATE_IMAGE"
  write_values
  create_cluster

  log "Installing PostgreSQL and the chart without waiting in between"
  create_secrets "$NS" yes
  kubectl -n "$NS" apply -f "$HERE/postgres.yaml"
  helm_install
  check_migration_retried

  start_proxy
  log "Health and setup page"
  expect_status /api/health/ready 204
  expect_status /setup 200
  log "PDF fonts and subsetter in the app image"
  check_pdf_files

  log "Scheduled jobs"
  run_cronjob signudoc-retention
  run_cronjob signudoc-webhooks

  check_data_survives_upgrade
  check_missing_setup_token

  log "All checks passed"
}

main "$@"
