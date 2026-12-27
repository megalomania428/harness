#!/usr/bin/env bash
# Runs the integration tests of the package on Pi and pi-subagents of their releases with
# the provider stub, inside the node-builder image; prints rc=<code> after each step and
# stops at the first failure. Only this script goes online: the tests take the release
# tarballs it fetched before them.
# cspell:ignore userns pipefail subagents
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=releases.sh disable=SC1091
source "${here}/scripts/releases.sh"

# One prefix with both tarballs, as a user installs them: the Pi of the release satisfies
# the peer dependencies of pi-subagents, so npm takes no other Pi from the registry.
install_prefix() {
  mkdir -p "${prefix}" && cd "${prefix}" && npm init -y >/dev/null &&
    npm add --no-audit --no-fund "${assets}/pi.tgz" "${assets}/subagents.tgz"
}

# node --test passes with a skipped test or none at all; this step does not.
run_tests() {
  cd "${here}" || return 1
  MS_PI_ROOT="${prefix}/node_modules/@earendil-works/pi-coding-agent" \
    MS_SUBAGENTS_ROOT="${prefix}/node_modules/@raven428/pi-subagents" \
    node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="${tap}" \
    "test/integration/*.test.ts" || return 1
  grep -qx '# fail 0' "${tap}" && grep -qx '# skipped 0' "${tap}" &&
    grep -qx '# todo 0' "${tap}" && grep -Eqx '# pass [1-9][0-9]*' "${tap}"
}

if [[ -n ${MS_INTEGRATION_INSIDE:-} ]]; then
  work=$(mktemp -d) || exit 1
  assets=${work}/assets
  prefix=${work}/prefix
  tap=${work}/tap.txt
  prepare_releases "${here}" "${assets}" pi subagents
  run_step prefix install_prefix
  run_step integration run_tests
  exit 0
fi
image=${MS_IMAGE:-ghcr.io/megalomania428/node-builder:latest}
npm_cache=${MS_CACHE_DIR:-${HOME}/.cache/mega-slam}
mkdir -p "${npm_cache}/npm" || exit 1
npm_cache=$(cd "${npm_cache}" && pwd) || exit 1
scratch=$(mktemp -d) || exit 1
trap 'rm -rf -- "${scratch}"' EXIT
podman pull --quiet "${image}" >/dev/null || podman image exists "${image}" || exit 1
podman run --rm --init --network=host --userns=keep-id \
  -v "${here}:${here}" -v "${npm_cache}:${npm_cache}" -v "${scratch}:${scratch}" \
  -w "${here}" -e MS_INTEGRATION_INSIDE=1 -e MS_PI_URL="$(release_url pi)" \
  -e MS_SUBAGENTS_URL="$(release_url subagents)" -e npm_config_cache="${npm_cache}/npm" \
  -e HOME="${scratch}" -e TMPDIR="${scratch}" "${image}" \
  bash "${here}/scripts/integration.sh"
