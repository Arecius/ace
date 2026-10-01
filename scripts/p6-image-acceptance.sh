#!/bin/sh
# p6-image-acceptance.sh — design §21.2 image-only end-to-end acceptance harness.
#
# Runs the §21.2 sequence against fixtures/image-only (digest-pinned images only) with two
# separate Ace installations of the same manifest, asserts every expectation (HTTP, task
# results and exit codes, Docker labels, mounts, ports, isolation), removes every workspace it
# created through `ace workspace remove --delete-data --yes`, and writes a report.
#
# Usage:  scripts/p6-image-acceptance.sh [fixture_dir]
#
# Exit codes: 0 every assertion and the cleanup passed; 1 an assertion or the cleanup failed;
#             3 unmet precondition. The verdict in report.md is PASS only with exit 0.
# Environment: P6_EVIDENCE_DIR overrides the evidence directory (default:
#   evidence/p6/acceptance/image-only/<run id>), P6_CMD_LIMIT the per-command seconds (180).

ACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="${1:-$ACE_ROOT/fixtures/image-only}"

pre() { printf 'FATAL: %s\n' "$1" >&2; exit 3; }

[ -d "$FIXTURE" ] || pre "fixture directory '$FIXTURE' not found"
[ -f "$FIXTURE/ace.yaml" ] || pre "$FIXTURE/ace.yaml not found"
[ -f "$FIXTURE/compose.yaml" ] || pre "$FIXTURE/compose.yaml not found"
for _tool in deno docker jq curl mktemp; do
  command -v "$_tool" >/dev/null 2>&1 || pre "required tool '$_tool' not found in PATH"
done
docker info >/dev/null 2>&1 || pre "docker daemon is not reachable"

FIXTURE="$(cd "$FIXTURE" && pwd)"
CMD_LIMIT="${P6_CMD_LIMIT:-180}"
BASE=/private/tmp/ace-tests
mkdir -p "$BASE" || pre "cannot create $BASE"

# ── Unique disposable root; removed only after every workspace was removed through Ace ────────
RUN_ROOT="$(mktemp -d "$BASE/p6-image.XXXXXX")" || pre "mktemp failed"
RUN_ID="p6-$(date +%Y%m%d-%H%M%S)-$(basename "$RUN_ROOT" | sed 's/^p6-image\.//')"
STATE_1="$RUN_ROOT/state-1"
STATE_2="$RUN_ROOT/state-2"
WS_1="$RUN_ROOT/workspaces-1"
WS_2="$RUN_ROOT/workspaces-2"
WORK="$RUN_ROOT/work"
mkdir -p "$STATE_1" "$STATE_2" "$WS_1" "$WS_2" "$WORK" "$RUN_ROOT/bin"

EVIDENCE="${P6_EVIDENCE_DIR:-$ACE_ROOT/evidence/p6/acceptance/image-only/$RUN_ID}"
mkdir -p "$EVIDENCE" || pre "cannot create evidence directory $EVIDENCE"
LOG="$EVIDENCE/harness.log"
COMMANDS="$EVIDENCE/commands.log"
RESULTS="$EVIDENCE/assertions.tsv"
INVENTORY="$EVIDENCE/docker-inventory.txt"
: > "$LOG"; : > "$COMMANDS"; : > "$RESULTS"; : > "$INVENTORY"

# ── PATH for Ace: only deno, docker, git (and docker credential helpers) — Node is absent ─────
link_tool() { # name
  _p="$(command -v "$1" 2>/dev/null)" || return 1
  ln -s "$_p" "$RUN_ROOT/bin/$1"
}
link_tool deno
link_tool docker
link_tool git || true
for _h in docker-credential-osxkeychain docker-credential-desktop docker-credential-orbstack; do
  link_tool "$_h" || true
done
SAFE_PATH="$RUN_ROOT/bin:/usr/bin:/bin:/usr/sbin:/sbin"
for _n in node npm npx nodejs; do
  if PATH="$SAFE_PATH" command -v "$_n" >/dev/null 2>&1; then
    printf 'FATAL: %s is still reachable on the Ace PATH (%s)\n' "$_n" "$SAFE_PATH" >&2
    exit 3
  fi
