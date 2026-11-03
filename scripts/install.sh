#!/bin/sh
# Ace installer: compiles this checkout into one executable with `deno compile` and puts it in a
# user-writable bin directory. The executable holds Deno, Ace and the Ace skill; nothing else is
# installed. Run it again after `git pull` to update; afterwards `ace skill install` refreshes
# the skill copies.
#
# Usage: scripts/install.sh [--prefix <dir>]
#
# Environment variables:
#   ACE_INSTALL_PREFIX  Destination bin directory (default ~/.local/bin). Must be absolute.
#   ACE_DENO            Absolute path to the Deno used to compile (default: deno on PATH).
#
# Exit codes: 0 installed, 1 precondition or build failure, 2 destination conflict.

set -eu

_here="$(cd "$(dirname "$0")/.." && pwd)"

PREFIX=""
while [ $# -gt 0 ]; do
  case "$1" in
    --prefix)
      shift
      [ $# -gt 0 ] || { echo "ace install: --prefix requires an argument" >&2; exit 1; }
      PREFIX="$1"
      shift
      ;;
    *)
      echo "ace install: unknown argument '$1'" >&2; exit 1
      ;;
  esac
done

_prefix="${PREFIX:-${ACE_INSTALL_PREFIX:-${HOME}/.local/bin}}"

case "$_prefix" in
  /*) ;;
  *) echo "ace install: the destination must be an absolute path (got '$_prefix')" >&2; exit 1 ;;
esac

# ── Deno ────────────────────────────────────────────────────────────────────
if [ -n "${ACE_DENO:-}" ]; then
  case "$ACE_DENO" in
    /*) ;;
    *) echo "ace install: ACE_DENO must be an absolute path (got '$ACE_DENO')" >&2; exit 1 ;;
  esac
  [ -f "$ACE_DENO" ] && [ -x "$ACE_DENO" ] || { echo "ace install: ACE_DENO '$ACE_DENO' is not an executable file" >&2; exit 1; }
  _deno="$ACE_DENO"
else
  _deno="$(command -v deno 2>/dev/null || true)"
  [ -n "$_deno" ] || { echo "ace install: 'deno' not found in PATH; install Deno 2.4.5 or set ACE_DENO" >&2; exit 1; }
fi

_deno_ver="$("$_deno" --version 2>/dev/null | head -1)" || true
case "$(echo "$_deno_ver" | sed -n 's/^deno \([0-9]*\)\.\([0-9]*\).*/\1.\2/p')" in
  2.4) ;;
  *) echo "ace install: unsupported Deno version '$_deno_ver' (project target is 2.4.x)" >&2; exit 1 ;;
esac

# ── What may be replaced ─────────────────────────────────────────────────────
# An earlier install: a link to an Ace checkout's launcher, or an executable Ace compiled.
# Anything else at the destination is left alone.
_target="$_prefix/ace"

if [ -L "$_target" ]; then
  _resolved="$(readlink -f "$_target" 2>/dev/null || true)"
  _checkout="$(dirname "$(dirname "$_resolved")")"

  if [ "$(basename "$_resolved")" != ace ] || [ ! -f "$_checkout/src/cli.ts" ]; then
    echo "ace install: $_target is a link to something other than an Ace checkout" >&2
    echo "ace install: remove it, or choose another destination with --prefix" >&2
    exit 2
  fi
elif [ -e "$_target" ]; then
  # The C locale: under UTF-8, grep never matches past the binary's invalid byte sequences.
  if [ ! -f "$_target" ] || ! LC_ALL=C grep -q -a 'Ace — isolated Docker Compose workspaces' "$_target"; then
    echo "ace install: '$_target' already exists and is not Ace" >&2
    echo "ace install: remove or rename it, or choose another destination with --prefix" >&2
    exit 2
  fi
fi

mkdir -p "$_prefix" || { echo "ace install: cannot create directory '$_prefix'" >&2; exit 1; }

# ── Build into dist/ace, copy it next to the destination, then swap it in ─────
echo "ace install: compiling $_here ..."
( cd "$_here" && "$_deno" task --quiet compile ) || {
  echo "ace install: deno compile failed" >&2
  exit 1
}

_build="$_prefix/.ace-install.$$"
trap 'rm -f "$_build"' EXIT INT TERM
cp "$_here/dist/ace" "$_build"

# Replacing a link removes only the link, never the checkout it points to.
rm -f "$_target"
mv "$_build" "$_target"
trap - EXIT INT TERM

echo "ace install: installed $_target"
echo "ace install: run 'ace skill install' to install or refresh the Ace skill"

case ":$PATH:" in
  *":$_prefix:"*) ;;
  *) echo "ace install: WARNING '$_prefix' is not on PATH; add it to your shell profile:" >&2
     echo "    export PATH=\"$_prefix:\$PATH\"" >&2
     ;;
esac
