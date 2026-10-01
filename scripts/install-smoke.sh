#!/bin/sh
# Repeatable copied-checkout install smoke for the Ace source launcher.
# Usage: [ACE_DENO=/absolute/path/to/deno] scripts/install-smoke.sh
# Deno comes from ACE_DENO when set (absolute executable path), otherwise from PATH.
# Writes only under /private/tmp/ace-tests (or $SMOKE_PARENT if set).
# Prints "smoke <step>: exit <code> (expected <code>)" per step and exits non-zero on any mismatch.
set -eu

_here="$(cd "$(dirname "$0")/.." && pwd)"
# Safe parent for mktemp; configurable via SMOKE_PARENT, defaults to /private/tmp/ace-tests.
_smoke_parent="${SMOKE_PARENT:-/private/tmp/ace-tests}"

if [ -n "${ACE_DENO:-}" ]; then
  case "$ACE_DENO" in
    /*) ;;
    *) echo "smoke: ACE_DENO must be an absolute path (got '$ACE_DENO')" >&2; exit 2 ;;
  esac
  [ -f "$ACE_DENO" ] && [ -x "$ACE_DENO" ] || { echo "smoke: ACE_DENO '$ACE_DENO' is not an executable file" >&2; exit 127; }
  _deno="$ACE_DENO"
else
  _deno="$(command -v deno)" || { echo "smoke: deno not on PATH and ACE_DENO unset" >&2; exit 127; }
fi
_denodir="$(dirname "$_deno")"

# Ensure the smoke parent directory exists (create if missing, never delete preexisting content).
if [ ! -d "$_smoke_parent" ]; then
  mkdir -p "$_smoke_parent"
fi

# Create a unique disposable directory; never touch any preexisting fixed path.
_base="$(mktemp -d "$_smoke_parent/smoke.XXXXXX")"

# Cleanup: remove only the directory we created.
cleanup() { rm -rf "$_base"; }
trap cleanup EXIT INT TERM

_copy="$_base/copied checkout"
_state="$_base/state dir"
_bad="$_base/denied-root"
_out="$_base/out"
_failures=0

mkdir -p "$_copy" "$_state" "$_bad" "$_base/link-dir" "$_base/elsewhere"
for _item in bin src deno.json deno.lock; do cp -R "$_here/$_item" "$_copy/"; done
chmod 555 "$_bad"
ln -s "$_copy/bin/ace" "$_base/link-dir/ace"

# ── Link docker into a disposable tool directory (avoids exposing /usr/local/bin) ─
_tool_dir="$_base/tool-dir"
mkdir -p "$_tool_dir"
# Search common locations for docker; fail clearly if absent.
_docker=""
for _cand in /usr/local/bin/docker /usr/bin/docker; do
  [ -x "$_cand" ] && { _docker="$_cand"; break; }
done
[ -n "$_docker" ] || { echo "smoke: docker not found in /usr/local/bin or /usr/bin; cannot link" >&2; chmod 755 "$_bad"; exit 127; }
ln -s "$_docker" "$_tool_dir/docker" || { echo "smoke: failed to link docker into tool directory" >&2; chmod 755 "$_bad"; exit 1; }

# Runtime PATH: deno, linked docker, plus system tools. Node must be absent.
_path="$_tool_dir:$_denodir:/bin:/usr/bin"
if PATH="$_path" command -v node >/dev/null 2>&1; then
  echo "smoke: node is on the runtime PATH ($_path); cannot prove Node-free operation" >&2
  chmod 755 "$_bad"
  exit 1
fi

step() { # name expected-exit command...
  _name="$1"; _want="$2"; shift 2
  set +e
  (cd "$_base/elsewhere" && env -i HOME="$_base/home" PATH="$_path" ACE_STATE_DIR="$_state" "$@") >"$_out" 2>&1
  _got=$?
  set -e
  echo "smoke $_name: exit $_got (expected $_want)"
  sed 's/^/    | /' "$_out" | head -4
  [ "$_got" -eq "$_want" ] || _failures=$((_failures + 1))
}

step "help via direct path" 0 "$_copy/bin/ace" --help
step "help via symlink" 0 "$_base/link-dir/ace" --help
step "read-only project list" 0 "$_copy/bin/ace" project list --json
_before="$(find "$_state" | sort | wc -l)"
step "project list leaves state untouched" 0 "$_copy/bin/ace" project list --json
_after="$(find "$_state" | sort | wc -l)"
echo "smoke state entries before/after list: $_before/$_after"
[ "$_before" = "$_after" ] || _failures=$((_failures + 1))

set +e
(cd "$_base/elsewhere" && env -i HOME="$_base/home" PATH="$_path" ACE_STATE_DIR="$_bad/state" "$_copy/bin/ace" --help) >"$_out" 2>&1
_got=$?
(cd "$_base/elsewhere" && env -i HOME="$_base/home" PATH="$_path" ACE_STATE_DIR="$_state" ACE_WRITE_ROOTS="$_bad" "$_copy/bin/ace" --help) >"$_out.2" 2>&1
_got2=$?
set -e
echo "smoke denied state dir: exit $_got (expected 3)"; sed 's/^/    | /' "$_out"
echo "smoke denied write root: exit $_got2 (expected 3)"; sed 's/^/    | /' "$_out.2"
[ "$_got" -eq 3 ] && [ "$_got2" -eq 3 ] || _failures=$((_failures + 1))
_left="$(ls -A "$_bad" | wc -l | tr -d ' ')"
echo "smoke denied root entries after run: $_left (expected 0)"
[ "$_left" = 0 ] || _failures=$((_failures + 1))

chmod 755 "$_bad"
if [ "$_failures" -ne 0 ]; then
  echo "smoke: FAILED ($_failures checks)"
  exit 1
fi
echo "smoke: OK"
