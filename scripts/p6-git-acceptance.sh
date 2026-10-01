#!/bin/sh
# p6-git-acceptance.sh — design §21.3 Git and branch isolation acceptance harness (20.2 fixture).
#
# Copies fixtures/deno-monorepo into a disposable Git repository (branch main, one commit) under a
# unique root and runs, through the real Ace CLI and Docker:
#   - red and blue workspaces: exactly one worktree each, branches ace/red and ace/blue
#   - server up in both: ace-fixture-v1; red-only edit + stop/up: red serves red-only, blue and the
#     primary checkout are unchanged (source and HTTP isolation, bind-mount sources)
#   - fresh worker-only workspace: builds the server image owner, creates no server container
#   - task test passes in blue and fails in red after the source change
#   - dirty and untracked removal refused with workspace_dirty and all resources retained
#   - forced --discard-source removal preserves the primary repository, its history and the branch
#
# Usage:  scripts/p6-git-acceptance.sh [fixture_dir]
#
# Exit codes: 0 every assertion and the cleanup passed; 1 an assertion or the cleanup failed;
#             3 unmet precondition. The verdict in report.md is PASS only with exit 0, at least one
#             executed assertion and a completed sequence.
# Environment: P6_EVIDENCE_DIR overrides the evidence directory (default:
#   evidence/p6/acceptance/git/<run id>), P6_CMD_LIMIT the per-command seconds (180),
#   ACE_DENO the deno executable Ace runs with (default: the deno found in PATH).

ACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="${1:-$ACE_ROOT/fixtures/deno-monorepo}"

pre() { printf 'FATAL: %s\n' "$1" >&2; exit 3; }

[ -d "$FIXTURE" ] || pre "fixture directory '$FIXTURE' not found"
[ -f "$FIXTURE/ace.yaml" ] || pre "$FIXTURE/ace.yaml not found"
[ -f "$FIXTURE/compose.yaml" ] || pre "$FIXTURE/compose.yaml not found"
for _tool in deno docker jq curl mktemp git shasum; do
  command -v "$_tool" >/dev/null 2>&1 || pre "required tool '$_tool' not found in PATH"
done
docker info >/dev/null 2>&1 || pre "docker daemon is not reachable"

FIXTURE="$(cd "$FIXTURE" && pwd)"
CMD_LIMIT="${P6_CMD_LIMIT:-180}"
BASE=/private/tmp/ace-tests
mkdir -p "$BASE" || pre "cannot create $BASE"

# ── Unique disposable root; removed only after every workspace was removed through Ace ────────
RUN_ROOT="$(mktemp -d "$BASE/p6-git.XXXXXX")" || pre "mktemp failed"
RUN_ID="p6-$(date +%Y%m%d-%H%M%S)-$(basename "$RUN_ROOT" | sed 's/^p6-git\.//')"
STATE="$RUN_ROOT/state"
WS_ROOT="$RUN_ROOT/workspaces"
WORK="$RUN_ROOT/work"
PRIMARY="$RUN_ROOT/primary/deno-monorepo"
mkdir -p "$STATE" "$WS_ROOT" "$WORK" "$RUN_ROOT/bin" "$PRIMARY" || pre "cannot create $RUN_ROOT"

EVIDENCE="${P6_EVIDENCE_DIR:-$ACE_ROOT/evidence/p6/acceptance/git/$RUN_ID}"
mkdir -p "$EVIDENCE" || pre "cannot create evidence directory $EVIDENCE"
LOG="$EVIDENCE/harness.log"
COMMANDS="$EVIDENCE/commands.log"
RESULTS="$EVIDENCE/assertions.tsv"
INVENTORY="$EVIDENCE/docker-inventory.txt"
GITSTATE="$EVIDENCE/git-state.txt"
: > "$LOG"; : > "$COMMANDS"; : > "$RESULTS"; : > "$INVENTORY"; : > "$GITSTATE"

# ── PATH for Ace: only deno, docker, git (and docker credential helpers) — Node is absent ─────
link_tool() { # name [path]
  _p="${2:-$(command -v "$1" 2>/dev/null)}" || return 1
  [ -n "$_p" ] && [ -x "$_p" ] || return 1
  ln -s "$_p" "$RUN_ROOT/bin/$1"
}
link_tool deno "${ACE_DENO:-}" || pre "cannot link deno (ACE_DENO='${ACE_DENO:-}' / PATH)"
link_tool docker || pre "cannot link docker"
link_tool git || pre "cannot link git"
for _h in docker-credential-osxkeychain docker-credential-desktop docker-credential-orbstack; do
  link_tool "$_h" || true
