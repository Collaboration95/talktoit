#!/usr/bin/env bash
# Read-only toolchain and local setup checks for make doctor and preflight modes.
# Do not load app configuration, write caches, or run uv sync.
set -euo pipefail
unset CDPATH
export LC_ALL=C NODE_DISABLE_COMPILE_CACHE=1
cd -- "$(dirname -- "$0")/.."

mode="${2:-doctor}"
if (( $# != 0 )) && ! { (( $# == 2 )) && [[ "$1" == "--mode" ]]; }; then
  printf '[FAIL] Usage: doctor.sh [--mode <doctor|install|check-local|demo>]\n' >&2; exit 2
fi
case "$mode" in
  doctor|install|check-local|demo) ;;
  *) printf '[FAIL] Unknown mode. Expected doctor, install, check-local, or demo.\n' >&2; exit 2 ;;
esac

printf -v NODE_FIX '%s\n       %s %s\n       %s' \
  'Requires Node 20.19+ (20.x).' \
  'Apple Silicon Homebrew example: PATH="/opt/homebrew/opt/node@20/bin:$PATH" make' "$mode" \
  'Otherwise substitute your installed Node 20 bin directory or use your version manager.'
readonly NODE_FIX
failures=0
node_ok=0

ok() { [[ "$mode" != "doctor" ]] || printf '[OK]   %s\n' "$1"; }
fail() {
  printf '[FAIL] %s. %s\n' "$1" "$2" >&2
  failures=$((failures + 1))
  [[ "$mode" == "doctor" ]] || exit 1
}
is_supported_node() {
  local re='^v(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*)$'
  [[ "$1" =~ $re ]] && (( 10#${BASH_REMATCH[1]} == 20 && 10#${BASH_REMATCH[2]} >= 19 ))
}
is_numeric_ver() { local re='^v?[0-9]+\.[0-9]+\.[0-9]+$'; (( ${#1} <= 32 )) && [[ "$1" =~ $re ]]; }

check_uv() {
  local raw="" re='^uv ((0|[1-9][0-9]*)\.(0|[1-9][0-9]*)\.(0|[1-9][0-9]*))([[:blank:]+-]|$)'
  command -v uv >/dev/null 2>&1 || { fail 'uv is unavailable' 'Install uv from https://docs.astral.sh/uv/'; return; }
  if raw=$(uv --version 2>/dev/null) && (( ${#raw} <= 512 )) && [[ "$raw" != *$'\n'* && "$raw" =~ $re ]]; then
    ok "uv ${BASH_REMATCH[1]}"
  else
    fail 'uv could not be verified' 'Install uv from https://docs.astral.sh/uv/'
  fi
}

check_node() {
  local raw=""
  command -v node >/dev/null 2>&1 || { fail 'Node is unavailable' "$NODE_FIX"; return; }
  raw=$(node --version 2>/dev/null) || { fail 'Node could not be verified' "$NODE_FIX"; return; }
  if is_supported_node "$raw"; then
    node_ok=1; ok "Node $raw"
  elif is_numeric_ver "$raw"; then
    fail "Node $raw" "$NODE_FIX"
  else
    fail 'Node returned an unrecognized version' "$NODE_FIX"
  fi
}

check_npm() {
  local json="" parsed="" npm_ver="" npm_node=""
  local re='^([0-9]+\.[0-9]+\.[0-9]+) v?([0-9]+\.[0-9]+\.[0-9]+)$'
  command -v npm >/dev/null 2>&1 || { fail 'npm is unavailable' "$NODE_FIX"; return; }
  json=$(npm version --json --offline --loglevel=silent --logs-max=0 --update-notifier=false \
    --fund=false --audit=false --workspaces=false --userconfig=/dev/null --cache=/dev/null 2>/dev/null) \
    || { fail 'npm could not be verified' "$NODE_FIX"; return; }
  parsed=$(node --input-type=commonjs -e '
    const s = require("node:fs").readFileSync(0, "utf8");
    const d = s.length <= 65536 && JSON.parse(s);
    if (!d || typeof d !== "object" || Array.isArray(d) || typeof d.npm !== "string" || typeof d.node !== "string") process.exit(1);
    console.log(d.npm, d.node);
  ' <<< "$json" 2>/dev/null) || { fail 'npm returned an unrecognized version payload' "$NODE_FIX"; return; }
  if (( ${#parsed} <= 66 )) && [[ "$parsed" != *$'\n'* && "$parsed" =~ $re ]]; then
    npm_ver="${BASH_REMATCH[1]}"
    npm_node="${BASH_REMATCH[2]}"
  else
    fail 'npm returned an unrecognized version payload' "$NODE_FIX"
    return
  fi
  if is_supported_node "v$npm_node"; then
    ok "npm $npm_ver (Node v$npm_node)"
  else
    fail "npm $npm_ver runs on Node v$npm_node" "$NODE_FIX"
  fi
}

check_backend_python() {
  local raw=""
  [[ -x backend/.venv/bin/python ]] || { fail 'backend Python unavailable' 'Run make install'; return; }
  if raw=$(backend/.venv/bin/python -I -B -c \
    'import sys; print(".".join(map(str, sys.version_info[:3]))); sys.exit(sys.version_info < (3, 12))' 2>/dev/null) \
    && is_numeric_ver "$raw"; then
    ok "backend Python $raw"
  elif is_numeric_ver "$raw"; then
    fail "backend Python $raw (requires 3.12+)" 'Run make install (or uv sync --directory backend --dev --locked --python 3.12)'
  else
    fail 'backend Python unavailable' 'Run make install'
  fi
}

check_tools() {
  local dir="$1" tool
  shift
  for tool in "$@"; do
    [[ -x "$dir/$tool" ]] || { fail "Missing $dir/$tool" 'Run make install'; return; }
  done
  ok "$dir contains $*"
}

case "$mode" in
  doctor)
    check_uv; check_node; if (( node_ok )); then check_npm; fi
    check_backend_python
    check_tools backend/.venv/bin ruff pyright pytest uvicorn
    check_tools frontend/node_modules/.bin tsc vitest oxlint prettier vite ;;
  install)     check_uv; check_node; check_npm ;;
  check-local) check_node ;;
  demo)
    check_uv; check_node; check_npm; check_backend_python
    check_tools backend/.venv/bin uvicorn
    check_tools frontend/node_modules/.bin tsc vite ;;
esac

if (( failures )); then
  printf '\nFailed checks: %d. Run make doctor again after setup.\n' "$failures" >&2
  exit 1
fi
