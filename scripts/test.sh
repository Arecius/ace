#!/bin/sh
# Runs the test suite the same way on Linux and macOS: `deno task test [files...]`.
# Tests write only under ACE_TEST_ROOT, and tests that build their own PATH find Deno in
# DENO_TEST_BIN_DIR, which holds nothing else. Both default to folders in /tmp and not in TMPDIR:
# tests open Unix sockets a few folders below the root, a socket path holds 103 bytes on macOS,
# and the TMPDIR macOS gives a user takes 49 of them.
set -eu

_here="$(cd "$(dirname "$0")/.." && pwd)"
_deno="$(command -v deno)" || { echo "test: deno not on PATH" >&2; exit 127; }
# The real executable, not a version-manager shim, so the test PATH needs nothing else.
_deno="$("$_deno" eval 'console.log(Deno.execPath())')"
_tmp="$(cd /tmp && pwd -P)"

ACE_TEST_ROOT="${ACE_TEST_ROOT:-$_tmp/ace-tests}"
DENO_TEST_BIN_DIR="${DENO_TEST_BIN_DIR:-$_tmp/ace-test-bin}"

mkdir -p "$ACE_TEST_ROOT" "$DENO_TEST_BIN_DIR"
ACE_TEST_ROOT="$(cd "$ACE_TEST_ROOT" && pwd -P)"
DENO_TEST_BIN_DIR="$(cd "$DENO_TEST_BIN_DIR" && pwd -P)"
ln -sf "$_deno" "$DENO_TEST_BIN_DIR/deno"
export ACE_TEST_ROOT DENO_TEST_BIN_DIR

[ "$#" -gt 0 ] || set -- tests/ src/

# Test files run in parallel, as many at once as DENO_JOBS says (Deno's default: the CPUs), and the
# tests of one file in order. ACE_TEST_SERIAL=1 runs the files one after another. The helper is
# loaded before every file, because it is what gives each file an environment of its own.
_parallel="--parallel"
[ "${ACE_TEST_SERIAL:-}" != 1 ] || _parallel=""

cd "$_here"

# The suite works on real repositories, so an older Git than Ace's own minimum fails many of them.
_old="$("$_deno" eval '
  import { gitTooOld, minimumGitVersion, parseGitVersion } from "./src/core/gitVersion.ts";
  const { stdout } = await new Deno.Command("git", { args: ["--version"] }).output();
  const found = parseGitVersion(new TextDecoder().decode(stdout));
  if (found && gitTooOld(found)) {
    console.log(`Git ${found} is older than ${minimumGitVersion}`);
  }
')"
[ -z "$_old" ] || { echo "test: $_old, which Ace and this suite need." >&2; exit 1; }

# shellcheck disable=SC2086
exec "$_deno" test \
  $_parallel \
  --preload=tests/helpers/testRoot.ts \
  --allow-read \
  "--allow-write=$ACE_TEST_ROOT" \
  --allow-env \
  --allow-run=deno,git,/bin/ln,/bin/sh,/bin/bash \
  '--allow-net=127.0.0.1,0.0.0.0,[::]' \
  "$@"