done
SAFE_PATH="$RUN_ROOT/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PATH="$SAFE_PATH" command -v deno >/dev/null 2>&1 || pre "deno does not resolve on the Ace PATH ($SAFE_PATH)"
PATH="$SAFE_PATH" deno --version >/dev/null 2>&1 || pre "deno on the Ace PATH does not run"
for _n in node npm npx nodejs; do
  if PATH="$SAFE_PATH" command -v "$_n" >/dev/null 2>&1; then
    printf 'FATAL: %s is still reachable on the Ace PATH (%s)\n' "$_n" "$SAFE_PATH" >&2
    exit 3
  fi
done

# ── State tracking ───────────────────────────────────────────────────────────────────────────
FAILURES=0
CLEANUP_FAILED=0
LEFTOVERS=0
FINISHED=0
CREATED=""        # one workspace name per line, for every workspace successfully created
REMOVED=""        # names whose `workspace remove` exited 0
INST_ID=""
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
# Ace writes the primary repository's .git (worktree configuration), so it is a write root.
WRITE_ROOTS="$WS_ROOT:$PRIMARY/.git"

run_ace() { # step ace args...   sets RC, OUT (stdout file), ERR (stderr file)
  _step="$1"; shift
  OUT="$WORK/$_step.out"; ERR="$WORK/$_step.err"
  printf 'ace %s\n' "$*" >> "$COMMANDS"
  ( cd "$PRIMARY" && exec env PATH="$SAFE_PATH" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WRITE_ROOTS" "$ACE_ROOT/bin/ace" "$@" > "$OUT" 2> "$ERR" ) &
  _pid=$!
  (
    _i=0
    while [ "$_i" -lt "$CMD_LIMIT" ] && kill -0 "$_pid" 2>/dev/null; do sleep 1; _i=$((_i + 1)); done
    if kill -0 "$_pid" 2>/dev/null; then kill "$_pid" 2>/dev/null; fi
  ) &
  _wd=$!
  wait "$_pid"; RC=$?
  kill "$_wd" 2>/dev/null; wait "$_wd" 2>/dev/null
  printf '%s\texit=%s\n' "$_step" "$RC" >> "$COMMANDS"
  log "--- $_step exit=$RC ---"
  log "stdout: $(cat "$OUT")"
  log "stderr: $(cat "$ERR")"
}

json() { jq -r "$1" "$OUT" 2>/dev/null; } # query the last command's stdout JSON

# ── Docker queries by exact labels (never by name) ───────────────────────────────────────────
dk_ids() { # kind(container|volume|network|image) [workspace-id]
  case "$1" in
    container) _cmd="docker ps -a -q --no-trunc" ;;
    volume) _cmd="docker volume ls -q" ;;
    network) _cmd="docker network ls -q --no-trunc" ;;
    image) _cmd="docker images -q --no-trunc" ;;
  esac
  if [ -n "${2:-}" ]; then
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$INST_ID" \
      --filter "label=dev.ace.workspace=$2" | sort -u
  else
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$INST_ID" | sort -u
  fi
}

service_ids() { # workspace-id service — containers of one Compose service, by exact labels
  docker ps -a -q --no-trunc --filter "label=dev.ace.managed=true" \
    --filter "label=dev.ace.installation=$INST_ID" --filter "label=dev.ace.workspace=$1" \
    --filter "label=com.docker.compose.service=$2" | sort
}

count() { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | wc -l | tr -d ' '; fi; }

snapshot() { # workspace-id — container ids+state and volume identity for one workspace
  for _c in $(dk_ids container "$1"); do
    docker inspect --format '{{.Id}} {{.State.Status}} {{.State.StartedAt}}' "$_c"
  done | sort
  for _v in $(dk_ids volume "$1"); do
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
    echo "-- images (labelled build images; Ace keeps them on workspace removal and this run never runs rmi)"
    docker images --filter label=dev.ace.managed=true \
      --format '{{.Repository}}:{{.Tag}} {{.ID}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}}' | sort
  } >> "$INVENTORY" 2>&1
}

