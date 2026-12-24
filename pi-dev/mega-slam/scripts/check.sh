#!/usr/bin/env bash
# Runs every check of the package, the first step of the CI job "tests", inside the
# node-builder image in order and packs the release tarball; prints rc=<code> after each
# step and stops at the first failure.
# cspell:ignore userns pipefail
set -uo pipefail

pkg=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1

step() {
  local name=$1 rc=0
  shift
  printf '== %s\n' "${name}"
  "$@" || rc=$?
  printf 'rc=%d\n' "${rc}"
  if [[ ${rc} -ne 0 ]]; then
    exit "${rc}"
  fi
}

# Renames the tarball of npm pack to the name of the release asset.
pack() {
  local version file
  version=$(node -p 'require("./package.json").version') || return 1
  file=$(npm pack --ignore-scripts --pack-destination "${MS_OUT_DIR}" | tail -n 1) ||
    return 1
  mv -f -- "${MS_OUT_DIR}/${file}" "${MS_OUT_DIR}/mega-slam-${version}.tgz" || return 1
  printf '%s\n' "${MS_OUT_DIR}/mega-slam-${version}.tgz"
}

retry() {
  local attempt
  for attempt in 1 2 3 4; do
    if "$@"; then
      return 0
    fi
    if [[ ${attempt} -lt 4 ]]; then
      sleep 5
    fi
  done
  return 1
}

if [[ -n ${MS_INSIDE:-} ]]; then
  cd "${pkg}" || exit 1
  step npm-ci npm ci --ignore-scripts --no-audit --no-fund
  step typecheck npm run typecheck
  step test npm test
  step lint npm run lint
  step pack pack
  exit 0
fi
image=${MS_IMAGE:-ghcr.io/megalomania428/node-builder:latest}
cache=${MS_CACHE_DIR:-${HOME}/.cache/mega-slam}
out=${MS_OUT_DIR:-${pkg}/out}
mkdir -p "${cache}/npm" "${out}" || exit 1
# The container mounts these directories at the same absolute paths.
cache=$(cd "${cache}" && pwd) || exit 1
out=$(cd "${out}" && pwd) || exit 1
tmp=$(mktemp -d) || exit 1
trap 'rm -rf -- "${tmp}"' EXIT
# Pulling on every run picks up a rebuilt image; an unchanged one costs a manifest check.
if ! retry podman pull --quiet "${image}" >/dev/null; then
  podman image exists "${image}" || exit 1
  echo 'check.sh: pull failed, using the local image' >&2
fi
podman run --rm --init --network=host --userns=keep-id \
  -v "${pkg}:${pkg}" -v "${cache}:${cache}" -v "${out}:${out}" -v "${tmp}:${tmp}" \
  -w "${pkg}" -e MS_INSIDE=1 -e MS_OUT_DIR="${out}" -e npm_config_cache="${cache}/npm" \
  -e HOME="${tmp}" -e TMPDIR="${tmp}" "${image}" bash "${pkg}/scripts/check.sh"
