#!/bin/sh
# Repeatable copied-checkout install smoke for the Ace source launcher.
# Usage: [ACE_DENO=/absolute/path/to/deno] scripts/install-smoke.sh
# Deno comes from ACE_DENO when set (absolute executable path), otherwise from PATH.
# Writes only under $SMOKE_PARENT (default: ace-tests in the system temp folder).
# Prints "smoke <step>: exit <code> (expected <code>)" per step and exits non-zero on any mismatch.
set -eu

_here="$(cd "$(dirname "$0")/.." && pwd)"
# Safe parent for mktemp; configurable via SMOKE_PARENT.
_smoke_parent="${SMOKE_PARENT:-${TMPDIR:-/tmp}/ace-tests}"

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
_out="$_base/out"
_failures=0

mkdir -p "$_copy" "$_base/link-dir" "$_base/elsewhere"
for _item in bin src deno.json deno.lock; do cp -R "$_here/$_item" "$_copy/"; done
ln -s "$_copy/bin/ace" "$_base/link-dir/ace"

# ── Link the tools Ace needs into a disposable tool directory ────────────────
# Only these are on the runtime PATH, so Node is absent even where the system keeps it in
# /usr/bin (Linux distributions do) and /usr/local/bin is never exposed.
_tool_dir="$_base/tool-dir"
mkdir -p "$_tool_dir"
for _tool in sh dirname readlink git ps; do
  _found=""
  for _dir in /bin /usr/bin /usr/local/bin; do
    [ -x "$_dir/$_tool" ] && { _found="$_dir/$_tool"; break; }
  done
  [ -n "$_found" ] || { echo "smoke: $_tool not found in /bin, /usr/bin or /usr/local/bin" >&2; exit 127; }
  ln -s "$_found" "$_tool_dir/$_tool" || { echo "smoke: failed to link $_tool into the tool directory" >&2; exit 1; }
done

# A stand-in Docker that answers what doctor asks, so the smoke needs none on the machine.
cat >"$_tool_dir/docker" <<'EOF'
#!/bin/sh
case "$1 $2" in
  "version --format") echo "27.0.3" ;;
  "compose version") echo "2.29.1" ;;
  *) echo "smoke: the stand-in docker has no answer for: $*" >&2; exit 1 ;;
esac
EOF
chmod +x "$_tool_dir/docker"

# Runtime PATH: the linked tools and Deno's directory. Node must be absent.
_path="$_tool_dir:$_denodir"
if PATH="$_path" command -v node >/dev/null 2>&1; then
  echo "smoke: node is on the runtime PATH ($_path); cannot prove Node-free operation" >&2
  exit 1
fi

step() { # name expected-exit command...
  _name="$1"; _want="$2"; shift 2
  set +e
  (cd "$_base/elsewhere" && env -i HOME="$_base/home" PATH="$_path" "$@") >"$_out" 2>&1
  _got=$?
  set -e
  echo "smoke $_name: exit $_got (expected $_want)"
  sed 's/^/    | /' "$_out" | head -4
  [ "$_got" -eq "$_want" ] || _failures=$((_failures + 1))
}

step "help via direct path" 0 "$_copy/bin/ace" --help
step "help via symlink" 0 "$_base/link-dir/ace" --help
step "doctor outside a project" 0 "$_copy/bin/ace" doctor --json

if [ "$_failures" -ne 0 ]; then
  echo "smoke: FAILED ($_failures checks)"
  exit 1
fi
echo "smoke: OK"