# ── Git of the disposable primary checkout ───────────────────────────────────────────────────
pgit() { git -C "$PRIMARY" "$@"; }

git_state() { # title — worktrees, branches, history and cleanliness of the primary
  {
    echo "== $1 ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
    echo "-- worktree list --porcelain"; pgit worktree list --porcelain
    echo "-- branch -vv"; pgit branch -vv
    echo "-- log --all --oneline"; pgit log --all --oneline
    echo "-- status --porcelain"; pgit status --porcelain
    echo "-- message.ts sha256"; shasum -a 256 "$PRIMARY/message.ts"
  } >> "$GITSTATE" 2>&1
}

worktree_paths() { pgit worktree list --porcelain | sed -n 's/^worktree //p'; }
worktrees_at() { worktree_paths | grep -cFx "$1"; } # occurrences of one exact worktree path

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

URL=""; PORT=""
open_url() { # step workspace
  run_ace "$1" open server -w "$2" --print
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

probe() { # label url expected-body
  http_get "$2" "$WORK/http.$1.body" || true
  check "HTTP $1 ($2) status" 200 "$HTTP_CODE"
  check "HTTP $1 body" "$3" "$(cat "$WORK/http.$1.body" 2>/dev/null)"
}

# ── Workspace helpers ────────────────────────────────────────────────────────────────────────
WS_ID=""
create_ws() { # step name [ace workspace create options...]
  _step="$1"; _name="$2"; shift 2
  run_ace "$_step" workspace create "$_name" --root "$WS_ROOT/$_name" "$@" --json
  check "$_step: exit code" 0 "$RC"
  WS_ID="$(json '.result.data.id // empty')"
  if [ "$RC" = 0 ] && [ -n "$WS_ID" ]; then
    CREATED="$CREATED
$_name"
  fi
}

up_ws() { # step workspace
  run_ace "$1" stack up -w "$2" --json
  check "$1: exit code" 0 "$RC"
  check "$1: result.success" true "$(json '.result.success')"
}

mark_removed() { REMOVED="$REMOVED
$1"; }

# ── Final removal: cleanup is the only place data is deleted; state stays until it is done ───
# The workspaces are disposable, so cleanup may discard their source (--discard-source).
remove_recorded() { # tries to remove every created, not yet removed workspace
  for _name in $CREATED; do
    case "
$REMOVED
" in *"
$_name
"*) continue ;; esac
    run_ace "cleanup-remove-$_name" workspace remove "$_name" --delete-data --yes --discard-source --json
    if [ "$RC" = 0 ] && [ "$(json '.result.success')" = true ]; then
      mark_removed "$_name"
      record "cleanup: remove workspace $_name" PASS "exit 0"
    else
      CLEANUP_FAILED=1
      record "cleanup: remove workspace $_name" FAIL "exit $RC: $(cat "$OUT")"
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
  remove_recorded
  # Leftover check by exact installation labels.
  LEFTOVERS=0
  if [ -n "$INST_ID" ]; then
    for _k in container volume network; do
      _c="$(count "$(dk_ids "$_k")")"
      LEFTOVERS=$((LEFTOVERS + _c))
      check "cleanup: no $_k left for installation" 0 "$_c"
    done
    log "build images still labelled for installation $INST_ID: $(count "$(dk_ids image)") (Ace keeps them; no rmi is run)"
  fi
  inventory "after cleanup"
  git_state "after cleanup"
  mkdir -p "$EVIDENCE/raw" && cp -R "$WORK/." "$EVIDENCE/raw/" 2>/dev/null
  _keep=""
  if [ "$CLEANUP_FAILED" != 0 ] || [ "$LEFTOVERS" != 0 ]; then
    _keep="retained"
  else
    # Only after every workspace was removed through Ace and nothing is left in Docker.
    case "$RUN_ROOT" in
      "$BASE"/p6-git.*)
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
  if [ "$_pass" -gt 0 ] && [ "$_fail" = 0 ] && [ "$CLEANUP_FAILED" = 0 ] && [ "$LEFTOVERS" = 0 ] \
    && [ "$FINISHED" = 2 ]; then
    _verdict=PASS
  else
    _verdict=FAIL
  fi
  {
    echo "# P6 Git and branch isolation acceptance — design §21.3"
    echo
    echo "VERDICT: $_verdict"
    echo
    echo "**Verdict: $_verdict** — $_pass assertions passed, $_fail failed; cleanup_failed=$CLEANUP_FAILED; leftover Docker objects=$LEFTOVERS; sequence completed=$([ "$FINISHED" = 2 ] && echo yes || echo no)."
    echo
    echo "Run: \`$RUN_ID\`"
    echo "Fixture (copied to a disposable Git repository): \`$FIXTURE\`"
    echo "Ace PATH (no Node): \`$SAFE_PATH\` — node/npm/npx unreachable (checked before the run)."
    echo "Installation: \`${INST_ID:-none}\`"
    [ -n "$1" ] && echo "State retained for inspection at \`$RUN_ROOT\`."
    echo
    echo '```'
    echo "deno:    $(deno --version 2>&1 | head -1)"
    echo "docker:  $(docker --version 2>&1)"
    echo "compose: $(docker compose version 2>&1)"
    echo "git:     $(git --version 2>&1)"
    echo "host:    $(uname -srm)"
    echo '```'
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
    echo "Raw logs: \`harness.log\`, \`docker-inventory.txt\`, \`git-state.txt\`, \`assertions.tsv\`, \`commands.log\` and \`raw/\` (every command's stdout and stderr) in this directory."
  } > "$EVIDENCE/report.md"
  # A copy at the fixed path lets the runner find the latest run's report; it is always a real run.
  cp -f "$EVIDENCE/report.md" "$ACE_ROOT/evidence/p6/acceptance/git/report.md" 2>/dev/null
}

trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

log "run $RUN_ID root=$RUN_ROOT fixture=$FIXTURE primary=$PRIMARY"

# ═══ Setup: disposable Git repository from the 20.2 fixture (never the checked-in fixture) ════
cp -R "$FIXTURE/." "$PRIMARY/" || pre "cannot copy the fixture"
git -C "$PRIMARY" init -q -b main >> "$LOG" 2>&1 || pre "git init failed"
git -C "$PRIMARY" add -A >> "$LOG" 2>&1 || pre "git add failed"
git -C "$PRIMARY" -c user.name=ace-p6 -c user.email=ace-p6@example.invalid commit -q -m "fixture" \
  >> "$LOG" 2>&1 || pre "git commit failed"
HEAD_BEFORE="$(pgit rev-parse HEAD)"
MSG_SHA="$(shasum -a 256 < "$PRIMARY/message.ts")"
inventory "before run"
git_state "before run"

# ═══ §21.3: Git and branch isolation sequence ═══════════════════════════════════════════════
run_ace register project register "$PRIMARY/ace.yaml" --json
INST_ID="$(json '.result.data.installationId // empty')"
check "register: exit code" 0 "$RC"
[ -n "$INST_ID" ] || { record "register: installationId" FAIL "missing"; exit 1; }

# ── Red and blue from main: one worktree each, not three ─────────────────────────────────────
create_ws create-red red;   RED_ID="$WS_ID"
create_ws create-blue blue; BLUE_ID="$WS_ID"
[ -n "$RED_ID" ] && [ -n "$BLUE_ID" ] || { record "workspaces created" FAIL "red='$RED_ID' blue='$BLUE_ID'"; exit 1; }

check "red: repositories recorded by Ace" 1 "$(jq -r '.result.data.repositories | length' "$WORK/create-red.out")"
check "blue: repositories recorded by Ace" 1 "$(jq -r '.result.data.repositories | length' "$WORK/create-blue.out")"
check "red: exact worktree path registered in Git" 1 "$(worktrees_at "$WS_ROOT/red")"
check "blue: exact worktree path registered in Git" 1 "$(worktrees_at "$WS_ROOT/blue")"
check "Git lists exactly primary + red + blue (3 worktrees, one per workspace)" 3 "$(count "$(worktree_paths)")"
check "red: branch" ace/red "$(git -C "$WS_ROOT/red" branch --show-current)"
check "blue: branch" ace/blue "$(git -C "$WS_ROOT/blue" branch --show-current)"
check "red: created from main's commit" "$HEAD_BEFORE" "$(git -C "$WS_ROOT/red" rev-parse HEAD)"
check "blue: created from main's commit" "$HEAD_BEFORE" "$(git -C "$WS_ROOT/blue" rev-parse HEAD)"
check "primary checkout stays on main" main "$(pgit branch --show-current)"
git_state "after red and blue created"

# ── Server up in both: ace-fixture-v1 ────────────────────────────────────────────────────────
up_ws up-red red
up_ws up-blue blue
open_url open-red red;   URL_R="$URL"; PORT_R="$PORT"
open_url open-blue blue; URL_B="$URL"; PORT_B="$PORT"
check_ne "red and blue endpoint ports differ" "$PORT_R" "$PORT_B"
probe red-before "$URL_R" ace-fixture-v1
probe blue-before "$URL_B" ace-fixture-v1

SRV_R="$(service_ids "$RED_ID" server)"
SRV_B="$(service_ids "$BLUE_ID" server)"
check "red server bind-mount source is red's worktree" "$WS_ROOT/red /app" \
  "$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{end}}' "$SRV_R")"
check "blue server bind-mount source is blue's worktree" "$WS_ROOT/blue /app" \
  "$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{end}}' "$SRV_B")"

# ── Change only red's message.ts, restart red, expect red-only ───────────────────────────────
sed 's/ace-fixture-v1/red-only/' "$WS_ROOT/red/message.ts" > "$WORK/red-message.ts" \
  && cat "$WORK/red-message.ts" > "$WS_ROOT/red/message.ts"
check "red message.ts now returns red-only" 1 "$(grep -c 'red-only' "$WS_ROOT/red/message.ts")"

run_ace stop-red stack stop -w red --json
check "stop-red: exit code" 0 "$RC"
up_ws restart-red red
open_url open-red-after-edit red; URL_R="$URL"
probe red-after-edit "$URL_R" red-only
open_url open-blue-after-edit blue; URL_B="$URL"
probe blue-after-edit "$URL_B" ace-fixture-v1

check "blue message.ts unchanged" "$MSG_SHA" "$(shasum -a 256 < "$WS_ROOT/blue/message.ts")"
check "primary checkout message.ts unchanged" "$MSG_SHA" "$(shasum -a 256 < "$PRIMARY/message.ts")"
check "primary checkout is clean" "" "$(pgit status --porcelain)"
check "blue worktree is clean" "" "$(git -C "$WS_ROOT/blue" status --porcelain)"
check "red worktree shows only message.ts modified" " M message.ts" "$(git -C "$WS_ROOT/red" status --porcelain)"
git_state "after red-only edit"

# ── Fresh worker-only variant: builds the server image owner, no server container ────────────
create_ws create-worker-only wonly --services worker; WONLY_ID="$WS_ID"
[ -n "$WONLY_ID" ] || { record "worker-only workspace created" FAIL "missing id"; exit 1; }
check "worker-only: selected services" '["worker"]' "$(jq -c '.result.data.selectedServices' "$OUT")"
run_ace up-worker-only stack up -w wonly --json
check "up-worker-only: exit code" 0 "$RC"
check "up-worker-only: runtime services" '["worker"]' "$(jq -c '.result.data.runtime' "$OUT")"
check "up-worker-only: builds the server image owner" '["server"]' "$(jq -c '.result.data.builds' "$OUT")"
check "worker-only: server container count is 0" 0 "$(count "$(service_ids "$WONLY_ID" server)")"
check "worker-only: worker container count" 1 "$(count "$(service_ids "$WONLY_ID" worker)")"
check "worker-only: total labelled containers" 1 "$(count "$(dk_ids container "$WONLY_ID")")"
check "worker-only: server image built and labelled for the workspace" 1 "$(count "$(dk_ids image "$WONLY_ID")")"

# ── Tests: blue passes, red fails after the source change ────────────────────────────────────
run_ace test-blue task test -w blue --json
check "test-blue: exit code" 0 "$RC"
check "test-blue: result.success" true "$(json '.result.success')"

run_ace test-red task test -w red --json
check "test-red: exit code (task failure)" 5 "$RC"
check "test-red: error" task_failed "$(json '.result.errors[0]')"
check "test-red: child exit code" 1 "$(json '.report.childExitCode')"

# ── Dirty red cannot be removed without discard authorization ────────────────────────────────
RED_SNAP="$(snapshot "$RED_ID")"
check "red has two labelled containers before refused removal" 2 "$(count "$(dk_ids container "$RED_ID")")"
run_ace remove-dirty-red workspace remove red --delete-data --yes --json
check "remove-dirty-red: exit code" 3 "$RC"
check "remove-dirty-red: error" workspace_dirty "$(json '.result.errors[0]')"
check "red resources retained: containers and volumes unchanged" "$RED_SNAP" "$(snapshot "$RED_ID")"
check "red worktree retained" 1 "$(worktrees_at "$WS_ROOT/red")"
check "red edit retained" 1 "$(grep -c 'red-only' "$WS_ROOT/red/message.ts")"
run_ace list-after-refusal workspace list --json
check "red still registered" red "$(jq -r '.result.data[] | select(.name == "red") | .name' "$OUT")"
probe red-after-refused-removal "$URL_R" red-only

# ── An untracked user file in blue is also protected ─────────────────────────────────────────
printf 'mine\n' > "$WS_ROOT/blue/.user-sentinel"
BLUE_SNAP="$(snapshot "$BLUE_ID")"
run_ace remove-untracked-blue workspace remove blue --delete-data --yes --json
check "remove-untracked-blue: exit code" 3 "$RC"
check "remove-untracked-blue: error" workspace_dirty "$(json '.result.errors[0]')"
check "untracked file in blue still present" mine "$(cat "$WS_ROOT/blue/.user-sentinel")"
check "blue resources retained after refused removal" "$BLUE_SNAP" "$(snapshot "$BLUE_ID")"
check "blue worktree retained after refused removal" 1 "$(worktrees_at "$WS_ROOT/blue")"

# ── Explicit discard removes red's source yet keeps the primary repository and its history ───
git_state "before forced discard"
run_ace remove-red-discard workspace remove red --delete-data --yes --discard-source --json
check "remove-red-discard: exit code" 0 "$RC"
check "remove-red-discard: result.success" true "$(json '.result.success')"
[ "$RC" = 0 ] && mark_removed red
check "red worktree path gone from disk" no "$([ -e "$WS_ROOT/red" ] && echo yes || echo no)"
check "red worktree no longer registered in Git" 0 "$(worktrees_at "$WS_ROOT/red")"
for _k in container volume network; do
  check "red $_k gone (exact labels)" 0 "$(count "$(dk_ids "$_k" "$RED_ID")")"
done
check "primary: main branch still exists" 1 "$(pgit branch --list main | grep -c 'main')"
check "primary: still on main" main "$(pgit branch --show-current)"
check "primary: HEAD unchanged" "$HEAD_BEFORE" "$(pgit rev-parse HEAD)"
check "primary: history unchanged (commits reachable from all refs)" 1 "$(pgit rev-list --all --count)"
check "primary: message.ts unchanged" "$MSG_SHA" "$(shasum -a 256 < "$PRIMARY/message.ts")"
check "primary: working tree clean" "" "$(pgit status --porcelain)"
check "primary: ace/red branch preserved at the base commit" "$HEAD_BEFORE" "$(pgit rev-parse ace/red)"
check "blue containers and volumes unchanged by red's removal" "$BLUE_SNAP" "$(snapshot "$BLUE_ID")"
probe blue-after-red-removal "$URL_B" ace-fixture-v1
git_state "after forced discard"

# ── Remaining workspaces: blue once its deliberate untracked file is gone, then worker-only ──
rm -f "$WS_ROOT/blue/.user-sentinel"
run_ace remove-blue workspace remove blue --delete-data --yes --json
check "remove-blue: exit code" 0 "$RC"
[ "$RC" = 0 ] && mark_removed blue
run_ace remove-worker-only workspace remove wonly --delete-data --yes --json
check "remove-worker-only: exit code" 0 "$RC"
[ "$RC" = 0 ] && mark_removed wonly
check "Git lists only the primary after all removals" 1 "$(count "$(worktree_paths)")"
check "workspace branches preserved after removal" "ace/blue ace/red ace/wonly" \
  "$(pgit branch --format '%(refname:short)' --list 'ace/*' | sort | tr '\n' ' ' | sed 's/ $//')"

inventory "before final cleanup"
FINISHED=2
exit 0
