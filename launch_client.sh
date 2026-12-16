#!/usr/bin/env sh
set -eu
cd "$(dirname "$0")"

install_dependencies=0

update_from_official_repository() {
  [ "${POKEIDLE_MANAGER_SKIP_UPDATE:-}" = "1" ] && return 0
  command -v git >/dev/null 2>&1 || return 0
  [ "$(git rev-parse --is-inside-work-tree 2>/dev/null || true)" = "true" ] || return 0
  [ "$(git symbolic-ref --quiet HEAD 2>/dev/null)" = "refs/heads/main" ] || return 0
  origin_url="$(git config --get remote.origin.url 2>/dev/null || true)"
  case "$origin_url" in
    https://github.com/SoletherPy/PokeIdleFieldStation.git|https://github.com/SoletherPy/PokeIdleFieldStation|https://github.com/SoletherPy/PokeIdleFarmManager.git|https://github.com/SoletherPy/PokeIdleFarmManager) ;;
    *) return 0 ;;
  esac
  [ -z "$(git status --porcelain 2>/dev/null || true)" ] || return 0

  GIT_TERMINAL_PROMPT=0 git fetch --quiet origin main >/dev/null 2>&1 || return 0
  git merge-base --is-ancestor HEAD origin/main >/dev/null 2>&1 || return 0
  if ! git diff --quiet HEAD origin/main >/dev/null 2>&1; then
    package_files_changed=0
    if ! git diff --quiet HEAD origin/main -- package.json package-lock.json >/dev/null 2>&1; then
      package_files_changed=1
    fi
    printf '%s\n' "Updating PokeIdle Field Station..."
    GIT_TERMINAL_PROMPT=0 git merge --ff-only --quiet origin/main >/dev/null 2>&1 || return 0
    if [ "$package_files_changed" = "1" ]; then
      install_dependencies=1
    fi
  fi
}

update_from_official_repository || true

if ! command -v node >/dev/null 2>&1; then
  printf '%s\n' "Node.js is required to run the PokeIdle Field Station." >&2
  printf '%s\n' "Install Node.js LTS from https://nodejs.org/." >&2
  exit 1
fi

if [ "$install_dependencies" = "1" ] || ! node -e "require('electron-updater'); require('node:fs').accessSync(require('electron'))" >/dev/null 2>&1; then
  printf '%s\n' "Installing desktop client dependencies..."
  npm install --no-audit --no-fund
fi

unset ELECTRON_RUN_AS_NODE
exec npm start -- "$@"