done

# ── State ────────────────────────────────────────────────────────────────────────────────────
FAILURES=0
CLEANUP_FAILED=0
LEFTOVERS=0
FINISHED=0
CREATED=""        # lines "N|workspace|installation-id" for every workspace successfully created
REMOVED=""        # same lines, once `workspace remove --delete-data --yes` exited 0
INST_1=""
INST_2=""
RC=0

log() { printf '%s\n' "$*" >> "$LOG"; }

record() { # name PASS|FAIL detail
  printf '%s\t%s\t%s\n' "$1" "$2" "$3" >> "$RESULTS"
  log "[$2] $1 — $3"
  [ "$2" = PASS ] || FAILURES=$((FAILURES + 1))
}

check() { # name expected actual — exact string equality
  if [ "$2" = "$3" ]; then record "$1" PASS "$3"; else record "$1" FAIL "expected '$2', got '$3'"; fi
}

check_ne() { # name a b — must differ
  if [ "$2" != "$3" ] && [ -n "$2" ] && [ -n "$3" ]; then
    record "$1" PASS "'$2' != '$3'"
  else
    record "$1" FAIL "'$2' vs '$3' (must be different and non-empty)"
  fi
}

# ── Running Ace: stdout, stderr and the real exit code are captured separately ────────────────
# run_ace <step> <installation N> <ace args...>   sets RC, OUT (stdout file), ERR (stderr file)
run_ace() {
  _step="$1"; _n="$2"; shift 2
  OUT="$WORK/$_step.out"; ERR="$WORK/$_step.err"
  if [ "$_n" = 1 ]; then _state="$STATE_1"; else _state="$STATE_2"; fi
  printf 'ace %s\n' "$*" >> "$COMMANDS"
  ( cd "$FIXTURE" && exec env PATH="$SAFE_PATH" ACE_STATE_DIR="$_state" ACE_WRITE_ROOTS="$WS_1:$WS_2" \
    "$ACE_ROOT/bin/ace" "$@" > "$OUT" 2> "$ERR" ) &
  _pid=$!
  (
    _i=0
    while [ "$_i" -lt "$CMD_LIMIT" ] && kill -0 "$_pid" 2>/dev/null; do sleep 1; _i=$((_i + 1)); done
    if kill -0 "$_pid" 2>/dev/null; then kill "$_pid" 2>/dev/null; fi
  ) &
  _wd=$!
  wait "$_pid"; RC=$?
  wait "$_wd" 2>/dev/null
  printf '%s\texit=%s\n' "$_step" "$RC" >> "$COMMANDS"
  log "--- $_step (installation $_n) exit=$RC ---"
  log "stdout: $(cat "$OUT")"
  log "stderr: $(cat "$ERR")"
}

json() { jq -r "$1" "$OUT" 2>/dev/null; } # query the last command's stdout JSON

# ── Docker queries by exact labels (never by name) ───────────────────────────────────────────
dk_ids() { # kind(container|volume|network) installation [workspace-id]
  case "$1" in
    container) _cmd="docker ps -a -q --no-trunc" ;;
    volume) _cmd="docker volume ls -q" ;;
    network) _cmd="docker network ls -q --no-trunc" ;;
  esac
  if [ -n "${3:-}" ]; then
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$2" \
      --filter "label=dev.ace.workspace=$3" | sort
  else
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$2" | sort
  fi
}

dk_names() { # kind installation [workspace-id] — sorted names of the labelled objects
  for _id in $(dk_ids "$@"); do
    case "$1" in
      container) docker inspect --format '{{.Name}}' "$_id" ;;
      volume) printf '%s\n' "$_id" ;;
      network) docker network inspect --format '{{.Name}}' "$_id" ;;
    esac
  done | sort
}

count() { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | wc -l | tr -d ' '; fi; }

