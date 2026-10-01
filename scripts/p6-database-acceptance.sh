#!/bin/sh
# p6-database-acceptance.sh — design §21.5 database fixture acceptance harness.
#
# Runs the §21.5 sequence against fixtures/deno-drizzle: two separate Postgres services
# (development + test), a Node/Drizzle migrator service, Deno application and tests.
# Writes an exact sentinel row into development through normal operation; runs
# `ace migrate`, `ace db:generate`, and `ace test`; proves schema generation lands in
# the source worktree, migrations affect the selected DB, test setup/cleanup touches only
# the test DB, and the development sentinel survives. No mocking of the database.
#
# Usage:  scripts/p6-database-acceptance.sh [fixture_dir]
#
# Exit codes: 0 every assertion and the cleanup passed; 1 an assertion or the cleanup
#             failed; 3 unmet precondition. The verdict in report.md is PASS only with exit 0.
# Environment: P6_EVIDENCE_DIR overrides the evidence directory (default:
#   evidence/p6/acceptance/database/<run id>), P6_CMD_LIMIT the per-command seconds (300).

ACE_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
FIXTURE="${1:-$ACE_ROOT/fixtures/deno-drizzle}"

pre() { printf 'FATAL: %s\n' "$1" >&2; exit 3; }

[ -d "$FIXTURE" ] || pre "fixture directory '$FIXTURE' not found"
[ -f "$FIXTURE/ace.yaml" ] || pre "$FIXTURE/ace.yaml not found"
[ -f "$FIXTURE/compose.yaml" ] || pre "$FIXTURE/compose.yaml not found"
for _tool in deno docker jq mktemp; do
  command -v "$_tool" >/dev/null 2>&1 || pre "required tool '$_tool' not found in PATH"
done
docker info >/dev/null 2>&1 || pre "docker daemon is not reachable"

FIXTURE="$(cd "$FIXTURE" && pwd)"
CMD_LIMIT="${P6_CMD_LIMIT:-300}"
BASE=/private/tmp/ace-tests
mkdir -p "$BASE" || pre "cannot create $BASE"

# ── Unique disposable root; removed only after every workspace was removed through Ace ────────
RUN_ROOT="$(mktemp -d "$BASE/p6-db.XXXXXX")" || pre "mktemp failed"
RUN_ID="p6-$(date +%Y%m%d-%H%M%S)-$(basename "$RUN_ROOT" | sed 's/^p6-db\.//')"
STATE="$RUN_ROOT/state"
WS_ROOT="$RUN_ROOT/workspaces"
WORK="$RUN_ROOT/work"
PRIMARY="$RUN_ROOT/primary"
mkdir -p "$STATE" "$WS_ROOT" "$WORK" "$PRIMARY" "$RUN_ROOT/bin"

EVIDENCE="${P6_EVIDENCE_DIR:-$ACE_ROOT/evidence/p6/acceptance/database/$RUN_ID}"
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

# ── Disposable Git repository from the fixture (single application repo at path .) ─────────
cp -R "$FIXTURE/." "$PRIMARY/" || pre "cannot copy the fixture"
git -C "$PRIMARY" init -q -b main >> "$LOG" 2>&1 || pre "git init failed"
git -C "$PRIMARY" add -A >> "$LOG" 2>&1 || pre "git add failed"
git -C "$PRIMARY" -c user.name=ace-p6 -c user.email=ace-p6@example.invalid commit -q -m "fixture" \
  >> "$LOG" 2>&1 || pre "git commit failed"

