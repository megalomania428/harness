#!/usr/bin/env bash
# cspell:ignore subagents
# The releases of Pi, pi-subagents and pi-web the package is tested on and the steps of
# scripts/integration.sh and scripts/stand.sh, which source this file: the single place
# of the versions. MS_PI_URL, MS_SUBAGENTS_URL and MS_WEB_URL replace the tarballs.

# Prints the URL of the tarball of pi, subagents or web. A function, not variables: the
# linters of the repository run shellcheck without following the source of the scripts.
release_url() {
  local base='https://github.com/megalomania428/update-graves/releases/download' tgz
  case $1 in
  pi)
    tgz=pi-v0.85.1p004/pi-0_85_1-p004.tgz
    echo "${MS_PI_URL:-${base}/${tgz}}"
    ;;
  subagents)
    tgz=pi-subagents-v0.69.0p010/pi-subagents-0_69_0-p010.tgz
    echo "${MS_SUBAGENTS_URL:-${base}/${tgz}}"
    ;;
  web)
    tgz=pi-web-v1.202609.0p025/pi-web-1_202609_0-p025.tgz
    echo "${MS_WEB_URL:-${base}/${tgz}}"
    ;;
  *) return 2 ;;
  esac
}

# The first steps in the container: the dependencies of the package in <root> and the
# tarballs of the named releases as <assets>/<name>.tgz.
prepare_releases() {
  local root=$1 assets=$2 name
  shift 2
  mkdir -p "${assets}" || exit 1
  cd "${root}" || exit 1
  run_step npm-ci npm ci --ignore-scripts --no-audit --no-fund
  for name in "$@"; do
    run_step "fetch-${name}" fetch "$(release_url "${name}")" "${assets}/${name}.tgz"
  done
}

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