snapshot() { # installation workspace-id — container ids+state and volume identity for one workspace
  for _c in $(dk_ids container "$1" "$2"); do
    docker inspect --format '{{.Id}} {{.State.Status}} {{.State.StartedAt}}' "$_c"
  done | sort
  for _v in $(dk_ids volume "$1" "$2"); do
    docker volume inspect --format '{{.Name}} {{.CreatedAt}} {{.Mountpoint}}' "$_v"
  done | sort
}

inventory() { # title — every Ace-managed object with its installation/workspace labels
  {
    echo "== $1 ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
    echo "-- containers"
    docker ps -a --filter label=dev.ace.managed=true \
      --format '{{.Names}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}} {{.Status}}' | sort
    echo "-- volumes"
    docker volume ls --filter label=dev.ace.managed=true \
      --format '{{.Name}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}}' | sort
    echo "-- networks"
    docker network ls --filter label=dev.ace.managed=true \
      --format '{{.Name}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}}' | sort
  } >> "$INVENTORY" 2>&1
}

label_of() { # container-id key
  docker inspect --format "{{index .Config.Labels \"$2\"}}" "$1"
}

# ── HTTP: bounded (10 tries x 5s max) ────────────────────────────────────────────────────────
HTTP_CODE=""
http_get() { # url body-file
  HTTP_CODE=000
  _t=0
  while [ "$_t" -lt 10 ]; do
    HTTP_CODE="$(curl -sS --max-time 5 -o "$2" -w '%{http_code}' "$1" 2>/dev/null)" || HTTP_CODE=000
    [ "$HTTP_CODE" = 200 ] && return 0
    _t=$((_t + 1)); sleep 1
  done
  return 1
}

# The URL is the trimmed stdout of `ace open --print`; it must be exactly http://127.0.0.1:<port>/
URL=""; PORT=""
open_url() { # step installation workspace
  run_ace "$1" "$2" open web -w "$3" --print
  URL="$(tr -d '[:space:]' < "$OUT")"
  PORT=""
  case "$URL" in
    http://127.0.0.1:[0-9]*/)
      _p="${URL#http://127.0.0.1:}"; _p="${_p%/}"
      case "$_p" in *[!0-9]*) ;; *) PORT="$_p" ;; esac ;;
  esac
  check "$1: open exit code" 0 "$RC"
  if [ -n "$PORT" ]; then record "$1: URL is http://127.0.0.1:<port>/" PASS "$URL"
  else record "$1: URL is http://127.0.0.1:<port>/" FAIL "got '$URL'"; fi
}

probe() { # label url
  if http_get "$2" "$WORK/http.$1.body"; then :; fi
  check "HTTP $1 ($2)" 200 "$HTTP_CODE"
}

# ── Workspace helpers ────────────────────────────────────────────────────────────────────────
WS_ID=""
create_ws() { # step installation name
  run_ace "$1" "$2" workspace create "$3" --root "$( [ "$2" = 1 ] && echo "$WS_1" || echo "$WS_2" )/$3" --json
  check "$1: exit code" 0 "$RC"
  WS_ID="$(json '.result.data.id // empty')"
  [ "$RC" = 0 ] && [ -n "$WS_ID" ] && CREATED="$CREATED
$2|$3|$( [ "$2" = 1 ] && echo "$INST_1" || echo "$INST_2" )"
}

up_ws() { # step installation name
  run_ace "$1" "$2" stack up -w "$3" --json
  check "$1: exit code" 0 "$RC"
  check "$1: result.success" true "$(json '.result.success')"
}

task_ok() { # step installation workspace task  — expects exit 0 and result.success
  run_ace "$1" "$2" task "$4" -w "$3" --json
  check "$1: exit code" 0 "$RC"
  check "$1: result.success" true "$(json '.result.success')"
}

# stderr with the structured log JSON stripped from the end of a line, to isolate child output
child_lines() { sed 's/{"timestamp".*$//' "$ERR"; }