# ── State ────────────────────────────────────────────────────────────────────────────────────
FAILURES=0
CLEANUP_FAILED=0
LEFTOVERS=0
FINISHED=0
INST_ID=""
WS_ID=""
DB_VOL_NAME=""
TEST_DB_VOL_NAME=""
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
run_ace() { # step ace args...
  _step="$1"; shift
  OUT="$WORK/$_step.out"; ERR="$WORK/$_step.err"
  printf 'ace %s\n' "$*" >> "$COMMANDS"
  ( cd "$PRIMARY" && exec env PATH="$SAFE_PATH" ACE_STATE_DIR="$STATE" ACE_WRITE_ROOTS="$WS_ROOT:$PRIMARY/.git" "$ACE_ROOT/bin/ace" "$@" > "$OUT" 2> "$ERR" ) &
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
  log "--- $_step exit=$RC ---"
  log "stdout: $(cat "$OUT")"
  log "stderr: $(cat "$ERR")"
}

json() { tail -1 "$OUT" | jq -r "$1" 2>/dev/null; } # query the last command's stdout JSON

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

# ── Workspace helpers ────────────────────────────────────────────────────────────────────────
create_ws() { # step name
  run_ace "$1" workspace create "$2" --root "$(echo "$WS_ROOT")/$2" --json
  check "$1: exit code" 0 "$RC"
  WS_ID="$(json '.result.data.id // empty')"
  [ "$RC" = 0 ] && [ -n "$WS_ID" ] || { record "create_ws: workspace created" FAIL "exit=$RC id='$WS_ID'"; return 1; }
}

up_ws() { # step name
  run_ace "$1" stack up -w "$2" --json
  check "$1: exit code" 0 "$RC"
  check "$1: result.success" true "$(json '.result.success')"
}

task_ok() { # step name task — expects exit 0 and result.success
  run_ace "$1" task "$3" -w "$2" --json
  check "$1: exit code" 0 "$RC"
  check "$1: result.success" true "$(json '.result.success')"
}

# ── SQL observation helpers ───────────────────────────────────────────────────────────────────
sql_query() { # step db-container sql — returns stdout (tuple-only)
  _step="$1"; _ctr="$2"; shift 2
  OUT="$WORK/$_step.sql.out"
  docker exec "$_ctr" psql -U ace -d app_development -t -c "$*" > "$OUT" 2>&1
  RC=$?
  cat "$OUT"
}

sql_query_test() { # step test-db-container sql — returns stdout (tuple-only)
  _step="$1"; _ctr="$2"; shift 2
  OUT="$WORK/$_step.sql.out"
  docker exec "$_ctr" psql -U ace -d app_test -t -c "$*" > "$OUT" 2>&1
  RC=$?
  cat "$OUT"
}

# ── Final removal: cleanup is the only place data is deleted; state stays until it is done ───
remove_recorded() { # tries to remove every created workspace
  run_ace "cleanup-remove" workspace remove "$WS_NAME" --delete-data --discard-source --yes --json
  if [ "$RC" = 0 ] && [ "$(json '.result.success')" = true ]; then
    record "cleanup: remove workspace $WS_NAME" PASS "exit 0"
  else
    CLEANUP_FAILED=1
    record "cleanup: remove workspace $WS_NAME" FAIL "exit $RC: $(cat "$OUT")"
  fi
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
  # Leftover check by exact installation labels, for the single installation.
  LEFTOVERS=0
  for _k in container volume network; do
    _left="$(dk_ids "$_k" "$INST_ID")"
    _c="$(count "$_left")"
    LEFTOVERS=$((LEFTOVERS + _c))
    check "cleanup: no $_k left for installation $INST_ID" 0 "$_c"
  done
  inventory "after cleanup"
  cp -R "$WORK" "$EVIDENCE/raw" 2>/dev/null
  _keep=""
  if [ "$CLEANUP_FAILED" != 0 ] || [ "$LEFTOVERS" != 0 ]; then
    _keep="retained"
  else
    # Only after every workspace was removed through Ace and nothing is left in Docker.
    case "$RUN_ROOT" in
      "$BASE"/p6-db.*)
        rm -rf "$RUN_ROOT" ;;
    esac
  fi
  write_report "$_keep"
  # The newest run's report is also published next to the run directories as the current verdict.
  if [ -z "${P6_EVIDENCE_DIR:-}" ]; then
    cp "$EVIDENCE/report.md" "$ACE_ROOT/evidence/p6/acceptance/database/report.md"
  fi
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
    echo "# P6 database fixture acceptance — design §21.5"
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
    echo "## Installation"
    echo
    echo "- Installation: \`$INST_ID\`"
    echo "- Workspace: \`$WS_NAME\` (id=$WS_ID)"
    echo "- Development volume: \`$DB_VOL_NAME\`"
    echo "- Test volume: \`$TEST_DB_VOL_NAME\`"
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

