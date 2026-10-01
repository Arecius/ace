#!/bin/sh
# Ace source-checkout installer.
#
# Usage: scripts/install.sh [--prefix <dir>]
#
# Installs an `ace` symlink into a user-writable bin directory so that
# `ace --help` works from anywhere.  The script is idempotent: running it
# again for the same checkout succeeds without side effects.
#
# Environment variables (override defaults):
#   ACE_INSTALL_PREFIX  Destination bin directory (default ~/.local/bin).
#                       Must be an absolute path.  The script creates it if
#                       missing and warns when it is not on PATH.
#   ACE_DENO            Absolute path to a Deno executable (optional).
#                       When unset the script searches PATH.
#
# Exit codes: 0 success, 1 precondition failure (deno not found), 2
#              destination conflict (non-symlink file or foreign symlink).

set -eu

# ── Resolve the checkout root through this script's own path ───────────────
_here="$(cd "$(dirname "$0")/.." && pwd)"

# Parse --prefix argument (must come before any positional args).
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

# ── Destination bin directory ───────────────────────────────────────────────
if [ -n "$PREFIX" ]; then
  _prefix="$PREFIX"
else
  # Default: ~/.local/bin (respects XDG_DATA_HOME for consistency with other tools).
  _prefix="${ACE_INSTALL_PREFIX:-${HOME}/.local/bin}"
fi

case "$_prefix" in
  /*) ;;
  *) echo "ace install: ACE_INSTALL_PREFIX must be an absolute path (got '$_prefix')" >&2; exit 1 ;;
esac

# ── Deno check ─────────────────────────────────────────────────────────────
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

# Verify the Deno version is in the supported range (2.4.x).
_deno_ver="$($_deno --version 2>/dev/null | head -1)" || true
# Extract major.minor from "deno 2.4.5 ..." or similar.
_deno_major_minor="$(echo "$_deno_ver" | sed -n 's/^deno \([0-9]*\)\.\([0-9]*\).*/\1.\2/p')"
case "$_deno_major_minor" in
  2.4) ;;  # Supported range: exactly 2.4.x
  *) echo "ace install: unsupported Deno version '$_deno_ver' (project target is 2.4.x)" >&2; exit 1 ;;
esac

# ── Install locked dependencies ────────────────────────────────────────────
# Run `deno install` inside the checkout so that deno.json imports are resolved.
# This is idempotent: re-running when dependencies are already cached is fine.
echo "ace install: installing locked dependencies in $_here ..."
( cd "$_here" && $_deno install --no-prompt --entrypoint src/cli.ts 2>&1 ) || {
  echo "ace install: dependency installation failed (exit $?)" >&2
  exit 1
}

# ── Ensure destination directory exists ─────────────────────────────────────
if [ ! -d "$_prefix" ]; then
  mkdir -p "$_prefix" || { echo "ace install: cannot create directory '$_prefix'" >&2; exit 1; }
fi

# ── Symlink resolution and conflict checks ──────────────────────────────────
_link="$_prefix/ace"

if [ -L "$_link" ]; then
  # Existing symlink — resolve it to find the target checkout.
  _link_target="$(readlink "$_link")"
  case "$_link_target" in
    /*) _resolved="$_link_target" ;;
    *)  _resolved="$(cd "$(dirname "$_link")" && pwd)/$_link_target" ;;
  esac

  # Follow the symlink chain to find the checkout root.
  _candidate="$_resolved"
  while [ -L "$_candidate" ]; do
    _target="$(readlink "$_candidate")"
    case "$_target" in
      /*) _candidate="$_target" ;;
      *)  _candidate="$(cd "$(dirname "$_candidate")" && pwd)/$_target" ;;
    esac
  done

  # The checkout root is the parent of bin/.
  _candidate_root="$(cd "$(dirname "$_candidate")" 2>/dev/null && cd .. && pwd)" || _candidate_root=""

  if [ "$_candidate_root" = "$_here" ]; then
    # Same checkout — nothing to do, succeed.
    echo "ace install: $_link already points to this checkout ($_here)"
    exit 0
  else
    # Symlink exists but points to a different checkout — refuse.
    echo "ace install: $_link is a symlink owned by another Ace checkout ($_candidate_root)" >&2
    echo "ace install: remove it manually or use --prefix to choose a different destination" >&2
    exit 2
  fi

elif [ -e "$_link" ]; then
  # A regular file (not a symlink) exists at the destination — refuse.
  echo "ace install: '$_link' already exists and is not a symlink" >&2
  echo "ace install: remove or rename it before installing" >&2
  exit 2

else
  # No existing entry — create the symlink.
  :
fi

# ── Create / update the symlink ────────────────────────────────────────────
# Use an absolute path so the symlink works regardless of cwd.
ln -sf "$_here/bin/ace" "$_link"

echo "ace install: installed symlink $_link -> $_here/bin/ace"
echo "ace install: run 'ace --help' to verify"

# ── PATH warning ───────────────────────────────────────────────────────────
case ":$PATH:" in
  *":$_prefix:"*) ;;  # Already on PATH — no warning needed.
  *) echo "ace install: WARNING '$_prefix' is not on PATH; add it to your shell profile:" >&2
     echo "    export PATH=\"$_prefix:\$PATH\"" >&2
     ;;
esac

exit 0