assert_labels() { # what installation workspace-id project expected-containers
  _cs="$(dk_ids container "$2" "$3")"
  check "$1: container count by exact labels" "$5" "$(count "$_cs")"
  _bad=0
  for _c in $_cs; do
    [ "$(label_of "$_c" dev.ace.managed)" = true ] || _bad=1
    [ "$(label_of "$_c" dev.ace.project)" = "$4" ] || _bad=1
    [ "$(label_of "$_c" dev.ace.installation)" = "$2" ] || _bad=1
    [ "$(label_of "$_c" dev.ace.workspace)" = "$3" ] || _bad=1
  done
  check "$1: every container carries managed/project/installation/workspace labels" 0 "$_bad"
}

# ── Final removal: cleanup is the only place data is deleted; state stays until it is done ───
remove_recorded() { # tries to remove every created, not yet removed workspace
  for _line in $CREATED; do
    case "
$REMOVED
" in *"
$_line
"*) continue ;; esac
    _n="${_line%%|*}"; _rest="${_line#*|}"; _name="${_rest%%|*}"
    run_ace "cleanup-remove-$_n-$_name" "$_n" workspace remove "$_name" --delete-data --yes --json
    if [ "$RC" = 0 ] && [ "$(json '.result.success')" = true ]; then
      REMOVED="$REMOVED
$_line"
      record "cleanup: remove installation $_n workspace $_name" PASS "exit 0"
    else
      CLEANUP_FAILED=1
      record "cleanup: remove installation $_n workspace $_name" FAIL "exit $RC: $(cat "$OUT")"
    fi
  done
}

finish() {
  _code=$?
  trap - EXIT INT TERM
  if [ "$FINISHED" = 0 ]; then
    FINISHED=1
    [ "$_code" = 0 ] && _code=1
    log "aborted with exit $_code before completion"
  fi
  # Refresh CREATED lines from the list (subshell-safe: the list is only written in this shell).
  remove_recorded
  # Leftover check by exact installation labels, for both installations.
  LEFTOVERS=0
  for _i in $INST_1 $INST_2; do
    for _k in container volume network; do
      _left="$(dk_ids "$_k" "$_i")"
      _c="$(count "$_left")"
      LEFTOVERS=$((LEFTOVERS + _c))
      check "cleanup: no $_k left for installation $_i" 0 "$_c"
    done
  done
  inventory "after cleanup"
  _keep=""
  if [ "$CLEANUP_FAILED" != 0 ] || [ "$LEFTOVERS" != 0 ]; then
    _keep="retained"
  else
    # Only after every workspace was removed through Ace and nothing is left in Docker.
    case "$RUN_ROOT" in
      "$BASE"/p6-image.*)
        rm -rf "$RUN_ROOT" ;;
    esac
  fi
  write_report "$_keep"
  if [ "$FAILURES" != 0 ] || [ "$CLEANUP_FAILED" != 0 ] || [ "$LEFTOVERS" != 0 ] || [ "$_code" != 0 ]; then
    printf 'VERDICT: FAIL (%s failed assertions; cleanup_failed=%s leftovers=%s exit=%s)\nreport: %s\n' \
      "$FAILURES" "$CLEANUP_FAILED" "$LEFTOVERS" "$_code" "$EVIDENCE/report.md"
    [ -n "$_keep" ] && printf 'retained state for inspection: %s\n' "$RUN_ROOT"
    exit 1
  fi
  printf 'VERDICT: PASS\nreport: %s\n' "$EVIDENCE/report.md"
  exit 0
}