# ═══ §21.5: Database fixture acceptance ════════════════════════════════════════════════════

# Step 1: Register the fixture (from disposable primary checkout)
run_ace "register" project register "$PRIMARY/ace.yaml" --json
INST_ID="$(json '.result.data.installationId // empty')"
check "register: exit code" 0 "$RC"
[ -n "$INST_ID" ] || { record "register: installationId" FAIL "missing"; exit 1; }
PROJECT_ID="$(jq -r '.result.data.projectId // empty' "$WORK/register.out")"
check "register: projectId present" nonempty "$( [ -n "$PROJECT_ID" ] && echo nonempty || echo empty )"

# Step 2: Create workspace
WS_NAME="db-test"
create_ws "create-workspace" "$WS_NAME"
check "workspace id is non-empty" nonempty "$( [ -n "$WS_ID" ] && echo nonempty || echo empty )"

# Step 3: Bring up the stack (defaults = [app], which starts app + db services)
up_ws "stack-up" "$WS_NAME"

# Step 4a: Verify db and app services exist (these are in defaults)
DB_CONTAINER="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_ID" --filter label=dev.ace.workspace="$WS_ID" --filter label=com.docker.compose.service=db | head -1)"
APP_CONTAINER="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_ID" --filter label=dev.ace.workspace="$WS_ID" --filter label=com.docker.compose.service=app | head -1)"

check "db service exists" nonempty "$( [ -n "$DB_CONTAINER" ] && echo nonempty || echo empty )"
check "app service exists" nonempty "$( [ -n "$APP_CONTAINER" ] && echo nonempty || echo empty )"

# Verify development volume exists (created by db service)
DB_VOL_NAME="$(dk_names volume "$INST_ID" "$WS_ID" | grep -i database | grep -v test-database | head -1)"
check "development volume exists" nonempty "$( [ -n "$DB_VOL_NAME" ] && echo nonempty || echo empty )"
check "development volume label: installation" "$INST_ID" "$(docker volume inspect --format '{{index .Labels "dev.ace.installation"}}' "$DB_VOL_NAME" 2>/dev/null)"
check "development volume label: workspace" "$WS_ID" "$(docker volume inspect --format '{{index .Labels "dev.ace.workspace"}}' "$DB_VOL_NAME" 2>/dev/null)"

# Step 5: Run `ace migrate` (startup task — already ran during stack up, but run it explicitly)
task_ok "ace-migrate" "$WS_NAME" migrate

# Step 6: Write the sentinel row into development through the normal fixture task (seed)
task_ok "ace-seed" "$WS_NAME" seed

# Step 7: The exact sentinel is in the development database (double quotes: $SENTINEL must expand)
SENTINEL="ace-development-sentinel"
dev_count() { sql_query "$1" "$DB_CONTAINER" "SELECT count(*) FROM notes WHERE body = '$SENTINEL'" | tr -d ' \n'; }
check "sentinel '$SENTINEL' exists in development DB" 1 "$(dev_count check-sentinel)"
check "development DB name" app_development "$(sql_query dev-dbname "$DB_CONTAINER" 'SELECT current_database()' | tr -d ' \n')"

