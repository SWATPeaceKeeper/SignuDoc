#!/usr/bin/env bash
# Starts the Docker Compose stack of deploy/docker and checks that SignuDoc runs.
#
# Needs docker with the Compose plugin, node, curl and openssl. Both images
# must exist locally:
#   docker build --target runner -t signudoc:dev .
#   docker build --target migrate -t signudoc:dev-migrate .
#
# Settings (environment):
#   SIGNUDOC_IMAGE          app image, name:tag (default signudoc:dev)
#   SIGNUDOC_MIGRATE_IMAGE  migration image, name:tag (default signudoc:dev-migrate)
#
# Every run uses its own Compose projects, its own settings files in a
# temporary directory, a free port on 127.0.0.1 and secrets generated on the
# spot. A deploy/docker/.env is never read, and only the projects and volumes
# created here are removed at the end.
#
# A normal run takes about 40 seconds.
set -euo pipefail

HERE=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)
STACK_FILE="$HERE/docker-compose.yml"
SIGNUDOC_IMAGE=${SIGNUDOC_IMAGE:-signudoc:dev}
SIGNUDOC_MIGRATE_IMAGE=${SIGNUDOC_MIGRATE_IMAGE:-signudoc:dev-migrate}
export SIGNUDOC_IMAGE SIGNUDOC_MIGRATE_IMAGE
RUN_ID=$(openssl rand -hex 3)
REQUIRED_SETTINGS=(APP_URL POSTGRES_PASSWORD BETTER_AUTH_SECRET CRON_SECRET SETUP_TOKEN CLIENT_IP_HEADER)

# A value in the caller's shell would win over the settings file of a stack.
unset "${REQUIRED_SETTINGS[@]}" HTTP_PORT COMPOSE_PROJECT_NAME COMPOSE_FILE COMPOSE_PROFILES

TMP=$(mktemp -d)
STACKS=()
BADPW_PID=""

log() { printf '\n==> %s\n' "$*"; }

fail() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

# poll <what> <seconds> <command...>: runs the command every second until it
# succeeds. Stops the script with a message naming <what> when time runs out.
poll() {
  local what=$1 seconds=$2
  shift 2
  local deadline=$((SECONDS + seconds))
  until "$@" >/dev/null 2>&1; do
    if ((SECONDS >= deadline)); then
      fail "timed out after ${seconds}s waiting for: $what"
    fi
    sleep 1
  done
}

# dc <stack> <compose arguments...>: runs Compose for one stack. The stack's
# directory supplies the .env file, whatever the current directory is.
dc() {
  local stack=$1
  shift
  docker compose -p "signudoc-smoke-$RUN_ID-$stack" -f "$STACK_FILE" \
    --project-directory "$TMP/$stack" "$@"
}

diagnose() {
  local stack
  printf '\n==== Diagnostics ====\n' >&2
  for stack in "${STACKS[@]}"; do
    printf '\n---- stack %s ----\n' "$stack" >&2
    dc "$stack" ps -a >&2 || true
    dc "$stack" logs --no-color --tail=60 >&2 || true
  done
}