write_report() { # retained|""
  _pass="$(grep -c '	PASS	' "$RESULTS")"
  _fail="$(grep -c '	FAIL	' "$RESULTS")"
  if [ "$_fail" = 0 ] && [ "$CLEANUP_FAILED" = 0 ] && [ "$LEFTOVERS" = 0 ] && [ "$FINISHED" = 2 ]; then
    _verdict=PASS
  else
    _verdict=FAIL
  fi
  {
    echo "# P6 image-only acceptance — design §21.2"
    echo
    echo "VERDICT: $_verdict"
    echo
    echo "**Verdict: $_verdict** — $_pass assertions passed, $_fail failed; cleanup_failed=$CLEANUP_FAILED; leftover Docker objects=$LEFTOVERS; sequence completed=$([ "$FINISHED" = 2 ] && echo yes || echo no)."
    echo
    echo "Run: \`$RUN_ID\`"
    echo "Fixture: \`$FIXTURE\`"
    echo "Ace PATH (no Node): \`$SAFE_PATH\` — node/npm/npx unreachable (checked before the run)."
    [ -n "$1" ] && echo "State retained for inspection at \`$RUN_ROOT\`."
    echo
    echo '```'
    echo "deno:    $(deno --version 2>&1 | head -1)"
    echo "docker:  $(docker --version 2>&1)"
    echo "compose: $(docker compose version 2>&1)"
    echo "host:    $(uname -srm)"
    echo '```'
    echo
    echo "## Installations"
    echo
    echo "- Installation 1: \`$INST_1\`"
    echo "- Installation 2: \`$INST_2\`"
    echo
    echo "## Assertions"
    echo
    echo "| # | Result | Assertion | Detail |"
    echo "|---|--------|-----------|--------|"
    _i=0
    while IFS='	' read -r _name _res _detail; do
      _i=$((_i + 1))
      printf '| %s | %s | %s | %s |\n' "$_i" "$_res" "$_name" "$(printf '%s' "$_detail" | tr '|\n' '/ ' | cut -c1-300)"
    done < "$RESULTS"
    echo
    echo "## Commands and real exit codes"
    echo
    echo '```'
    cat "$COMMANDS"
    echo '```'
    echo
    echo "Raw logs: \`harness.log\`, \`docker-inventory.txt\`, \`assertions.tsv\`, \`commands.log\` in this directory."
  } > "$EVIDENCE/report.md"
}

trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

log "run $RUN_ID root=$RUN_ROOT fixture=$FIXTURE"
inventory "before run"

# ═══ Installation 1: §21.2 sequence ══════════════════════════════════════════════════════════
run_ace i1-register 1 project register "$FIXTURE/ace.yaml" --json
INST_1="$(json '.result.data.installationId // empty')"
check "i1 register: exit code" 0 "$RC"
[ -n "$INST_1" ] || { record "i1 register: installationId" FAIL "missing"; exit 1; }

create_ws i1-create-red 1 red;   RED1_ID="$WS_ID"
create_ws i1-create-blue 1 blue; BLUE1_ID="$WS_ID"
[ -n "$RED1_ID" ] && [ -n "$BLUE1_ID" ] || { record "i1 workspaces created" FAIL "red='$RED1_ID' blue='$BLUE1_ID'"; exit 1; }
PROJECT_ID="$(jq -r '.result.data.projectId // empty' "$WORK/i1-register.out")"

up_ws i1-up-red 1 red
up_ws i1-up-blue 1 blue

open_url i1-open-red 1 red;   URL_R1="$URL"; PORT_R1="$PORT"
open_url i1-open-blue 1 blue; URL_B1="$URL"; PORT_B1="$PORT"
check_ne "i1: red and blue endpoint ports differ" "$PORT_R1" "$PORT_B1"
probe i1-red "$URL_R1"
probe i1-blue "$URL_B1"

task_ok i1-write-marker 1 red write-marker

task_ok i1-read-red 1 red read-marker
check "i1 red read-marker returns exactly ace-marker" 1 "$(child_lines | grep -cFx 'ace-marker')"

run_ace i1-read-blue 1 task read-marker -w blue --json
check "i1 blue read-marker exit code (Ace)" 5 "$RC"
check "i1 blue read-marker error" task_failed "$(json '.result.errors[0]')"

