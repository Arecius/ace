#!/bin/sh
# p6-concurrency-acceptance.sh — design §21.4 process concurrency and crash recovery, live.
#
# Runs, through the public bin/ace and real Docker/Git, in ONE disposable state directory shared
# by every Ace process (explicit ACE_STATE_DIR, explicit ACE_WRITE_ROOTS, cwd in the project):
#   C1  two processes released by one barrier create different-named workspaces at the same time
#   C2  two processes released by one barrier create the SAME name: one wins, one is refused
#   C3  a disposable container holds a workspace volume: remove -> cleanup_incomplete, then retry
#   C4  creator SIGKILLed after the port/registry reservation, before any worktree
#   C5  creator SIGKILLed after the first worktree was created
#   C6  `stack up` SIGKILLed after Docker resources exist, before the journal completed
#   C7  foreign (unlabelled) Docker objects survive everything; cleanup leaves no reservation,
#       workspace or labelled Docker object behind
# Each crash window is recovered twice on separate workspaces: `recover --rollback` and
# `recover --resume`, after a read-only `recover` describes the partial state.
#
# Kills are real: a Git/Docker shim placed first on the PATH of that one command runs the real
# tool (or not, for "before") and then `kill -9 $PPID`, the Ace process itself. The shims exist only
# in the disposable run root; nothing is added to Ace or its configuration.
#
# Docker is only touched by exact label (dev.ace.installation / dev.ace.workspace) or by the exact
# id of an object this run created. No prune, no rmi, no name filters, no default targets.
#
# Usage:  scripts/p6-concurrency-acceptance.sh
# Exit codes: 0 every assertion and the cleanup passed; 1 an assertion or the cleanup failed;
#             3 unmet precondition. The verdict in report.md is PASS only with exit 0.
# Environment: P6_EVIDENCE_DIR overrides the evidence directory (default:
#   evidence/p6/acceptance/process-recovery/<run id>), P6_CMD_LIMIT the per-command seconds (180),
#   P6_RACE_ROUNDS the rounds of each race (3), ACE_DENO the deno executable Ace runs with.

ACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE_D="$ACE_ROOT/fixtures/image-only"
FIXTURE_G="$ACE_ROOT/fixtures/multiple-repositories"

pre() { printf 'FATAL: %s\n' "$1" >&2; exit 3; }

[ -f "$FIXTURE_D/ace.yaml" ] || pre "$FIXTURE_D/ace.yaml not found"
[ -f "$FIXTURE_G/definition/ace.yaml" ] || pre "$FIXTURE_G/definition/ace.yaml not found"
for _tool in deno docker jq mktemp git; do
  command -v "$_tool" >/dev/null 2>&1 || pre "required tool '$_tool' not found in PATH"
done
docker info >/dev/null 2>&1 || pre "docker daemon is not reachable"

CMD_LIMIT="${P6_CMD_LIMIT:-180}"
ROUNDS="${P6_RACE_ROUNDS:-3}"
BASE=/private/tmp/ace-tests
mkdir -p "$BASE" || pre "cannot create $BASE"

# ── Unique disposable root; removed only after every workspace was removed through Ace ────────
RUN_ROOT="$(mktemp -d "$BASE/p6-conc.XXXXXX")" || pre "mktemp failed"
SUFFIX="$(basename "$RUN_ROOT" | sed 's/^p6-conc\.//')"
RUN_ID="p6-$(date +%Y%m%d-%H%M%S)-$SUFFIX"
STATE="$RUN_ROOT/state"
REGISTRY="$STATE/registry.json"
WS_ROOT="$RUN_ROOT/workspaces"
WORK="$RUN_ROOT/work"
PRIMARY="$RUN_ROOT/primary"
mkdir -p "$STATE" "$WS_ROOT" "$WORK" "$PRIMARY" "$RUN_ROOT/bin" || pre "cannot create $RUN_ROOT"

EVIDENCE="${P6_EVIDENCE_DIR:-$ACE_ROOT/evidence/p6/acceptance/process-recovery/$RUN_ID}"
mkdir -p "$EVIDENCE" || pre "cannot create evidence directory $EVIDENCE"
LOG="$EVIDENCE/harness.log"
COMMANDS="$EVIDENCE/commands.log"
RESULTS="$EVIDENCE/assertions.tsv"
INVENTORY="$EVIDENCE/docker-inventory.txt"
: > "$LOG"; : > "$COMMANDS"; : > "$RESULTS"; : > "$INVENTORY"

# ── PATH for Ace: only deno, docker, git (and docker credential helpers) — Node is absent ─────
link_tool() { # name [path] [dir]
  _p="${2:-$(command -v "$1" 2>/dev/null)}" || return 1
  [ -n "$_p" ] && [ -x "$_p" ] || return 1
  ln -s "$_p" "${3:-$RUN_ROOT/bin}/$1"
}
link_tool deno "${ACE_DENO:-}" || pre "cannot link deno (ACE_DENO='${ACE_DENO:-}' / PATH)"
link_tool docker || pre "cannot link docker"
link_tool git || pre "cannot link git"
for _h in docker-credential-osxkeychain docker-credential-desktop docker-credential-orbstack; do
  link_tool "$_h" || true
done
SAFE_PATH="$RUN_ROOT/bin:/usr/bin:/bin:/usr/sbin:/sbin"
PATH="$SAFE_PATH" deno --version >/dev/null 2>&1 || pre "deno on the Ace PATH does not run"
for _n in node npm npx nodejs; do
  if PATH="$SAFE_PATH" command -v "$_n" >/dev/null 2>&1; then
    pre "$_n is still reachable on the Ace PATH ($SAFE_PATH)"
  fi
done
REAL_GIT="$(readlink "$RUN_ROOT/bin/git")"
REAL_DOCKER="$(readlink "$RUN_ROOT/bin/docker")"