cleanup() {
  local status=$?
  trap - EXIT
  set +e
  if [ "$status" -ne 0 ] && [ "${#STACKS[@]}" -gt 0 ]; then
    diagnose
  fi
  # The background check may still be starting its stack. Stop it and wait, so
  # that its "up" cannot run after the "down" below and leave containers behind.
  if [ -n "$BADPW_PID" ]; then
    pkill -TERM -P "$BADPW_PID" 2>/dev/null
    wait "$BADPW_PID" 2>/dev/null
  fi
  local stack
  for stack in "${STACKS[@]}"; do
    dc "$stack" down --volumes --remove-orphans --timeout 5 >/dev/null 2>&1
  done
  rm -rf "$TMP"
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT TERM

require_tools() {
  local tool
  for tool in docker node curl openssl; do
    command -v "$tool" >/dev/null || fail "$tool is not installed or not in PATH"
  done
  docker compose version >/dev/null 2>&1 || fail "the Docker Compose plugin is not installed"
}

require_image() {
  docker image inspect "$1" >/dev/null 2>&1 ||
    fail "image '$1' does not exist locally. Build it first, see the header of this script"
}

free_port() {
  node -e "const s = require('node:net').createServer().listen(0, '127.0.0.1', () => { console.log(s.address().port); s.close(); })"
}

# new_stack <stack> <port> [password]: creates the settings file of a stack
# with generated secrets.
new_stack() {
  local stack=$1 port=$2 password=${3:-$(openssl rand -hex 16)}
  mkdir -p "$TMP/$stack"
  {
    printf 'APP_URL=http://127.0.0.1:%s\n' "$port"
    printf 'HTTP_PORT=%s\n' "$port"
    printf "POSTGRES_PASSWORD='%s'\n" "$password"
    printf 'BETTER_AUTH_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'CRON_SECRET=%s\n' "$(openssl rand -hex 32)"
    printf 'SETUP_TOKEN=%s\n' "$(openssl rand -hex 16)"
    printf 'CLIENT_IP_HEADER=x-real-ip\n'
    # NODE_ENV must not reach the app, and an optional setting must.
    printf 'NODE_ENV=development\n'
    printf 'SMOKE_MARKER=marker-%s\n' "$RUN_ID"
  } >"$TMP/$stack/.env"
}

# expect_config_error <stack> <text>: Compose must refuse the stack's settings
# and its message must contain <text>.
expect_config_error() {
  local stack=$1 text=$2 output
  if output=$(dc "$stack" config --quiet 2>&1); then
    fail "Compose accepted the settings, expected it to refuse them ($text)"
  fi
  grep -Fq -- "$text" <<<"$output" ||
    fail "Compose refused the settings, but its message does not mention '$text'"
  echo "refused, naming: $text"
}

# expect_config_error_any <stack>: Compose must refuse the stack's settings and
# name a required setting. Some Compose versions report only the first missing
# value, so no check relies on one message naming several.
expect_config_error_any() {
  local stack=$1 setting output
  if output=$(dc "$stack" config --quiet 2>&1); then
    fail "Compose accepted the settings, expected it to refuse them"
  fi
  for setting in "${REQUIRED_SETTINGS[@]}"; do
    if grep -Fq -- "$setting is not set" <<<"$output"; then
      echo "refused, naming: $setting"
      return
    fi
  done
  fail "Compose refused the settings, but its message names no required setting: $output"
}

check_missing_settings() {
  local setting stack
  log "Compose must refuse when there is no .env file at all, and when values are missing"
  mkdir -p "$TMP/config"
  expect_config_error config "cp .env.example .env"
  : >"$TMP/config/.env"
  expect_config_error_any config
  for setting in "${REQUIRED_SETTINGS[@]}"; do
    # Project names must be lower case.
    stack=config-${setting,,}
    new_stack "$stack" 3000
    grep -v "^$setting=" "$TMP/$stack/.env" >"$TMP/$stack/.env.new"
    mv "$TMP/$stack/.env.new" "$TMP/$stack/.env"
    expect_config_error "$stack" "$setting is not set"
  done
}

# The template is what a person has after "cp .env.example .env": the values
# are there but empty, which Compose must refuse as well. For each required
# setting, every other one is filled in and this one is left empty, so Compose
# has exactly one value to name.
check_template_is_refused() {
  local setting other stack value
  log "Compose must refuse the template as it ships, and an empty value for each setting"
  mkdir -p "$TMP/template"
  cp "$HERE/.env.example" "$TMP/template/.env"
  expect_config_error_any template
  for setting in "${REQUIRED_SETTINGS[@]}"; do
    stack=template-${setting,,}
    mkdir -p "$TMP/$stack"
    cp "$HERE/.env.example" "$TMP/$stack/.env"
    for other in "${REQUIRED_SETTINGS[@]}"; do
      grep -q "^$other=" "$TMP/$stack/.env" ||
        fail "the template has no line for $other"
      value=filled
      [ "$other" = "$setting" ] && value=
      sed "s|^$other=.*|$other=$value|" "$TMP/$stack/.env" >"$TMP/$stack/.env.new"
      mv "$TMP/$stack/.env.new" "$TMP/$stack/.env"
    done
    expect_config_error "$stack" "$setting is not set"
  done
}

# The build blocks are not used while the images exist, so only the resolved
# configuration shows them. Run from a copy of the layout (deploy/docker below
# the repository root), the build context must be that root.
check_build_blocks() {
  log "The build blocks resolve to the repository root and the right targets"
  local tree got want
  tree=$(cd "$TMP" && pwd -P)/tree
  mkdir -p "$tree/deploy/docker"
  cp "$STACK_FILE" "$tree/deploy/docker/"
  cp "$TMP/main/.env" "$tree/deploy/docker/.env"
  got=$(docker compose -f "$tree/deploy/docker/docker-compose.yml" \
    --project-directory "$tree/deploy/docker" config --format json |
    node -e '
      const config = JSON.parse(require("node:fs").readFileSync(0, "utf8"));
      for (const name of ["app", "migrate", "scheduler"]) {
        const build = config.services[name].build ?? {};
        console.log(name, build.context, build.target);
      }')
  want="app $tree runner
migrate $tree migrate
scheduler $tree runner"
  [ "$got" = "$want" ] ||
    fail "build context and target are '$got', expected '$want'"
  echo "$got"
}

http_status() { curl -s -o /dev/null --max-time 10 -w '%{http_code}' "http://127.0.0.1:$PORT$1"; }

expect_status() {
  local path=$1 want=$2 got=""
  local deadline=$((SECONDS + 60))
  while [ "$got" != "$want" ]; do
    got=$(http_status "$path" || true)
    [ "$got" = "$want" ] && break
    if ((SECONDS >= deadline)); then
      fail "GET $path answered ${got:-nothing}, expected $want (waited 60s)"
    fi
    sleep 1
  done
  echo "GET $path -> $got"
}

start_stack() {
  log "Starting the stack and waiting until it is healthy"
  if ! dc main up --detach --wait --wait-timeout 180 >"$TMP/up.log" 2>&1; then
    cat "$TMP/up.log" >&2
    fail "the stack did not become healthy within 180s"
  fi
}

scheduler_logged() {
  local output
  output=$(dc main logs --no-color --no-log-prefix scheduler 2>&1)
  grep -q "^[^ ]* $1 completed" <<<"$output"
}

check_jobs() {
  log "Jobs: the scheduler runs both at start, and they can be run by hand as in the guide"
  poll "the scheduler to log a finished retention run" 60 scheduler_logged retention
  poll "the scheduler to log a finished webhooks run" 60 scheduler_logged webhooks
  local job pids=()
  for job in retention webhooks; do
    dc main exec -T scheduler \
      node scripts/container/run-job.mjs "$job" >"$TMP/job-$job.log" 2>&1 &
    pids+=($!)
  done
  for job in retention webhooks; do
    wait "${pids[0]}" || fail "job $job failed: $(cat "$TMP/job-$job.log")"
    pids=("${pids[@]:1}")
    echo "job $job: $(cat "$TMP/job-$job.log")"
  done
}

check_isolation() {
  log "The database has no published port and no route out"
  local db_id
  db_id=$(dc main ps --quiet db)
  [ -n "$db_id" ] || fail "the db container does not exist"
  [ -z "$(docker port "$db_id")" ] ||
    fail "the db container publishes a port"
  [ "$(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$db_id")" = "signudoc-smoke-$RUN_ID-main_internal " ] ||
    fail "the db container is not only in the internal network"
  [ "$(docker network inspect -f '{{.Internal}}' "signudoc-smoke-$RUN_ID-main_internal")" = true ] ||
    fail "the internal network is not marked internal"
  echo "db: no port, only the internal network"
}

# The project name in the file decides the names of the volumes. Another name
# would give an existing installation empty volumes.
check_project_name() {
  local name
  name=$(docker compose -f "$STACK_FILE" --project-directory "$TMP/main" config |
    sed -n 's/^name: //p')
  [ "$name" = signudoc-server ] ||
    fail "the project name in docker-compose.yml is '$name', expected signudoc-server"
  echo "project name: $name"
}

check_environment() {
  log "The app runs in production and reads the optional settings of .env"
  local got
  got=$(dc main exec -T app printenv NODE_ENV)
  [ "$got" = production ] ||
    fail "NODE_ENV in the app container is '$got', expected production (.env sets development)"
  got=$(dc main exec -T app printenv SMOKE_MARKER || true)
  [ "$got" = "marker-$RUN_ID" ] ||
    fail "the optional setting SMOKE_MARKER of .env did not reach the app (read back '$got')"
  echo "NODE_ENV=production, SMOKE_MARKER reached the app"
}

# The app sends mail and checks passwords against a breach list, so it needs a
# network with a route out.
check_app_network() {
  log "The app is attached to a network that is not internal"
  local id name found=""
  id=$(dc main ps --quiet app)
  for name in $(docker inspect -f '{{range $name, $_ := .NetworkSettings.Networks}}{{$name}} {{end}}' "$id"); do
    if [ "$(docker network inspect -f '{{.Internal}}' "$name")" = false ]; then
      found=$name
    fi
  done
  [ -n "$found" ] || fail "the app is attached to internal networks only"
  echo "app: network $found has a route out"
}

check_hardening() {
  log "The app is published on 127.0.0.1 only, and the app containers are locked down"
  local service id want="true [ALL] [no-new-privileges:true]" got
  id=$(dc main ps --quiet app)
  [ "$(docker port "$id" 3000/tcp)" = "127.0.0.1:$PORT" ] ||
    fail "the app is published as '$(docker port "$id" 3000/tcp)', expected 127.0.0.1:$PORT"
  for service in app migrate scheduler; do
    id=$(dc main ps --all --quiet "$service")
    got=$(docker inspect -f '{{.HostConfig.ReadonlyRootfs}} {{.HostConfig.CapDrop}} {{.HostConfig.SecurityOpt}}' "$id")
    [ "$got" = "$want" ] ||
      fail "$service: read-only root, dropped capabilities and security options are '$got', expected '$want'"
    echo "$service: read-only root, all capabilities dropped, no-new-privileges"
  done
}

psql_db() {
  dc main exec -T db psql -U signudoc -d signudoc -v ON_ERROR_STOP=1 -tA -c "$1"
}

storage_file=/app/.data/storage/smoke.txt

check_data_survives_restart() {
  local marker row file owner
  marker=$(openssl rand -hex 8)

  log "Writing a database row and a document file"
  [ "$(psql_db "SELECT to_regclass('public.\"user\"') IS NOT NULL")" = t ] ||
    fail "the migration did not create the app schema (table \"user\" is missing)"
  psql_db "CREATE TABLE smoke_marker (value text PRIMARY KEY); INSERT INTO smoke_marker VALUES ('$marker')" >/dev/null
  dc main exec -T app sh -c "printf %s '$marker' > $storage_file"
  owner=$(dc main exec -T app stat -c %u "$storage_file")
  [ "$owner" = 1000 ] || fail "the test file in /app/.data/storage is owned by UID $owner, expected 1000"
  row=$(psql_db "SELECT value FROM smoke_marker")
  [ "$row" = "$marker" ] || fail "the database row was not written (read back '$row')"

  log "down and up again"
  dc main down --timeout 20 >/dev/null 2>&1
  start_stack
  expect_status /api/health/ready 204

  row=$(psql_db "SELECT value FROM smoke_marker" 2>&1 || true)
  file=$(dc main exec -T app cat "$storage_file" 2>&1 || true)
  [ "$row" = "$marker" ] || fail "the database row did not survive down and up (read back '$row')"
  [ "$file" = "$marker" ] || fail "the file in /app/.data/storage did not survive down and up (read back '$file')"
  echo "database row and document file survived down and up"
}

check_scheduler_stops_fast() {
  log "The scheduler stops on request"
  local started elapsed_ms exit_code id
  id=$(dc main ps --quiet scheduler)
  started=$(date +%s%N)
  dc main stop scheduler >/dev/null 2>&1
  elapsed_ms=$((($(date +%s%N) - started) / 1000000))
  exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$id")
  echo "stop took ${elapsed_ms} ms, exit code $exit_code"
  [ "$elapsed_ms" -lt 5000 ] || fail "stopping the scheduler took ${elapsed_ms} ms, expected under 5000"
  [ "$exit_code" = 0 ] || fail "the scheduler exited with $exit_code after stop, expected 0 (SIGTERM was not handled)"
}

# A password with @ / # cannot be part of the database address. The migration
# has to fail, and the app must not start on a database it cannot reach.
check_unusable_password() {
  local migrate_id exit_code running migrate_log
  if dc badpw up --detach >"$TMP/badpw-up.log" 2>&1; then
    fail "the stack started although the password cannot be part of the database address"
  fi
  migrate_id=$(dc badpw ps --all --quiet migrate)
  [ -n "$migrate_id" ] || fail "badpw: the migrate container was never created"
  exit_code=$(docker inspect -f '{{.State.ExitCode}}' "$migrate_id")
  [ "$exit_code" != 0 ] || fail "badpw: migrate exited with 0"
  running=$(dc badpw ps --status running --services)
  if grep -qx app <<<"$running"; then
    fail "badpw: the app is running"
  fi
  # The password is cut at the @ and the rest is read as a host name. A wrong
  # password or a database that is not ready would fail differently.
  migrate_log=$(docker logs "$migrate_id" 2>&1)
  grep -Fq "hostname: 'b'" <<<"$migrate_log" ||
    fail "badpw: the migrate log does not show that the address was split at the password"
  echo "badpw: migrate exited with $exit_code because the address was split at the password, the app did not start"
}

main() {
  require_tools
  require_image "$SIGNUDOC_IMAGE"
  require_image "$SIGNUDOC_MIGRATE_IMAGE"
  PORT=$(free_port)

  log "Run $RUN_ID"
  check_missing_settings
  check_template_is_refused

  # The wrong-password stack needs little memory and runs next to the main one.
  log "Starting the stack with an unusable database password in the background"
  new_stack badpw "$(free_port)" 'a@b/c#d'
  STACKS+=(badpw)
  check_unusable_password >"$TMP/badpw.log" 2>&1 &
  BADPW_PID=$!

  new_stack main "$PORT"
  STACKS+=(main)
  check_build_blocks
  start_stack
  check_app_network
  log "Health and setup page"
  expect_status /api/health/ready 204
  expect_status /setup 200

  check_project_name
  check_environment
  check_hardening
  check_jobs
  check_isolation
  check_data_survives_restart
  check_scheduler_stops_fast

  log "Result of the unusable password check"
  wait "$BADPW_PID" || {
    cat "$TMP/badpw.log" >&2
    fail "the unusable password check failed"
  }
  cat "$TMP/badpw.log"

  log "All checks passed"
}

main "$@"