# Docker facts while both are up: exact labels, mount identity, published port
assert_labels "i1 red" "$INST_1" "$RED1_ID" "$PROJECT_ID" 2
assert_labels "i1 blue" "$INST_1" "$BLUE1_ID" "$PROJECT_ID" 2
VOL_R1="$(dk_names volume "$INST_1" "$RED1_ID")"
VOL_B1="$(dk_names volume "$INST_1" "$BLUE1_ID")"
check "i1 red owns exactly one labelled volume" 1 "$(count "$VOL_R1")"
check "i1 blue owns exactly one labelled volume" 1 "$(count "$VOL_B1")"
check_ne "i1 red and blue volumes differ" "$VOL_R1" "$VOL_B1"
STORE_R1="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_1" --filter label=dev.ace.workspace="$RED1_ID" --filter label=com.docker.compose.service=store)"
STORE_B1="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_1" --filter label=dev.ace.workspace="$BLUE1_ID" --filter label=com.docker.compose.service=store)"
WEB_R1="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_1" --filter label=dev.ace.workspace="$RED1_ID" --filter label=com.docker.compose.service=web)"
check "i1 red store mounts its own volume at /data" "$VOL_R1 /data" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}}' "$STORE_R1")"
check "i1 blue store mounts its own volume at /data" "$VOL_B1 /data" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}}' "$STORE_B1")"
check "i1 red volume labels (installation/workspace)" "$INST_1 $RED1_ID" \
  "$(docker volume inspect --format '{{index .Labels "dev.ace.installation"}} {{index .Labels "dev.ace.workspace"}}' "$VOL_R1")"
check "i1 red web publishes the port that 'open' printed" "$PORT_R1" \
  "$(docker inspect --format '{{(index (index .NetworkSettings.Ports "80/tcp") 0).HostPort}}' "$WEB_R1")"
check "i1 red has exactly one labelled network" 1 "$(count "$(dk_ids network "$INST_1" "$RED1_ID")")"

# stop red, then up again; marker must survive
run_ace i1-stop-red 1 stack stop -w red --json
check "i1 stop red: exit code" 0 "$RC"
check "i1 red has no running container after stop" 0 \
  "$(count "$(docker ps -q --filter label=dev.ace.installation="$INST_1" --filter label=dev.ace.workspace="$RED1_ID")")"
up_ws i1-reup-red 1 red
open_url i1-reopen-red 1 red; PORT_R1_NOW="$PORT"
check "i1 red keeps its port across stop/up" "$PORT_R1" "$PORT_R1_NOW"
probe i1-red-after-reup "$URL"
task_ok i1-read-red-after-reup 1 red read-marker
check "i1 red marker survives stop/up" 1 "$(child_lines | grep -cFx 'ace-marker')"

run_ace i1-fails-red 1 task fails -w red --json
check "i1 fails task: Ace exit code" 5 "$RC"
check "i1 fails task: error" task_failed "$(json '.result.errors[0]')"
check "i1 fails task: child exit code" 7 "$(json '.report.childExitCode')"

# remove blue with data; red must be untouched
RED1_BEFORE="$(snapshot "$INST_1" "$RED1_ID")"
run_ace i1-remove-blue 1 workspace remove blue --delete-data --yes --json
check "i1 remove blue: exit code" 0 "$RC"
if [ "$RC" = 0 ]; then
  REMOVED="$REMOVED
1|blue|$INST_1"
fi
for _k in container volume network; do
  check "i1 blue $_k gone (exact labels)" 0 "$(count "$(dk_ids "$_k" "$INST_1" "$BLUE1_ID")")"
done
check "i1 blue volume no longer exists by name" 0 "$(docker volume ls -q | grep -cFx "$VOL_B1")"
check "i1 red volume remains" "$VOL_R1" "$(dk_names volume "$INST_1" "$RED1_ID")"
check "i1 red containers and volume unchanged by blue removal" "$RED1_BEFORE" "$(snapshot "$INST_1" "$RED1_ID")"
task_ok i1-read-red-after-blue-removal 1 red read-marker
check "i1 red marker survives blue removal" 1 "$(child_lines | grep -cFx 'ace-marker')"

# ═══ Installation 2: same manifest, same service and workspace names ═════════════════════════
run_ace i2-register 2 project register "$FIXTURE/ace.yaml" --json
INST_2="$(json '.result.data.installationId // empty')"
check "i2 register: exit code" 0 "$RC"
[ -n "$INST_2" ] || { record "i2 register: installationId" FAIL "missing"; exit 1; }
check_ne "installation ids differ" "$INST_1" "$INST_2"