# make_shim <name> <tool git|docker> <before|after> <glob matched against "$*"> — a PATH directory
# whose <tool> shim logs the call, runs the real tool (after: also runs it first) and SIGKILLs its
# parent, the Ace process, when the glob matches. Everything else passes straight through.
make_shim() {
  _d="$RUN_ROOT/shim-$1"
  mkdir -p "$_d"
  for _t in "$RUN_ROOT"/bin/*; do ln -s "$(readlink "$_t")" "$_d/$(basename "$_t")"; done
  rm -f "$_d/$2"
  if [ "$2" = git ]; then _real="$REAL_GIT"; else _real="$REAL_DOCKER"; fi
  {
    echo '#!/bin/sh'
    echo "case \"\$*\" in"
    echo "  $4)"
    if [ "$3" = before ]; then
      echo "    echo \"KILL(before) ace pid \$PPID: \$*\" >> \"$_d/shim.log\""
    else
      echo "    \"$_real\" \"\$@\"; _rc=\$?"
      echo "    echo \"KILL(after, rc=\$_rc) ace pid \$PPID: \$*\" >> \"$_d/shim.log\""
    fi
    echo "    kill -9 \"\$PPID\"; exit 1 ;;"
    echo "esac"
    echo "exec \"$_real\" \"\$@\""
  } > "$_d/$2"
  chmod +x "$_d/$2"
  SHIM_PATH="$_d:/usr/bin:/bin:/usr/sbin:/sbin"
  SHIM_LOG="$_d/shim.log"
}

# ── Assertions: every one is tagged with the §21.4 criterion it belongs to ────────────────────
FAILURES=0
CLEANUP_FAILED=0
LEFTOVERS=0
FINISHED=0
CRIT=setup
INST_D=""
DIR_D="$FIXTURE_D"
DIR_G="$PRIMARY/definition"
INST_G=""
RC=0

log() { printf '%s\n' "$*" >> "$LOG"; }

record() { # name PASS|FAIL detail
  _detail="$(printf '%s' "$3" | tr '\t\n' '  ')"
  printf '%s\t%s\t%s\t%s\n' "$CRIT" "$1" "$2" "$_detail" >> "$RESULTS"
  log "[$CRIT][$2] $1 — $_detail"
  [ "$2" = PASS ] || FAILURES=$((FAILURES + 1))
}

check() { # name expected actual — exact string equality
  if [ "$2" = "$3" ]; then record "$1" PASS "$3"; else record "$1" FAIL "expected '$2', got '$3'"; fi
}

check_ne() { # name a b — must differ and be non-empty
  if [ "$2" != "$3" ] && [ -n "$2" ] && [ -n "$3" ]; then
    record "$1" PASS "'$2' != '$3'"
  else
    record "$1" FAIL "'$2' vs '$3' (must be different and non-empty)"
  fi
}

check_in() { # name actual allowed... — actual must equal one of the allowed values
  _name="$1"; _act="$2"; shift 2
  for _a in "$@"; do
    if [ "$_act" = "$_a" ]; then record "$_name" PASS "$_act"; return; fi
  done
  record "$_name" FAIL "got '$_act', expected one of: $*"
}

before() { # a b — true when timestamp a sorts strictly before b
  [ "$1" != "$2" ] && [ "$(printf '%s\n%s\n' "$1" "$2" | sort | head -1)" = "$1" ]
}

# ── Running Ace ──────────────────────────────────────────────────────────────────────────────
# Ace writes each workspace root and, for Git fixtures, the primary repositories' .git
# (worktree configuration): those are the only write roots besides the state directory.
WRITE_ROOTS="$WS_ROOT:$PRIMARY/backend/.git:$PRIMARY/frontend/.git:$PRIMARY/definition/.git"

# ace_cmd <path> <out> <err> <project directory|-> args...  — one Ace process in the foreground,
# exit code in RC. Ace runs with the project directory as cwd (the installation is resolved from
# it; "-" keeps the current directory, for `project register`) and the one shared ACE_STATE_DIR.
ace_cmd() {
  _path="$1"; _o="$2"; _e="$3"; _pr="$4"; shift 4
  [ "$_pr" != - ] || _pr="$PWD"
  ( cd "$_pr" && exec env PATH="$_path" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WRITE_ROOTS" \
    "$ACE_ROOT/bin/ace" "$@" > "$_o" 2> "$_e" ) &
  _pid=$!
  (
    _i=0
    while [ "$_i" -lt "$CMD_LIMIT" ] && kill -0 "$_pid" 2>/dev/null; do sleep 1; _i=$((_i + 1)); done
    if kill -0 "$_pid" 2>/dev/null; then kill "$_pid" 2>/dev/null; fi
  ) &
  _wd=$!
  wait "$_pid"; RC=$?
  kill "$_wd" 2>/dev/null; wait "$_wd" 2>/dev/null
  return 0
}

OUT=""; ERR=""
# run_ace <step> <project directory|-> args...   sets RC, OUT (stdout file), ERR (stderr file)
run_ace() {
  _step="$1"; _pr="$2"; shift 2
  OUT="$WORK/$_step.out"; ERR="$WORK/$_step.err"
  printf '(cd %s) ace %s\n' "$_pr" "$*" >> "$COMMANDS"
  ace_cmd "${RUN_PATH:-$SAFE_PATH}" "$OUT" "$ERR" "$_pr" "$@"
  printf '%s\texit=%s\n' "$_step" "$RC" >> "$COMMANDS"
  log "--- $_step exit=$RC ---"
  log "stdout: $(cat "$OUT")"
  log "stderr: $(cat "$ERR")"
}

json() { jq -r "$1" "$OUT" 2>/dev/null; } # query the last command's stdout JSON

# ── The barrier: two Ace processes are spawned at once and released by one file ───────────────
# race <step-a> <step-b> <project directory> <args-a> -- <args-b>: both wait for $WORK/go-<n>, poll every
# 20ms, then exec Ace. Sets RC_A/RC_B and OUT_A/ERR_A/OUT_B/ERR_B.
GO_N=0
race() {
  _sa="$1"; _sb="$2"; _pr="$3"; shift 3
  GO_N=$((GO_N + 1)); _go="$WORK/go-$GO_N"
  OUT_A="$WORK/$_sa.out"; ERR_A="$WORK/$_sa.err"; OUT_B="$WORK/$_sb.out"; ERR_B="$WORK/$_sb.err"
  _args_a=""; _args_b=""; _side=a
  for _x in "$@"; do
    if [ "$_x" = -- ]; then _side=b; continue; fi
    if [ "$_side" = a ]; then _args_a="$_args_a $_x"; else _args_b="$_args_b $_x"; fi
  done
  printf '(cd %s) ace%s   ||   (cd %s) ace%s   (one barrier, one ACE_STATE_DIR)\n' \
    "$_pr" "$_args_a" "$_pr" "$_args_b" >> "$COMMANDS"
  # Word splitting of the argument strings is intended: no argument here contains a space.
  # shellcheck disable=SC2086
  (
    while [ ! -e "$_go" ]; do sleep 0.02; done
    cd "$_pr" || exit 1
    env PATH="$SAFE_PATH" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WRITE_ROOTS" \
      "$ACE_ROOT/bin/ace" $_args_a > "$OUT_A" 2> "$ERR_A"
    echo $? > "$WORK/$_sa.rc"
  ) &
  _pa=$!
  # shellcheck disable=SC2086
  (
    while [ ! -e "$_go" ]; do sleep 0.02; done
    cd "$_pr" || exit 1
    env PATH="$SAFE_PATH" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WRITE_ROOTS" \
      "$ACE_ROOT/bin/ace" $_args_b > "$OUT_B" 2> "$ERR_B"
    echo $? > "$WORK/$_sb.rc"
  ) &
  _pb=$!
  (
    _i=0
    while [ "$_i" -lt "$CMD_LIMIT" ] && { kill -0 "$_pa" 2>/dev/null || kill -0 "$_pb" 2>/dev/null; }; do
      sleep 1; _i=$((_i + 1))
    done
    kill "$_pa" "$_pb" 2>/dev/null
  ) &
  _wd=$!
  sleep 0.3 # both processes are now polling for the barrier
  : > "$_go"
  wait "$_pa"; wait "$_pb"
  kill "$_wd" 2>/dev/null; wait "$_wd" 2>/dev/null
  RC_A="$(cat "$WORK/$_sa.rc" 2>/dev/null)"; RC_B="$(cat "$WORK/$_sb.rc" 2>/dev/null)"
  printf '%s\texit=%s\n%s\texit=%s\n' "$_sa" "$RC_A" "$_sb" "$RC_B" >> "$COMMANDS"
  log "--- race $_sa/$_sb exit=$RC_A/$RC_B ---"
  log "stdout A: $(cat "$OUT_A")"; log "stdout B: $(cat "$OUT_B")"
  log "stderr A: $(cat "$ERR_A")"; log "stderr B: $(cat "$ERR_B")"
}

# First "started" and last log timestamp of an Ace process, from its structured stderr log.
t_start() { jq -R -r 'fromjson? | select(.event == "started") | .timestamp' "$1" 2>/dev/null | head -1; }
t_end() { jq -R -r 'fromjson? | .timestamp // empty' "$1" 2>/dev/null | tail -1; }

# ── Docker by exact labels (never by name filters) ───────────────────────────────────────────
dk_ids() { # kind(container|volume|network) installation [workspace-id]
  case "$1" in
    container) _cmd="docker ps -a -q --no-trunc" ;;
    volume) _cmd="docker volume ls -q" ;;
    network) _cmd="docker network ls -q --no-trunc" ;;
  esac
  if [ -n "${3:-}" ]; then
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$2" \
      --filter "label=dev.ace.workspace=$3" | sort -u
  else
    $_cmd --filter "label=dev.ace.managed=true" --filter "label=dev.ace.installation=$2" | sort -u
  fi
}

count() { if [ -z "$1" ]; then echo 0; else printf '%s\n' "$1" | wc -l | tr -d ' '; fi; }

dk_summary() { # installation workspace-id — "containers=N networks=N volumes=N"
  printf 'containers=%s networks=%s volumes=%s' "$(count "$(dk_ids container "$1" "$2")")" \
    "$(count "$(dk_ids network "$1" "$2")")" "$(count "$(dk_ids volume "$1" "$2")")"
}

inventory() { # title — every Ace-managed and every harness-foreign object
  {
    echo "== $1 ($(date -u +%Y-%m-%dT%H:%M:%SZ))"
    echo "-- containers (dev.ace.managed=true)"
    docker ps -a --filter label=dev.ace.managed=true \
      --format '{{.ID}} {{.Names}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}} {{.Status}}' | sort
    echo "-- volumes (dev.ace.managed=true)"
    docker volume ls --filter label=dev.ace.managed=true \
      --format '{{.Name}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}}' | sort
    echo "-- networks (dev.ace.managed=true)"
    docker network ls --filter label=dev.ace.managed=true \
      --format '{{.Name}} inst={{.Label "dev.ace.installation"}} ws={{.Label "dev.ace.workspace"}}' | sort
    echo "-- totals of everything on the daemon (not touched by this run): containers=$(docker ps -a -q | wc -l | tr -d ' ') volumes=$(docker volume ls -q | wc -l | tr -d ' ') networks=$(docker network ls -q | wc -l | tr -d ' ')"
    echo "-- harness foreign objects (label ace-p6-foreign=$RUN_ID)"
    docker ps -a --filter "label=ace-p6-foreign=$RUN_ID" --format '{{.ID}} {{.Names}} {{.Status}}'
    docker volume ls --filter "label=ace-p6-foreign=$RUN_ID" --format 'volume {{.Name}}'
  } >> "$INVENTORY" 2>&1
}

# ── Registry observations, read straight from the shared registry.json ────────────────────────
reg() { jq -r "$1" "$REGISTRY" 2>/dev/null; }
reg_ws_field() { jq -r --arg n "$1" ".workspaces[] | select(.name == \$n) | .$2" "$REGISTRY" 2>/dev/null; }
ws_id_of() { jq -r --arg n "$1" '.workspaces[] | select(.name == $n) | .id' "$REGISTRY" 2>/dev/null; }
ws_count() { jq -r --arg n "$1" '[.workspaces[] | select(.name == $n)] | length' "$REGISTRY" 2>/dev/null; }
ws_state() { jq -r --arg n "$1" '.workspaces[] | select(.name == $n) | .state' "$REGISTRY" 2>/dev/null; }
ws_active() { jq -r --arg n "$1" '.workspaces[] | select(.name == $n) | .activeOperationId // "null"' "$REGISTRY" 2>/dev/null; }
res_count() { jq -r --arg w "$1" '[.reservations[] | select(.workspaceId == $w)] | length' "$REGISTRY" 2>/dev/null; }
res_ports() { jq -r --arg w "$1" '.reservations[] | select(.workspaceId == $w) | .port' "$REGISTRY" 2>/dev/null | sort -n | tr '\n' ' '; }
registry_valid() { jq -e . "$REGISTRY" >/dev/null 2>&1 && echo valid || echo INVALID; }
# Reservations that point at a workspace the registry does not know: unreconciled ownership.
orphan_reservations() {
  jq -r '(.workspaces | keys) as $k | [.reservations[] | select(.workspaceId as $w | $k | index($w) | not)] | length' "$REGISTRY" 2>/dev/null
}
dup_ports() { jq -r '[.reservations[] | "\(.host):\(.port)/\(.protocol)"] | group_by(.) | map(select(length > 1)) | length' "$REGISTRY" 2>/dev/null; }
step_of() { # jq filter over .result.data.steps[] in OUT
  jq -r --arg t "$1" ".result.data.steps[] | select(.step == \"$2\" and .target == \$t) | \"\\(.outcome) \\(.observed)\"" "$OUT" 2>/dev/null
}

# ── Foreign Docker objects: unlabelled by Ace, created by this run, must never change ─────────
BUSYBOX="$(sed -n 's/^ *image: *\(busybox@sha256:[0-9a-f]*\).*/\1/p' "$FIXTURE_D/compose.yaml" | head -1)"
[ -n "$BUSYBOX" ] || pre "cannot read the pinned busybox image from $FIXTURE_D/compose.yaml"
docker image inspect "$BUSYBOX" >/dev/null 2>&1 || pre "$BUSYBOX is not present locally (this run never pulls)"
FOREIGN_C=""; FOREIGN_V=""
foreign_snapshot() {
  docker inspect --format '{{.Id}} {{.State.Status}} {{.State.StartedAt}}' "$FOREIGN_C" 2>&1
  docker volume inspect --format '{{.Name}} {{.CreatedAt}} {{.Mountpoint}}' "$FOREIGN_V" 2>&1
}

# ── Final removal: cleanup is the only place data is deleted; state stays until it is done ───
remove_all() { # removes every workspace still registered, per installation, through Ace
  for _pair in "D:$INST_D:$DIR_D" "G:$INST_G:$DIR_G"; do
    _k="${_pair%%:*}"; _rest="${_pair#*:}"; _i="${_rest%%:*}"; _dir="${_rest#*:}"
    [ -n "$_i" ] || continue
    run_ace "cleanup-list-$_k" "$_dir" workspace list --json
    _names="$(jq -r '.result.data[]?.name' "$OUT" 2>/dev/null)"
    for _name in $_names; do
      _extra=""; [ "$_k" = G ] && _extra="--discard-source"
      run_ace "cleanup-remove-$_k-$_name" "$_dir" workspace remove "$_name" --delete-data --yes $_extra --json
      if [ "$RC" != 0 ] || [ "$(json '.result.success')" != true ]; then
        # A workspace a crash left mid-operation needs its journal settled first.
        run_ace "cleanup-recover-$_k-$_name" "$_dir" recover --workspace "$_name" --rollback --allow-destructive --json
        run_ace "cleanup-remove-$_k-$_name-2" "$_dir" workspace remove "$_name" --delete-data --yes $_extra --json
      fi
      if [ "$RC" = 0 ] && [ "$(json '.result.success')" = true ]; then
        record "cleanup: remove $_k workspace $_name through Ace" PASS "exit 0"
      else
        CLEANUP_FAILED=1
        record "cleanup: remove $_k workspace $_name through Ace" FAIL "exit $RC: $(cat "$OUT")"
      fi
    done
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
  CRIT=C7
  # The holder (C3) is normally gone already; remove it by exact id if an abort left it.
  if [ -n "${HOLDER:-}" ] && docker inspect "$HOLDER" >/dev/null 2>&1; then docker rm -f "$HOLDER" >> "$LOG" 2>&1; fi
  remove_all
  LEFTOVERS=0
  for _i in $INST_D $INST_G; do
    for _k in container volume network; do
      _c="$(count "$(dk_ids "$_k" "$_i")")"
      LEFTOVERS=$((LEFTOVERS + _c))
      check "cleanup: no $_k left for installation $_i (exact labels)" 0 "$_c"
    done
  done
  if [ -n "$FOREIGN_C" ]; then
    check "foreign container unchanged through the whole run" "$FOREIGN_BEFORE" "$(foreign_snapshot)"
    docker rm -f "$FOREIGN_C" >> "$LOG" 2>&1   # exact id of the container this run created
    docker volume rm "$FOREIGN_V" >> "$LOG" 2>&1 # exact name of the volume this run created
    check "foreign objects removed by exact id after the run" 0 \
      "$(count "$(docker ps -a -q --filter "label=ace-p6-foreign=$RUN_ID"; docker volume ls -q --filter "label=ace-p6-foreign=$RUN_ID")")"
  fi
  if [ -f "$REGISTRY" ]; then
    check "registry.json is valid JSON at the end" valid "$(registry_valid)"
    check "no workspace records remain in the registry" 0 "$(reg '.workspaces | length')"
    check "no reservations remain (no unreconciled reservation)" 0 "$(reg '.reservations | length')"
  fi
  inventory "after cleanup"
  mkdir -p "$EVIDENCE/raw" && cp -R "$WORK/." "$EVIDENCE/raw/" 2>/dev/null
  for _s in "$RUN_ROOT"/shim-*/shim.log; do
    [ -f "$_s" ] && cp "$_s" "$EVIDENCE/raw/$(basename "$(dirname "$_s")").log"
  done
  [ -f "$REGISTRY" ] && cp "$REGISTRY" "$EVIDENCE/raw/registry-final.json"
  _keep=""
  if [ "$CLEANUP_FAILED" != 0 ] || [ "$LEFTOVERS" != 0 ]; then
    _keep="retained"
  else
    case "$RUN_ROOT" in
      "$BASE"/p6-conc.*)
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

criterion_row() { # id title
  _p="$(awk -F'\t' -v c="$1" '$1 == c && $3 == "PASS"' "$RESULTS" | wc -l | tr -d ' ')"
  _f="$(awk -F'\t' -v c="$1" '$1 == c && $3 == "FAIL"' "$RESULTS" | wc -l | tr -d ' ')"
  if [ "$_p" -gt 0 ] && [ "$_f" = 0 ]; then _v=PASS; else _v=FAIL; fi
  printf '| %s | %s | %s | %s passed, %s failed |\n' "$1" "$_v" "$2" "$_p" "$_f"
}

write_report() { # retained|""
  _pass="$(awk -F'\t' '$3 == "PASS"' "$RESULTS" | wc -l | tr -d ' ')"
  _fail="$(awk -F'\t' '$3 == "FAIL"' "$RESULTS" | wc -l | tr -d ' ')"
  if [ "$_pass" -gt 0 ] && [ "$_fail" = 0 ] && [ "$CLEANUP_FAILED" = 0 ] && [ "$LEFTOVERS" = 0 ] \
    && [ "$FINISHED" = 2 ]; then
    _verdict=PASS
  else
    _verdict=FAIL
  fi
  {
    echo "# P6 process concurrency and crash recovery — design §21.4"
    echo
    echo "VERDICT: $_verdict"
    echo
    echo "**Verdict: $_verdict** — $_pass assertions passed, $_fail failed; cleanup_failed=$CLEANUP_FAILED; leftover Docker objects=$LEFTOVERS; sequence completed=$([ "$FINISHED" = 2 ] && echo yes || echo no)."
    echo
    echo "Run: \`$RUN_ID\` (race rounds: $ROUNDS)"
    echo "One shared \`ACE_STATE_DIR\` for every process: \`$STATE\`"
    echo "Installations: image-only \`${INST_D:-none}\`, Git multi-repository \`${INST_G:-none}\`"
    echo "Ace PATH (no Node): \`$SAFE_PATH\` — node/npm/npx unreachable (checked before the run)."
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
    echo "## Criteria"
    echo
    echo "| Id | Result | Criterion | Assertions |"
    echo "|----|--------|-----------|------------|"
    criterion_row C1 "Different-name race: two processes, one registry, both records, unique ports and namespaces"
    criterion_row C2 "Same-name race: one reserves, the other workspace_exists/operation_busy, intact JSON, no duplicate ownership"
    criterion_row C3 "Volume held by a container: cleanup_incomplete, record retained, retry succeeds"
    criterion_row C4 "Creator killed after reservation: recover describes, rollback and resume reconcile"
    criterion_row C5 "Creator killed after worktree creation: recover describes, rollback and resume reconcile"
    criterion_row C6 "Killed after Docker resource creation before journal completion: describe, rollback and resume"
    criterion_row C7 "Foreign resources preserved; no unreconciled reservation; no leftovers; no global cleanup"
    echo
    echo "## Assertions"
    echo
    echo "| # | Criterion | Result | Assertion | Detail |"
    echo "|---|-----------|--------|-----------|--------|"
    _i=0
    while IFS='	' read -r _c _name _res _detail; do
      _i=$((_i + 1))
      printf '| %s | %s | %s | %s | %s |\n' "$_i" "$_c" "$_res" "$_name" "$(printf '%s' "$_detail" | tr '|\n' '/ ' | cut -c1-300)"
    done < "$RESULTS"
    echo
    echo "## Commands and real exit codes"
    echo
    echo '```'
    cat "$COMMANDS"
    echo '```'
    echo
    echo "## Related prior evidence"
    echo
    echo "\`evidence/p5-verification-20260928/recover/report.md\` records earlier live SIGKILL probes (Git/Docker shims, exit 137, pre/post inventories in its \`raw/\`). This run re-executes those windows itself; nothing here is inferred from that report or from unit tests."
    echo
    echo "Raw logs: \`harness.log\`, \`docker-inventory.txt\`, \`assertions.tsv\`, \`commands.log\`, \`raw/\` (every command's stdout and stderr, shim logs, final registry)."
  } > "$EVIDENCE/report.md"
  # A copy at the fixed path lets the runner find the latest run's report; it is always a real run.
  cp -f "$EVIDENCE/report.md" "$ACE_ROOT/evidence/p6/acceptance/process-recovery/report.md" 2>/dev/null
}

trap finish EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

log "run $RUN_ID root=$RUN_ROOT"
inventory "before run"

# ═══ Setup: disposable Git repositories (never the checked-in fixture), foreign objects ═══════
cp -R "$FIXTURE_G/." "$PRIMARY/" || pre "cannot copy the fixture"
for _r in backend frontend definition; do
  git -C "$PRIMARY/$_r" init -q -b main >> "$LOG" 2>&1 || pre "git init $_r failed"
  git -C "$PRIMARY/$_r" add -A >> "$LOG" 2>&1 || pre "git add $_r failed"
  git -C "$PRIMARY/$_r" -c user.name=ace-p6 -c user.email=ace-p6@example.invalid commit -q -m fixture \
    >> "$LOG" 2>&1 || pre "git commit $_r failed"
done
FOREIGN_C="$(docker run -d --name "ace-p6c-foreign-$SUFFIX" --label "ace-p6-foreign=$RUN_ID" "$BUSYBOX" sleep 3600)" \
  || pre "cannot create the foreign container"
FOREIGN_V="ace-p6c-foreign-vol-$SUFFIX"
docker volume create --label "ace-p6-foreign=$RUN_ID" "$FOREIGN_V" >/dev/null || pre "cannot create the foreign volume"
FOREIGN_BEFORE="$(foreign_snapshot)"
log "foreign before: $FOREIGN_BEFORE"

run_ace register-d - project register "$FIXTURE_D/ace.yaml" --json
INST_D="$(json '.result.data.installationId // empty')"
check "register image-only: exit code" 0 "$RC"
[ -n "$INST_D" ] || { record "register image-only: installationId" FAIL missing; exit 1; }
run_ace register-g - project register "$PRIMARY/definition/ace.yaml" --json
INST_G="$(json '.result.data.installationId // empty')"
check "register git: exit code" 0 "$RC"
[ -n "$INST_G" ] || { record "register git: installationId" FAIL missing; exit 1; }
check_ne "the two installation ids differ" "$INST_D" "$INST_G"

# ═══ C1: different-name race ═════════════════════════════════════════════════════════════════
CRIT=C1
_round=1
while [ "$_round" -le "$ROUNDS" ]; do
  _na="dn${_round}a"; _nb="dn${_round}b"
  race "c1-$_round-a" "c1-$_round-b" "$DIR_D" \
    workspace create "$_na" --root "$WS_ROOT/$_na" --json -- \
    workspace create "$_nb" --root "$WS_ROOT/$_nb" --json
  check "c1 round $_round: process A exit code" 0 "$RC_A"
  check "c1 round $_round: process B exit code" 0 "$RC_B"
  check "c1 round $_round: A result.success" true "$(jq -r '.result.success' "$OUT_A" 2>/dev/null)"
  check "c1 round $_round: B result.success" true "$(jq -r '.result.success' "$OUT_B" 2>/dev/null)"
  _sa="$(t_start "$ERR_A")"; _sb="$(t_start "$ERR_B")"; _ea="$(t_end "$ERR_A")"; _eb="$(t_end "$ERR_B")"
  _late="$_sa"; before "$_sa" "$_sb" && _late="$_sb"
  _early="$_ea"; before "$_eb" "$_ea" && _early="$_eb"
  if before "$_late" "$_early"; then
    record "c1 round $_round: process lifetimes overlapped (both started before either ended)" PASS "starts $_sa $_sb, ends $_ea $_eb"
  else
    record "c1 round $_round: process lifetimes overlapped (both started before either ended)" FAIL "starts $_sa $_sb, ends $_ea $_eb"
  fi
  check "c1 round $_round: registry.json is valid JSON" valid "$(registry_valid)"
  check "c1 round $_round: exactly one record named $_na" 1 "$(ws_count "$_na")"
  check "c1 round $_round: exactly one record named $_nb" 1 "$(ws_count "$_nb")"
  _ia="$(ws_id_of "$_na")"; _ib="$(ws_id_of "$_nb")"
  check_ne "c1 round $_round: workspace ids differ" "$_ia" "$_ib"
  check_ne "c1 round $_round: Compose project namespaces differ" "$(reg_ws_field "$_na" composeProject)" "$(reg_ws_field "$_nb" composeProject)"
  check "c1 round $_round: A's record id equals the id A printed" "$_ia" "$(jq -r '.result.data.id' "$OUT_A")"
  check "c1 round $_round: B's record id equals the id B printed" "$_ib" "$(jq -r '.result.data.id' "$OUT_B")"
  _pa="$(res_ports "$_ia")"; _pb="$(res_ports "$_ib")"
  check_ne "c1 round $_round: reserved host ports differ" "$_pa" "$_pb"
  check "c1 round $_round: no host port is reserved twice in the registry" 0 "$(dup_ports)"
  check "c1 round $_round: no orphan reservation" 0 "$(orphan_reservations)"
  check "c1 round $_round: both workspaces ready with no active operation" "ready null ready null" \
    "$(ws_state "$_na") $(ws_active "$_na") $(ws_state "$_nb") $(ws_active "$_nb")"
  _round=$((_round + 1))
done

# ═══ C2: same-name race ══════════════════════════════════════════════════════════════════════
CRIT=C2
_round=1
while [ "$_round" -le "$ROUNDS" ]; do
  _n="sn${_round}"
  race "c2-$_round-a" "c2-$_round-b" "$DIR_D" \
    workspace create "$_n" --root "$WS_ROOT/$_n-a" --json -- \
    workspace create "$_n" --root "$WS_ROOT/$_n-b" --json
  _ja="$(jq -r '.result.success' "$OUT_A" 2>/dev/null)"; _jb="$(jq -r '.result.success' "$OUT_B" 2>/dev/null)"
  check "c2 round $_round: both stdout documents parse as JSON with a boolean success" "boolean boolean" \
    "$(jq -r '.result.success | type' "$OUT_A" 2>/dev/null) $(jq -r '.result.success | type' "$OUT_B" 2>/dev/null)"
  _wins=0; [ "$_ja" = true ] && _wins=$((_wins + 1)); [ "$_jb" = true ] && _wins=$((_wins + 1))
  check "c2 round $_round: exactly one process succeeded" 1 "$_wins"
  _sa="$(t_start "$ERR_A")"; _sb="$(t_start "$ERR_B")"; _ea="$(t_end "$ERR_A")"; _eb="$(t_end "$ERR_B")"
  _late="$_sa"; before "$_sa" "$_sb" && _late="$_sb"
  _early="$_ea"; before "$_eb" "$_ea" && _early="$_eb"
  if before "$_late" "$_early"; then
    record "c2 round $_round: process lifetimes overlapped" PASS "starts $_sa $_sb, ends $_ea $_eb"
  else
    record "c2 round $_round: process lifetimes overlapped" FAIL "starts $_sa $_sb, ends $_ea $_eb"
  fi
  if [ "$_ja" = true ]; then
    _win=a; _wroot="$WS_ROOT/$_n-a"; _lroot="$WS_ROOT/$_n-b"; _wout="$OUT_A"; _lout="$OUT_B"; _lrc="$RC_B"; _wrc="$RC_A"
  else
    _win=b; _wroot="$WS_ROOT/$_n-b"; _lroot="$WS_ROOT/$_n-a"; _wout="$OUT_B"; _lout="$OUT_A"; _lrc="$RC_A"; _wrc="$RC_B"
  fi
  check "c2 round $_round: winner ($_win) exit code" 0 "$_wrc"
  check_in "c2 round $_round: loser error id" "$(jq -r '.result.errors[0]' "$_lout" 2>/dev/null)" workspace_exists operation_busy
  check_ne "c2 round $_round: loser exit code is nonzero" "$_lrc" 0
  check "c2 round $_round: registry.json is valid JSON" valid "$(registry_valid)"
  check "c2 round $_round: exactly one record named $_n" 1 "$(ws_count "$_n")"
  _wid="$(ws_id_of "$_n")"
  check "c2 round $_round: the record belongs to the winner" "$(jq -r '.result.data.id' "$_wout")" "$_wid"
  check "c2 round $_round: the record's root is the winner's root" "$_wroot" "$(reg_ws_field "$_n" root)"
  check "c2 round $_round: winner root exists, loser root does not" "yes no" \
    "$( [ -e "$_wroot" ] && echo yes || echo no ) $( [ -e "$_lroot" ] && echo yes || echo no )"
  check "c2 round $_round: reservations belong only to registered workspaces" 0 "$(orphan_reservations)"
  check "c2 round $_round: no host port is reserved twice" 0 "$(dup_ports)"
  _round=$((_round + 1))
done

# ═══ C3: a container holding the workspace volume ════════════════════════════════════════════
CRIT=C3
run_ace c3-create "$DIR_D" workspace create vh --root "$WS_ROOT/vh" --json
check "c3 create: exit code" 0 "$RC"
VH_ID="$(json '.result.data.id // empty')"
run_ace c3-up "$DIR_D" stack up -w vh --json
check "c3 up: exit code" 0 "$RC"
VH_VOL="$(dk_ids volume "$INST_D" "$VH_ID")"
check "c3: the workspace owns exactly one labelled volume" 1 "$(count "$VH_VOL")"
HOLDER="$(docker run -d --name "ace-p6c-holder-$SUFFIX" --label "ace-p6-foreign=$RUN_ID" -v "$VH_VOL:/held" "$BUSYBOX" sleep 3600)"
check "c3: holder container started and mounts the fixture volume" "$VH_VOL /held true" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}} {{.State.Running}}' "$HOLDER" | sed 's/  */ /')"
run_ace c3-remove-blocked "$DIR_D" workspace remove vh --delete-data --yes --json
check_ne "c3 remove while held: exit code is nonzero" "$RC" 0
check "c3 remove while held: error" cleanup_incomplete "$(json '.result.errors[0]')"
check "c3 remove while held: workspace record retained" 1 "$(ws_count vh)"
check "c3 remove while held: the volume still exists" "$VH_VOL" "$(dk_ids volume "$INST_D" "$VH_ID")"
check "c3 remove while held: the holder is untouched and running" true \
  "$(docker inspect --format '{{.State.Running}}' "$HOLDER")"
