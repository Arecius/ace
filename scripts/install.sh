#!/bin/sh
# Kept for backwards compatibility: the installer is ./install at the repository root.
# Usage: scripts/install.sh [--prefix <dir>] [--build | --rebuild]
exec "$(cd "$(dirname "$0")/.." && pwd)/install" "$@"