# Step 8: Change the schema inside the workspace worktree only, then run `ace db:generate`
WT="$WS_ROOT/$WS_NAME"
[ -f "$WT/schema.ts" ] || WT="$(dirname "$(find "$WS_ROOT/$WS_NAME" -name schema.ts -not -path '*/node_modules/*' | head -1)")"
check "workspace worktree holds schema.ts" true "$( [ -f "$WT/schema.ts" ] && echo true || echo false )"
ls "$WT/drizzle" > "$WORK/drizzle-before.txt" 2>&1
sed -i.bak 's/body: text("body").notNull().unique(),/body: text("body").notNull().unique(),\n  title: text("title"),/' "$WT/schema.ts" && rm -f "$WT/schema.ts.bak"
check "schema.ts edited in the worktree" 1 "$(grep -c 'title: text("title")' "$WT/schema.ts")"
check "primary checkout schema.ts not edited" 0 "$(grep -c 'title:' "$PRIMARY/schema.ts")"

task_ok "ace-db-generate" "$WS_NAME" db:generate
ls "$WT/drizzle" > "$WORK/drizzle-after.txt" 2>&1
GEN_SQL="$(ls "$WT"/drizzle/0001_*.sql 2>/dev/null | head -1)"
check "db:generate wrote drizzle/0001_*.sql in the worktree" nonempty "$( [ -n "$GEN_SQL" ] && echo nonempty || echo empty )"
[ -n "$GEN_SQL" ] && cp "$GEN_SQL" "$WORK/generated-0001.sql"
check "generated SQL adds the title column" 'ALTER TABLE "notes" ADD COLUMN "title" text;' "$( [ -n "$GEN_SQL" ] && tr -d '\r' < "$GEN_SQL" | grep -F 'ALTER TABLE' | sed 's/[[:space:]]*$//' )"
check "generated snapshot 0001 in the worktree" 1 "$(ls "$WT"/drizzle/meta/0001_snapshot.json 2>/dev/null | wc -l | tr -d ' ')"
git -C "$WT" status --porcelain > "$WORK/worktree-status.txt" 2>&1
check "worktree changes are exactly schema.ts + generated migration" \
  "?? drizzle/0001_$(basename "$GEN_SQL" | sed 's/^0001_//')|?? drizzle/meta/0001_snapshot.json|M drizzle/meta/_journal.json|M schema.ts" \
  "$(sed 's/^ *//' "$WORK/worktree-status.txt" | sort | tr '\n' '|' | sed 's/|$//')"
check "primary checkout stays clean" "" "$(git -C "$PRIMARY" status --porcelain)"

# Step 9: `ace migrate` applies the generated migration to the development database
task_ok "ace-migrate-2" "$WS_NAME" migrate
check "title column exists in development DB" 1 "$(sql_query dev-title "$DB_CONTAINER" "SELECT count(*) FROM information_schema.columns WHERE table_name='notes' AND column_name='title'" | tr -d ' \n')"
check "development DB has 2 applied migrations" 2 "$(sql_query dev-migs "$DB_CONTAINER" 'SELECT count(*) FROM drizzle.__drizzle_migrations' | tr -d ' \n')"
check "development sentinel survives migrate" 1 "$(dev_count check-sentinel-migrate)"

# Step 10: `ace test` (starts test + test-db, uses the separate test-database volume)
task_ok "ace-test" "$WS_NAME" test

TEST_DB_CONTAINER="$(docker ps -a -q --no-trunc --filter label=dev.ace.installation="$INST_ID" --filter label=dev.ace.workspace="$WS_ID" --filter label=com.docker.compose.service=test-db | head -1)"
check "test-db service exists (after test task)" nonempty "$( [ -n "$TEST_DB_CONTAINER" ] && echo nonempty || echo empty )"
[ -n "$TEST_DB_CONTAINER" ] || exit 1

