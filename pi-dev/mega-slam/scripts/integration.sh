#!/usr/bin/env bash
# Runs the integration tests of the package on Pi and pi-subagents of their releases with
# the provider stub, inside the node-builder image; prints rc=<code> after each step and
# stops at the first failure. Only this script goes online: the tests take the release
# tarballs it fetched before them.
# cspell:ignore userns pipefail subagents
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
releases='https://github.com/megalomania428/update-graves/releases/download'
pi_url=${MS_PI_URL:-${releases}/pi-v0.85.1p004/pi-0_85_1-p004.tgz}
subagents_tgz='pi-subagents-v0.69.0p007/pi-subagents-0_69_0-p007.tgz'
subagents_url=${MS_SUBAGENTS_URL:-${releases}/${subagents_tgz}}

run_step() {
  local label=$1 code=0
  shift
  echo "== ${label}"
  "$@" || code=$?
  echo "rc=${code}"
  [[ ${code} -eq 0 ]] || exit "${code}"
}

# The image has neither curl nor wget, so Node fetches the assets.
fetch() {
  # The single quotes hold JavaScript, not shell expansions.
  # shellcheck disable=SC2016
  node -e '
const { writeFileSync } = require("node:fs")
const [url, out] = process.argv.slice(1)
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))
const get = async () => {
  for (let attempt = 1; ; attempt++) {
    try {
      const response = await fetch(url)
      if (!response.ok) throw new Error(`HTTP ${response.status}`)
      return Buffer.from(await response.arrayBuffer())
    } catch (error) {
      if (attempt >= 4) throw new Error(`${url}: ${error.message}`)
      await sleep(5000)
    }
  }
}
get().then((data) => writeFileSync(out, data), (error) => {
  console.error(error.message)
  process.exitCode = 1
})
' "$1" "$2"
}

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
  mkdir -p "${assets}" || exit 1
  cd "${here}" || exit 1
  run_step npm-ci npm ci --ignore-scripts --no-audit --no-fund
  run_step fetch-pi fetch "${pi_url}" "${assets}/pi.tgz"
  run_step fetch-subagents fetch "${subagents_url}" "${assets}/subagents.tgz"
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
  -w "${here}" -e MS_INTEGRATION_INSIDE=1 -e MS_PI_URL="${pi_url}" \
  -e MS_SUBAGENTS_URL="${subagents_url}" -e npm_config_cache="${npm_cache}/npm" \
  -e HOME="${scratch}" -e TMPDIR="${scratch}" "${image}" \
  bash "${here}/scripts/integration.sh"