log "c3 blocked-removal record state: $(ws_state vh) active=$(ws_active vh)"
docker rm -f "$HOLDER" >> "$LOG" 2>&1 # exact id of the container this step created
HOLDER=""
run_ace c3-remove-retry "$DIR_D" workspace remove vh --delete-data --yes --json
check "c3 retry after the holder is gone: exit code" 0 "$RC"
check "c3 retry: result.success" true "$(json '.result.success')"
check "c3 retry: record gone" 0 "$(ws_count vh)"
check "c3 retry: nothing labelled for the workspace remains" "containers=0 networks=0 volumes=0" "$(dk_summary "$INST_D" "$VH_ID")"
check "c3 retry: its reservations are gone" 0 "$(res_count "$VH_ID")"

# ═══ C4 / C5: crashes in a Git workspace creation ════════════════════════════════════════════
# recover_window <criterion> <workspace> <rollback|resume> <killed-exit> — common observations
crash_git() { # crit name mode shim-mode glob worktrees-the-killed-creator-made
  CRIT="$1"; _n="$2"; _mode="$3"
  make_shim "$_n" git "$4" "$5"
  RUN_PATH="$SHIM_PATH"
  run_ace "$_n-create-killed" "$DIR_G" workspace create "$_n" --root "$WS_ROOT/$_n" --services server,web --json
  RUN_PATH=""
  check "$_n: creator was killed by the injected SIGKILL (exit 137)" 137 "$RC"
  check "$_n: the shim recorded the kill" 1 "$(grep -c '^KILL' "$SHIM_LOG")"
  _id="$(ws_id_of "$_n")"
  check "$_n: registry keeps the record in state creating with an active operation" "creating 1" \
    "$(ws_state "$_n") $( [ "$(ws_active "$_n")" != null ] && echo 1 || echo 0 )"
  check_ne "$_n: ports are reserved for the killed creation" "$(res_count "$_id")" 0
  log "$_n reservations before recover: ports $(res_ports "$_id")"
  _lock_pid="$(cat "$STATE"/locks/*/owner.json 2>/dev/null | jq -r '.pid' 2>/dev/null | head -1)"
  log "$_n lock owner pid: ${_lock_pid:-none}"
  if [ -n "$_lock_pid" ]; then
    check "$_n: the recorded lock owner (the killed Ace) is dead" dead "$(kill -0 "$_lock_pid" 2>/dev/null && echo alive || echo dead)"
  fi
  run_ace "$_n-describe" "$DIR_G" recover --workspace "$_n" --json
  check "$_n recover (describe): exit code" 0 "$RC"
  check "$_n recover (describe): workspaceState" creating "$(json '.result.data.workspaceState')"
  check "$_n recover (describe): the interrupted worktree_add step is listed" yes \
    "$( [ "$(jq -r '[.result.data.steps[] | select(.step == "worktree_add")] | length' "$OUT")" -gt 0 ] && echo yes || echo no )"
  cp "$OUT" "$WORK/$_n-describe.json"
  _wt_backend="$WS_ROOT/$_n/backend"; _wt_def="$WS_ROOT/$_n/definition"
  case "$_mode" in
    rollback)
      run_ace "$_n-rollback" "$DIR_G" recover --workspace "$_n" --rollback --json
      check "$_n recover --rollback: exit code" 0 "$RC"
      check "$_n recover --rollback: result.success" true "$(json '.result.success')"
      check "$_n recover --rollback: workspaceState" unregistered "$(json '.result.data.workspaceState')"
      check "$_n rollback: record is gone from the registry" 0 "$(ws_count "$_n")"
      check "$_n rollback: no reservation left for it" 0 "$(res_count "$_id")"
      check "$_n rollback: workspace root removed" no "$( [ -e "$WS_ROOT/$_n" ] && echo yes || echo no )"
      ;;
    resume)
      # A killed creation cannot be finished by resume (design 14.3 / 16: partial state is kept for
      # inspection): resume reconciles what exists into the registry, leaves the workspace failed
      # with its crashed operation and reservations retained, and reports cleanup_incomplete.
      _crashed_op="$(ws_active "$_n")"
      run_ace "$_n-resume" "$DIR_G" recover --workspace "$_n" --resume --json
      check "$_n recover --resume: exit code (cleanup_incomplete is exit 6)" 6 "$RC"
      check "$_n recover --resume: error" cleanup_incomplete "$(json '.result.errors[0]')"
      check "$_n resume: registered once, state failed (partial state retained)" "1 failed" "$(ws_count "$_n") $(ws_state "$_n")"
      check "$_n resume: the crashed operation stays active for a later resume or rollback" "$_crashed_op" "$(ws_active "$_n")"
      check "$_n resume: reservations retained" "$(res_count "$_id")" "$(res_count "$_id")"
      check_ne "$_n resume: reservations retained (count above zero)" "$(res_count "$_id")" 0
      check "$_n resume: registry reconciled the worktrees the killed creator made" "$6" \
        "$(jq -r --arg n "$_n" '[.workspaces[] | select(.name == $n) | .resources[] | select(.kind == "worktree")] | length' "$REGISTRY")"
      run_ace "$_n-remove" "$DIR_G" workspace remove "$_n" --delete-data --yes --discard-source --json
      check "$_n remove after resume: exit code" 0 "$RC"
      check "$_n remove after resume: record gone" 0 "$(ws_count "$_n")"
      check "$_n remove after resume: no reservation left for it" 0 "$(res_count "$_id")"
      check "$_n remove after resume: workspace root removed" no "$( [ -e "$WS_ROOT/$_n" ] && echo yes || echo no )"
      ;;
  esac
  check "$_n $_mode: registry.json still valid" valid "$(registry_valid)"
  check "$_n $_mode: foreign objects unchanged" "$FOREIGN_BEFORE" "$(foreign_snapshot)"
  # Git observations, from the primary repositories themselves.
  for _r in backend frontend definition; do
    log "$_n $_mode: $_r worktrees: $(git -C "$PRIMARY/$_r" worktree list --porcelain | sed -n 's/^worktree //p' | tr '\n' ' ')"
  done
}

