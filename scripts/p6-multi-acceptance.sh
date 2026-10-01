#!/bin/sh
# p6-multi-acceptance.sh — design §20.3 + §21.3 multi-repository acceptance harness.
#
# Copies fixtures/multiple-repositories into a disposable primary root with three local Git
# repositories (backend, frontend, definition; branch main, one commit each) and runs, through the
# real Ace CLI and Docker:
#   - server-only workspace: exactly backend and definition get worktrees at exact paths on branch
#     ace/s1; frontend is absent; the server answers over HTTP
#   - expansion to web adds frontend without recreating backend or switching its branch
#   - a deliberate untracked user file under a worktree protects the workspace from removal
#   - a creator killed right after the first worktree (Git shim in the Ace PATH only) is recovered
#     with `ace recover --rollback`, which removes only the operation's worktree, never a
#     preexisting directory or another workspace
#   - a clean failure after the first worktree (branch_in_use) retains the partial workspace as
#     `failed` and `workspace remove` cleans exactly that
#
# Usage:  scripts/p6-multi-acceptance.sh [fixture_dir]
#
# Exit codes: 0 every assertion and the cleanup passed; 1 an assertion or the cleanup failed;
#             3 unmet precondition. The verdict in report.md is PASS only with exit 0, at least one
#             executed assertion and a completed sequence.
# Environment: P6_EVIDENCE_DIR overrides the evidence directory (default:
#   evidence/p6/acceptance/multi/<run id>), P6_CMD_LIMIT the per-command seconds (180),
#   ACE_DENO the deno executable Ace runs with (default: the deno found in PATH).

ACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="${1:-$ACE_ROOT/fixtures/multiple-repositories}"

pre() { printf 'FATAL: %s\n' "$1" >&2; exit 3; }

[ -d "$FIXTURE" ] || pre "fixture directory '$FIXTURE' not found"
[ -f "$FIXTURE/definition/ace.yaml" ] || pre "$FIXTURE/definition/ace.yaml not found"
[ -f "$FIXTURE/definition/compose.yaml" ] || pre "$FIXTURE/definition/compose.yaml not found"
for _tool in deno docker jq curl mktemp git shasum; do
  command -v "$_tool" >/dev/null 2>&1 || pre "required tool '$_tool' not found in PATH"
done
docker info >/dev/null 2>&1 || pre "docker daemon is not reachable"

FIXTURE="$(cd "$FIXTURE" && pwd)"
CMD_LIMIT="${P6_CMD_LIMIT:-180}"
BASE=/private/tmp/ace-tests
mkdir -p "$BASE" || pre "cannot create $BASE"

# ── Unique disposable root; removed only after every workspace was removed through Ace ────────
RUN_ROOT="$(mktemp -d "$BASE/p6-multi.XXXXXX")" || pre "mktemp failed"
RUN_ID="p6-$(date +%Y%m%d-%H%M%S)-$(basename "$RUN_ROOT" | sed 's/^p6-multi\.//')"
STATE="$RUN_ROOT/state"
WS_ROOT="$RUN_ROOT/workspaces"
WORK="$RUN_ROOT/work"
PRIMARY="$RUN_ROOT/primary"
mkdir -p "$STATE" "$WS_ROOT" "$WORK" "$RUN_ROOT/bin" "$RUN_ROOT/bin-inject" "$PRIMARY" || pre "cannot create $RUN_ROOT"

EVIDENCE="${P6_EVIDENCE_DIR:-$ACE_ROOT/evidence/p6/acceptance/multi/$RUN_ID}"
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
# A second PATH used for exactly one command: Git is a shim that SIGKILLs its parent (Ace) when it is
# asked to add the definition worktree of workspace s2 — a creator crash after the first worktree.
for _t in deno docker docker-credential-osxkeychain docker-credential-desktop docker-credential-orbstack; do
  [ -e "$RUN_ROOT/bin/$_t" ] && ln -s "$(readlink "$RUN_ROOT/bin/$_t")" "$RUN_ROOT/bin-inject/$_t"
