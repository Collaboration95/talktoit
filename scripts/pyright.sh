#!/usr/bin/env bash
# Run the Pyright that backend/uv.lock installed, without version requests.
# The pyright wheel bundles the matching Pyright. Its launcher would otherwise ask
# PyPI for the latest release on every run, and PYRIGHT_PYTHON_* overrides make it
# fetch another Pyright with npm, Pylance metadata from GitHub, or Node via nodeenv.
# Arguments, diagnostics and the exit status are Pyright's own.
set -euo pipefail
unset CDPATH NPM_CONFIG_OFFLINE

pyright="$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/../backend" && pwd)/.venv/bin/pyright"
if [[ ! -x "$pyright" ]]; then
  echo 'Pyright is missing from backend/.venv. Run make install once (it downloads the locked packages).' >&2
  exit 1
fi
# The launcher looks for an executable on PATH, not a shell function.
if ! type -P node >/dev/null; then
  echo 'Pyright needs Node 20 on PATH. Run make doctor.' >&2
  exit 1
fi

ignored=""
for name in ${!PYRIGHT_PYTHON_@}; do
  [[ "$name" == PYRIGHT_PYTHON_IGNORE_WARNINGS ]] || ignored="$ignored $name"
  unset "$name"
done
if [[ -n "$ignored" ]]; then
  echo "Ignoring$ignored. Checks use the Pyright locked in backend/uv.lock." >&2
fi
# npm_config_offline keeps npm on its local cache if the bundled Pyright is ever missing.
export PYRIGHT_PYTHON_IGNORE_WARNINGS=1 npm_config_offline=true
exec "$pyright" "$@"