worktrees_of() { git -C "$PRIMARY/$1" worktree list --porcelain | sed -n 's/^worktree //p' | grep -cFx "$2"; }

# Reservation window: killed just before the first worktree is added — ports and record are
# reserved, no worktree exists yet.
crash_git C4 gr1 rollback before "*\"worktree add\"*\"$WS_ROOT/gr1/\"*" 0
check "gr1: no worktree of the killed operation exists in any primary repository" 0 \
  "$(( $(worktrees_of backend "$WS_ROOT/gr1/backend") + $(worktrees_of definition "$WS_ROOT/gr1/definition") ))"
crash_git C4 gr2 resume before "*\"worktree add\"*\"$WS_ROOT/gr2/\"*" 0

# Worktree window: killed right after the first worktree (backend) exists, before the definition's.
crash_git C5 gw1 rollback before "*\"worktree add\"*\"$WS_ROOT/gw1/definition \"*" 1
check "gw1: the backend worktree of the killed operation is gone after rollback" 0 "$(worktrees_of backend "$WS_ROOT/gw1/backend")"
crash_git C5 gw2 resume before "*\"worktree add\"*\"$WS_ROOT/gw2/definition \"*" 1
check "gw2: after resume-then-remove neither worktree is registered in Git any more" "0 0" "$(worktrees_of backend "$WS_ROOT/gw2/backend") $(worktrees_of definition "$WS_ROOT/gw2/definition")"