done
REAL_GIT="$(readlink "$RUN_ROOT/bin/git")"
cat > "$RUN_ROOT/bin-inject/git" <<SHIM
#!/bin/sh
case "\$*" in
  *"worktree add"*"$WS_ROOT/s2/definition "*) kill -9 "\$PPID"; exit 1 ;;
esac
exec "$REAL_GIT" "\$@"
SHIM
chmod +x "$RUN_ROOT/bin-inject/git"
INJECT_PATH="$RUN_ROOT/bin-inject:/usr/bin:/bin:/usr/sbin:/sbin"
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
WRITE_ROOTS="$WS_ROOT:$PRIMARY/backend/.git:$PRIMARY/frontend/.git:$PRIMARY/definition/.git"

run_ace() { # step ace args...   sets RC, OUT (stdout file), ERR (stderr file)
  _step="$1"; shift
  OUT="$WORK/$_step.out"; ERR="$WORK/$_step.err"
  printf 'ace %s\n' "$*" >> "$COMMANDS"
  ( cd "$PRIMARY/definition" && exec env PATH="${RUN_PATH:-$SAFE_PATH}" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WRITE_ROOTS" "$ACE_ROOT/bin/ace" "$@" > "$OUT" 2> "$ERR" ) &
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

# ── Git of the three disposable primary repositories ─────────────────────────────────────────
REPOS="backend frontend definition"
rgit() { _r="$1"; shift; git -C "$PRIMARY/$_r" "$@"; }

git_state() { # title — worktrees, branches and history of every primary repository
  {
    echo "== $1 ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
    for _r in $REPOS; do
      echo "-- $_r: worktree list --porcelain"; rgit "$_r" worktree list --porcelain
      echo "-- $_r: branch -vv"; rgit "$_r" branch -vv
      echo "-- $_r: log --all --oneline"; rgit "$_r" log --all --oneline
      echo "-- $_r: status --porcelain"; rgit "$_r" status --porcelain
    done
  } >> "$GITSTATE" 2>&1
}

wt_paths() { rgit "$1" worktree list --porcelain | sed -n 's/^worktree //p'; } # repo
wt_at() { wt_paths "$1" | grep -cFx "$2"; }  # repo path — occurrences of one exact worktree path
inode() { ls -di "$1" 2>/dev/null | awk '{print $1}'; }
tree_state() { # workspace-name — HEAD, branch and directory identity of its worktrees
  for _r in backend definition frontend; do
    [ -e "$WS_ROOT/$1/$_r" ] || continue
    printf '%s inode=%s branch=%s head=%s gitfile=%s\n' "$_r" "$(inode "$WS_ROOT/$1/$_r")" \
      "$(git -C "$WS_ROOT/$1/$_r" branch --show-current)" "$(git -C "$WS_ROOT/$1/$_r" rev-parse HEAD)" \
      "$(shasum -a 256 < "$WS_ROOT/$1/$_r/.git" | cut -c1-16)"
  done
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
  if [ -n "$3" ]; then check "HTTP $1 body" "$3" "$(cat "$WORK/http.$1.body" 2>/dev/null)"; fi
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
      "$BASE"/p6-multi.*)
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
    echo "# P6 Multi-repository acceptance — design §21.3"
    echo
    echo "VERDICT: $_verdict"
    echo
    echo "**Verdict: $_verdict** — $_pass assertions passed, $_fail failed; cleanup_failed=$CLEANUP_FAILED; leftover Docker objects=$LEFTOVERS; sequence completed=$([ "$FINISHED" = 2 ] && echo yes || echo no)."
    echo
    echo "Run: \`$RUN_ID\`"
    echo "Fixture (copied to disposable Git repositories): \`$FIXTURE\`"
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
  cp -f "$EVIDENCE/report.md" "$ACE_ROOT/evidence/p6/acceptance/multi/report.md" 2>/dev/null
}

trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

log "run $RUN_ID root=$RUN_ROOT fixture=$FIXTURE primary=$PRIMARY"

# ═══ Setup: disposable Git repositories from the 20.3 fixture (never the checked-in fixture) ═══
cp -R "$FIXTURE/." "$PRIMARY/" || pre "cannot copy the fixture"
for _r in $REPOS; do
  [ -d "$PRIMARY/$_r" ] || pre "fixture lacks $_r"
  git -C "$PRIMARY/$_r" init -q -b main >> "$LOG" 2>&1 || pre "git init $_r failed"
  git -C "$PRIMARY/$_r" add -A >> "$LOG" 2>&1 || pre "git add $_r failed"
  git -C "$PRIMARY/$_r" -c user.name=ace-p6 -c user.email=ace-p6@example.invalid commit -q -m "fixture" \
    >> "$LOG" 2>&1 || pre "git commit $_r failed"
done
BACKEND_HEAD="$(rgit backend rev-parse HEAD)"
FRONTEND_HEAD="$(rgit frontend rev-parse HEAD)"
DEFINITION_HEAD="$(rgit definition rev-parse HEAD)"
inventory "before run"
git_state "before run"

# ═══ §21.3 / 20.3: multi-repository sequence ═════════════════════════════════════════════════
run_ace register project register "$PRIMARY/definition/ace.yaml" --json
INST_ID="$(json '.result.data.installationId // empty')"
check "register: exit code" 0 "$RC"
[ -n "$INST_ID" ] || { record "register: installationId" FAIL "missing"; exit 1; }

# ── Server-only workspace: exactly backend and definition ────────────────────────────────────
create_ws create-s1 s1 --services server; S1_ID="$WS_ID"
[ -n "$S1_ID" ] || { record "s1 created" FAIL "missing id"; exit 1; }
check "s1: selected services" '["server"]' "$(jq -c '.result.data.selectedServices' "$OUT")"
check "s1: repositories (exact set)" '["backend","definition"]' "$(jq -c '.result.data.repositories | keys' "$OUT")"
check "s1: backend primary path" "$PRIMARY/backend" "$(jq -r '.result.data.repositories.backend.primaryPath' "$OUT")"
check "s1: backend worktree path" "$WS_ROOT/s1/backend" "$(jq -r '.result.data.repositories.backend.workspacePath' "$OUT")"
check "s1: definition primary path" "$PRIMARY/definition" "$(jq -r '.result.data.repositories.definition.primaryPath' "$OUT")"
check "s1: definition worktree path" "$WS_ROOT/s1/definition" "$(jq -r '.result.data.repositories.definition.workspacePath' "$OUT")"
check "s1: backend branch (Ace)" ace/s1 "$(jq -r '.result.data.repositories.backend.branch' "$OUT")"
check "s1: definition branch (Ace)" ace/s1 "$(jq -r '.result.data.repositories.definition.branch' "$OUT")"
check "s1: backend exact worktree registered in backend's Git" 1 "$(wt_at backend "$WS_ROOT/s1/backend")"
check "s1: definition exact worktree registered in definition's Git" 1 "$(wt_at definition "$WS_ROOT/s1/definition")"
check "s1: backend branch on disk" ace/s1 "$(git -C "$WS_ROOT/s1/backend" branch --show-current)"
check "s1: definition branch on disk" ace/s1 "$(git -C "$WS_ROOT/s1/definition" branch --show-current)"
check "s1: backend based on main's commit" "$BACKEND_HEAD" "$(git -C "$WS_ROOT/s1/backend" rev-parse HEAD)"
check "s1: definition based on main's commit" "$DEFINITION_HEAD" "$(git -C "$WS_ROOT/s1/definition" rev-parse HEAD)"
check "s1: frontend directory absent" no "$([ -e "$WS_ROOT/s1/frontend" ] && echo yes || echo no)"
check "s1: frontend has no extra worktree" 1 "$(count "$(wt_paths frontend)")"
check "s1: frontend has no ace/s1 branch" 0 "$(rgit frontend branch --list 'ace/s1' | grep -c .)"
check "s1: workspace tree holds exactly backend and definition" "backend definition" \
  "$(ls "$WS_ROOT/s1" | tr '\n' ' ' | sed 's/ $//')"
BEFORE_EXPANSION="$(tree_state s1)"
printf '%s\n' "$BEFORE_EXPANSION" >> "$LOG"
git_state "after server-only workspace s1"

up_ws up-s1 s1
open_url open-s1-server s1; URL_S="$URL"
probe s1-server "$URL_S" ace-fixture-v1
SERVER_ID="$(service_ids "$S1_ID" server)"
check "s1: server bind-mount source is the backend worktree" "$WS_ROOT/s1/backend /app" \
  "$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{end}}' "$SERVER_ID")"
check "s1: web container absent before expansion" 0 "$(count "$(service_ids "$S1_ID" web)")"

# ── Expansion to web adds frontend; backend is neither recreated nor switched ────────────────
run_ace expand-s1 workspace expand s1 --services web --json
check "expand-s1: exit code" 0 "$RC"
check "expand-s1: selected services" '["server","web"]' "$(jq -c '.result.data.selectedServices' "$OUT")"
check "expand-s1: repositories (exact set)" '["backend","definition","frontend"]' "$(jq -c '.result.data.repositories | keys' "$OUT")"
check "expand-s1: frontend worktree path" "$WS_ROOT/s1/frontend" "$(jq -r '.result.data.repositories.frontend.workspacePath' "$OUT")"
check "expand-s1: frontend primary path" "$PRIMARY/frontend" "$(jq -r '.result.data.repositories.frontend.primaryPath' "$OUT")"
check "expand-s1: frontend branch (Ace)" ace/s1 "$(jq -r '.result.data.repositories.frontend.branch' "$OUT")"
check "expand-s1: frontend exact worktree registered" 1 "$(wt_at frontend "$WS_ROOT/s1/frontend")"
check "expand-s1: frontend branch on disk" ace/s1 "$(git -C "$WS_ROOT/s1/frontend" branch --show-current)"
check "expand-s1: frontend based on main's commit" "$FRONTEND_HEAD" "$(git -C "$WS_ROOT/s1/frontend" rev-parse HEAD)"
AFTER_EXPANSION="$(tree_state s1)"
for _r in backend definition; do
  check "expand-s1: $_r worktree not recreated or switched (inode, branch, HEAD, .git file)" \
    "$(printf '%s\n' "$BEFORE_EXPANSION" | grep "^$_r ")" "$(printf '%s\n' "$AFTER_EXPANSION" | grep "^$_r ")"
done
check "expand-s1: backend still has exactly primary + s1" 2 "$(count "$(wt_paths backend)")"
check "expand-s1: definition still has exactly primary + s1" 2 "$(count "$(wt_paths definition)")"
check "expand-s1: workspace tree holds exactly the three repositories" "backend definition frontend" \
  "$(ls "$WS_ROOT/s1" | tr '\n' ' ' | sed 's/ $//')"
git_state "after expansion of s1"

up_ws up-s1-expanded s1
run_ace open-s1-web open web -w s1 --print
WEB_URL="$(tr -d '[:space:]' < "$OUT")"
check "open web: exit code" 0 "$RC"
probe s1-web "$WEB_URL" ""
check "s1: web serves the frontend worktree's index.html" 1 "$(grep -c 'frontend-fixture' "$WORK/http.s1-web.body")"
WEB_ID="$(service_ids "$S1_ID" web)"
check "s1: web bind-mount source is the frontend worktree" "$WS_ROOT/s1/frontend /usr/share/nginx/html" \
  "$(docker inspect --format '{{range .Mounts}}{{.Source}} {{.Destination}}{{end}}' "$WEB_ID")"

# ── An untracked user file under a worktree protects the workspace from removal ──────────────
printf 'mine\n' > "$WS_ROOT/s1/frontend/.user-sentinel"
S1_SNAP="$(snapshot "$S1_ID")"
run_ace remove-untracked-s1 workspace remove s1 --delete-data --yes --json
check "remove-untracked-s1: exit code" 3 "$RC"
check "remove-untracked-s1: error" workspace_dirty "$(json '.result.errors[0]')"
check "untracked .user-sentinel still present" mine "$(cat "$WS_ROOT/s1/frontend/.user-sentinel")"
check "s1 containers and volumes retained after refused removal" "$S1_SNAP" "$(snapshot "$S1_ID")"
for _r in backend definition frontend; do
  check "s1: $_r worktree retained after refused removal" 1 "$(wt_at "$_r" "$WS_ROOT/s1/$_r")"
done
run_ace list-after-refusal workspace list --json
check "s1 still registered" s1 "$(jq -r '.result.data[] | select(.name == "s1") | .name' "$OUT")"

# ── Rollback after a crash following the first worktree, beside preexisting directories ──────
mkdir "$WS_ROOT/preexisting" && printf 'precious\n' > "$WS_ROOT/preexisting/precious.txt"
PRECIOUS_SHA="$(shasum -a 256 < "$WS_ROOT/preexisting/precious.txt")"
S1_TREE="$(tree_state s1)"
git_state "before injected creator crash"

RUN_PATH="$INJECT_PATH"
run_ace create-s2-crash workspace create s2 --root "$WS_ROOT/s2" --services server,web --json
RUN_PATH=""
check "create-s2-crash: Ace was killed by the injected SIGKILL (exit 137)" 137 "$RC"
check "crash: first worktree (backend) exists" 1 "$(wt_at backend "$WS_ROOT/s2/backend")"
check "crash: definition worktree was never created" 0 "$(wt_at definition "$WS_ROOT/s2/definition")"
check "crash: frontend worktree was never created" 0 "$(wt_at frontend "$WS_ROOT/s2/frontend")"

run_ace recover-describe recover --workspace s2 --json
check "recover (describe): exit code" 0 "$RC"
check "recover (describe): workspaceState" creating "$(json '.result.data.workspaceState')"
check "recover (describe): backend worktree_add completed and present" "completed present" \
  "$(jq -r --arg t "$WS_ROOT/s2/backend" '.result.data.steps[] | select(.step == "worktree_add" and .target == $t) | "\(.outcome) \(.observed)"' "$OUT")"
check "recover (describe): definition worktree_add intended but absent" "intent absent" \
  "$(jq -r --arg t "$WS_ROOT/s2/definition" '.result.data.steps[] | select(.step == "worktree_add" and .target == $t) | "\(.outcome) \(.observed)"' "$OUT")"

run_ace recover-rollback recover --workspace s2 --rollback --json
check "recover --rollback: exit code" 0 "$RC"
check "recover --rollback: result.success" true "$(json '.result.success')"
check "recover --rollback: workspaceState" unregistered "$(json '.result.data.workspaceState')"
check "recover --rollback: removed exactly the operation's root and backend worktree" \
  "$WS_ROOT/s2 $WS_ROOT/s2/backend" "$(jq -r '.result.data.removed | map(.id) | sort | join(" ")' "$OUT")"
check "rollback: s2 root gone from disk" no "$([ -e "$WS_ROOT/s2" ] && echo yes || echo no)"
check "rollback: backend no longer lists the s2 worktree" 0 "$(wt_at backend "$WS_ROOT/s2/backend")"
run_ace list-after-rollback workspace list --json
check "rollback: s2 not registered" 0 "$(jq -r '.result.data[] | select(.name == "s2") | .name' "$OUT" | grep -c .)"
check "rollback: preexisting directory untouched" "$PRECIOUS_SHA" "$(shasum -a 256 < "$WS_ROOT/preexisting/precious.txt")"
check "rollback: preexisting directory still holds only its file" precious.txt "$(ls "$WS_ROOT/preexisting")"
check "rollback: s1 worktrees untouched (inode, branch, HEAD, .git file)" "$S1_TREE" "$(tree_state s1)"
check "rollback: untracked user file in s1 untouched" mine "$(cat "$WS_ROOT/s1/frontend/.user-sentinel")"
for _r in backend definition frontend; do
  check "rollback: $_r still has only primary + s1" 2 "$(count "$(wt_paths "$_r")")"
done
log "branch ace/s2 in backend after rollback: $(rgit backend branch --list 'ace/s2' | grep -c .) (Ace removes the worktree; branches are not deleted)"
git_state "after rollback"

# ── Clean failure after the first worktree: partial workspace is retained, then removed ──────
run_ace create-s3-conflict workspace create s3 --root "$WS_ROOT/s3" --services server,web --branch definition:ace/s1 --json
check "create-s3-conflict: exit code" 3 "$RC"
check "create-s3-conflict: error" branch_in_use "$(json '.result.errors[0]')"
run_ace list-after-s3 workspace list --json
check "s3 retained as failed (partial state, per design 14.3)" failed \
  "$(jq -r '.result.data[] | select(.name == "s3") | .state' "$OUT")"
[ -n "$(jq -r '.result.data[] | select(.name == "s3") | .name' "$OUT")" ] && CREATED="$CREATED
s3"
check "s3: backend worktree created before the failure" 1 "$(wt_at backend "$WS_ROOT/s3/backend")"
check "s3: definition worktree never created" 0 "$(wt_at definition "$WS_ROOT/s3/definition")"
run_ace remove-s3 workspace remove s3 --delete-data --yes --json
check "remove-s3: exit code" 0 "$RC"
[ "$RC" = 0 ] && mark_removed s3
check "s3 root gone from disk" no "$([ -e "$WS_ROOT/s3" ] && echo yes || echo no)"
check "s3: backend no longer lists the s3 worktree" 0 "$(wt_at backend "$WS_ROOT/s3/backend")"
check "s3 removal: preexisting directory untouched" "$PRECIOUS_SHA" "$(shasum -a 256 < "$WS_ROOT/preexisting/precious.txt")"
check "s3 removal: s1 worktrees untouched" "$S1_TREE" "$(tree_state s1)"

# ── Remove s1 once the user's untracked file is gone; nothing of s1 may remain ───────────────
rm -f "$WS_ROOT/s1/frontend/.user-sentinel"
run_ace remove-s1 workspace remove s1 --delete-data --yes --json
check "remove-s1: exit code" 0 "$RC"
[ "$RC" = 0 ] && mark_removed s1
check "s1 root gone from disk" no "$([ -e "$WS_ROOT/s1" ] && echo yes || echo no)"
for _r in $REPOS; do
  check "$_r: only the primary worktree remains" 1 "$(count "$(wt_paths "$_r")")"
  check "$_r: primary branch is main at the original commit" main "$(rgit "$_r" branch --show-current)"
done
check "primary heads unchanged" "$BACKEND_HEAD $FRONTEND_HEAD $DEFINITION_HEAD" \
  "$(rgit backend rev-parse HEAD) $(rgit frontend rev-parse HEAD) $(rgit definition rev-parse HEAD)"
check "primary repositories clean" "" "$(for _r in $REPOS; do rgit "$_r" status --porcelain; done)"
check "preexisting directory survives the whole run" "$PRECIOUS_SHA" "$(shasum -a 256 < "$WS_ROOT/preexisting/precious.txt")"
git_state "after all removals"

inventory "before final cleanup"
FINISHED=2
exit 0