create_ws i2-create-red 2 red;   RED2_ID="$WS_ID"
create_ws i2-create-blue 2 blue; BLUE2_ID="$WS_ID"
[ -n "$RED2_ID" ] && [ -n "$BLUE2_ID" ] || { record "i2 workspaces created" FAIL "red='$RED2_ID' blue='$BLUE2_ID'"; exit 1; }
up_ws i2-up-red 2 red
up_ws i2-up-blue 2 blue
open_url i2-open-red 2 red;   URL_R2="$URL"; PORT_R2="$PORT"
open_url i2-open-blue 2 blue; URL_B2="$URL"; PORT_B2="$PORT"
probe i2-red "$URL_R2"
probe i2-blue "$URL_B2"

# every host port differs across all four workspaces (installation 1 red is currently up)
_all="$PORT_R1_NOW $PORT_R2 $PORT_B2"
check "i2 ports differ from installation 1's red port and from each other" 3 \
  "$(printf '%s\n' $_all | sort -u | grep -c .)"
check "i2 red port is not i1 red port" "differs" "$([ "$PORT_R2" != "$PORT_R1_NOW" ] && echo differs || echo same)"

assert_labels "i2 red" "$INST_2" "$RED2_ID" "$PROJECT_ID" 2
assert_labels "i2 blue" "$INST_2" "$BLUE2_ID" "$PROJECT_ID" 2
VOL_R2="$(dk_names volume "$INST_2" "$RED2_ID")"
VOL_B2="$(dk_names volume "$INST_2" "$BLUE2_ID")"
STORE_R2="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_2" --filter label=dev.ace.workspace="$RED2_ID" --filter label=com.docker.compose.service=store)"
check "i2 red store mounts its own volume at /data" "$VOL_R2 /data" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}}' "$STORE_R2")"

# resource identities are disjoint between the two installations, by labelled sets
for _k in container volume network; do
  _s1="$(dk_names "$_k" "$INST_1")"; _s2="$(dk_names "$_k" "$INST_2")"
  check "$_k names of installation 1 and 2 are disjoint" 0 \
    "$( { printf '%s\n' "$_s1"; printf '%s\n' "$_s2"; } | grep . | sort | uniq -d | wc -l | tr -d ' ')"
  check "installation 2 has $_k objects" yes "$([ -n "$_s2" ] && echo yes || echo no)"
done
check_ne "i1 red and i2 red volumes differ" "$VOL_R1" "$VOL_R2"

# data isolation: installation 1's marker is not visible in installation 2's red volume
run_ace i2-read-red 2 task read-marker -w red --json
check "i2 red read-marker exit code (no marker there)" 5 "$RC"
check "i2 red read-marker error" task_failed "$(json '.result.errors[0]')"

# removing an installation 2 workspace leaves installation 1's red byte-for-byte as it was
RED1_BEFORE2="$(snapshot "$INST_1" "$RED1_ID")"
BLUE2_BEFORE="$(snapshot "$INST_2" "$RED2_ID")"
run_ace i2-remove-blue 2 workspace remove blue --delete-data --yes --json
check "i2 remove blue: exit code" 0 "$RC"
if [ "$RC" = 0 ]; then
  REMOVED="$REMOVED
2|blue|$INST_2"
fi
for _k in container volume network; do
  check "i2 blue $_k gone (exact labels)" 0 "$(count "$(dk_ids "$_k" "$INST_2" "$BLUE2_ID")")"
done
check "i1 red containers and volume unchanged by installation 2 removal" "$RED1_BEFORE2" "$(snapshot "$INST_1" "$RED1_ID")"
check "i2 red containers and volume unchanged by its blue's removal" "$BLUE2_BEFORE" "$(snapshot "$INST_2" "$RED2_ID")"
task_ok i1-read-red-after-i2-removal 1 red read-marker
check "i1 red marker intact after installation 2 removal" 1 "$(child_lines | grep -cFx 'ace-marker')"
probe i1-red-final "$URL_R1"

inventory "before final cleanup"
FINISHED=2
exit 0