# ═══ C6: `stack up` killed after the Docker resources exist, before the journal completed ════
crash_docker() { # name mode
  CRIT=C6; _n="$1"; _mode="$2"
  run_ace "$_n-create" "$DIR_D" workspace create "$_n" --root "$WS_ROOT/$_n" --json
  check "$_n create: exit code" 0 "$RC"
  _id="$(ws_id_of "$_n")"
  make_shim "$_n" docker after "*compose*\" up \"*"
  RUN_PATH="$SHIM_PATH"
  run_ace "$_n-up-killed" "$DIR_D" stack up -w "$_n" --json
  RUN_PATH=""
  check "$_n: stack up was killed by the injected SIGKILL (exit 137)" 137 "$RC"
  check "$_n: the shim ran the real compose up and then killed Ace" 1 "$(grep -c '^KILL(after, rc=0)' "$SHIM_LOG")"
  _boxes="$(dk_ids container "$INST_D" "$_id")"
  check_ne "$_n: labelled containers exist although the journal never completed" "$(count "$_boxes")" 0
  _box_before="$(for _c in $_boxes; do docker inspect --format '{{.Id}} {{.State.Status}}' "$_c"; done | sort)"
  log "$_n Docker after kill: $(dk_summary "$INST_D" "$_id")"
  check "$_n: registry keeps an active operation" 1 "$( [ "$(ws_active "$_n")" != null ] && echo 1 || echo 0 )"
  run_ace "$_n-describe" "$DIR_D" recover --workspace "$_n" --json
  check "$_n recover (describe): exit code" 0 "$RC"
  check "$_n recover (describe): the interrupted start step is listed" yes \
    "$( [ "$(jq -r '[.result.data.steps[] | select(.step == "start")] | length' "$OUT")" -gt 0 ] && echo yes || echo no )"
  check "$_n recover (describe): the started containers are observed present" yes \
    "$( [ "$(jq -r '[.result.data.steps[] | select(.step == "start" and .observed == "present")] | length' "$OUT")" -gt 0 ] && echo yes || echo no )"
  case "$_mode" in
    resume)
      run_ace "$_n-resume" "$DIR_D" recover --workspace "$_n" --resume --json
      check "$_n recover --resume: exit code" 0 "$RC"
      check "$_n recover --resume: result.success" true "$(json '.result.success')"
      check "$_n resume: no active operation, state ready" "null ready" "$(ws_active "$_n") $(ws_state "$_n")"
      check "$_n resume: the same containers are kept (ids and status)" "$_box_before" \
        "$(for _c in $(dk_ids container "$INST_D" "$_id"); do docker inspect --format '{{.Id}} {{.State.Status}}' "$_c"; done | sort)"
      ;;
    rollback)
      run_ace "$_n-rollback" "$DIR_D" recover --workspace "$_n" --rollback --allow-destructive --json
      check "$_n recover --rollback: exit code" 0 "$RC"
      check "$_n recover --rollback: result.success" true "$(json '.result.success')"
      check "$_n rollback: no container of the killed operation remains" 0 "$(count "$(dk_ids container "$INST_D" "$_id")")"
      check "$_n rollback: no network of the killed operation remains" 0 "$(count "$(dk_ids network "$INST_D" "$_id")")"
      check "$_n rollback: no active operation" null "$(ws_active "$_n")"
      ;;
  esac
  check "$_n $_mode: registry.json still valid" valid "$(registry_valid)"
  check "$_n $_mode: foreign objects unchanged" "$FOREIGN_BEFORE" "$(foreign_snapshot)"
  check "$_n $_mode: other workspaces' containers untouched (dn1a still ready)" ready "$(ws_state dn1a)"
}

crash_docker gd1 resume
crash_docker gd2 rollback

CRIT=C7
check "no reservation points at an unknown workspace before cleanup" 0 "$(orphan_reservations)"
inventory "before final cleanup"
FINISHED=2
exit 0