TEST_DB_VOL_NAME="$(dk_names volume "$INST_ID" "$WS_ID" | grep -i test-database | head -1)"
check "test volume exists" nonempty "$( [ -n "$TEST_DB_VOL_NAME" ] && echo nonempty || echo empty )"
check_ne "development and test volumes differ" "$DB_VOL_NAME" "$TEST_DB_VOL_NAME"
check "test volume label: installation" "$INST_ID" "$(docker volume inspect --format '{{index .Labels "dev.ace.installation"}}' "$TEST_DB_VOL_NAME" 2>/dev/null)"
check "test volume label: workspace" "$WS_ID" "$(docker volume inspect --format '{{index .Labels "dev.ace.workspace"}}' "$TEST_DB_VOL_NAME" 2>/dev/null)"

# Step 11: development is untouched by the test task; test cleanup stayed in the test DB
check "development sentinel survives test task" 1 "$(dev_count check-sentinel-after)"
check "development DB never received the test note" 0 "$(sql_query dev-testnote "$DB_CONTAINER" "SELECT count(*) FROM notes WHERE body = 'ace-test-note'" | tr -d ' \n')"
check "development notes: no rows deleted or inserted by tests (ins=1 sentinel, del=0)" "1|0" "$(sql_query dev-stat "$DB_CONTAINER" "SELECT n_tup_ins || '|' || n_tup_del FROM pg_stat_user_tables WHERE relname='notes'" | tr -d ' \n')"
check "test DB name" app_test "$(sql_query_test test-dbname "$TEST_DB_CONTAINER" 'SELECT current_database()' | tr -d ' \n')"
check "test DB does not contain the development sentinel" 0 "$(sql_query_test test-sentinel "$TEST_DB_CONTAINER" "SELECT count(*) FROM notes WHERE body = '$SENTINEL'" | tr -d ' \n')"
check "test DB was migrated with the generated column" 1 "$(sql_query_test test-title "$TEST_DB_CONTAINER" "SELECT count(*) FROM information_schema.columns WHERE table_name='notes' AND column_name='title'" | tr -d ' \n')"
# The test inserts one note then deletes it (its own cleanup); the row counters prove it ran here.
_stat=""
for _try in 1 2 3 4 5 6 7 8 9 10; do
  _stat="$(sql_query_test test-stat "$TEST_DB_CONTAINER" "SELECT n_tup_ins || '|' || n_tup_del FROM pg_stat_user_tables WHERE relname='notes'" | tr -d ' \n')"
  [ "$_stat" = "1|1" ] && break
  sleep 1
done
check "test DB notes: 1 insert and 1 delete (test note written and cleaned there)" "1|1" "$_stat"
check "test DB notes is empty after test cleanup" 0 "$(sql_query_test test-empty "$TEST_DB_CONTAINER" 'SELECT count(*) FROM notes' | tr -d ' \n')"

# Step 16: Verify Docker resources have exact labels
for _c in "$DB_CONTAINER" "$TEST_DB_CONTAINER"; do
  [ -n "$_c" ] || continue
  check "db container has managed label" true "$(label_of "$_c" dev.ace.managed)"
  check "db container has project label" "$PROJECT_ID" "$(label_of "$_c" dev.ace.project)"
  check "db container has installation label" "$INST_ID" "$(label_of "$_c" dev.ace.installation)"
  check "db container has workspace label" "$WS_ID" "$(label_of "$_c" dev.ace.workspace)"
done

# Step 15: Verify mount identities for volumes
check "development volume mounted in db container" "$DB_VOL_NAME /var/lib/postgresql/data" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}}' "$DB_CONTAINER" | grep database)"
check "test volume mounted in test-db container" "$TEST_DB_VOL_NAME /var/lib/postgresql/data" \
  "$(docker inspect --format '{{range .Mounts}}{{.Name}} {{.Destination}}{{end}}' "$TEST_DB_CONTAINER" | grep test-database)"

# Mark sequence complete
FINISHED=2
exit 0
