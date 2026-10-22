#!/bin/sh
# Runs the test suite the same way on Linux and macOS: `deno task test [files...]`.
# Tests write only under ACE_TEST_ROOT, a folder in the system temp directory, and tests that
# build their own PATH find Deno in DENO_TEST_BIN_DIR, which holds nothing else.
set -eu

_here="$(cd "$(dirname "$0")/.." && pwd)"
_deno="$(command -v deno)" || { echo "test: deno not on PATH" >&2; exit 127; }
# The real executable, not a version-manager shim, so the test PATH needs nothing else.
_deno="$("$_deno" eval 'console.log(Deno.execPath())')"
_tmp="$(cd "${TMPDIR:-/tmp}" && pwd -P)"

ACE_TEST_ROOT="${ACE_TEST_ROOT:-$_tmp/ace-tests}"
DENO_TEST_BIN_DIR="${DENO_TEST_BIN_DIR:-$_tmp/ace-test-bin}"

mkdir -p "$ACE_TEST_ROOT" "$DENO_TEST_BIN_DIR"
ACE_TEST_ROOT="$(cd "$ACE_TEST_ROOT" && pwd -P)"
DENO_TEST_BIN_DIR="$(cd "$DENO_TEST_BIN_DIR" && pwd -P)"
ln -sf "$_deno" "$DENO_TEST_BIN_DIR/deno"
export ACE_TEST_ROOT DENO_TEST_BIN_DIR

[ "$#" -gt 0 ] || set -- tests/

cd "$_here"
exec "$_deno" test \
  --allow-read \
  "--allow-write=$ACE_TEST_ROOT" \
  --allow-env \
  --allow-run=deno,git,/bin/ln,/bin/sh \
  '--allow-net=127.0.0.1,0.0.0.0,[::]' \
  "$@"
