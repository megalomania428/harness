#!/usr/bin/env bash
# cspell:ignore ABRT Acquire Containerfile containerfile endgroup mktemp
# cspell:ignore pipefail Retries sessiond subagents userns XXXXXX
# Runs the stand of the package: the scenarios stand/**/*.test.ts on Pi, pi-subagents
# and pi-web of their releases, each in a disposable container of the stand image,
# MS_STAND_JOBS of them at once. Arguments select scenarios by their paths under stand/,
# files or directories; --batch <k>/<n> runs the k-th of n batches balanced by
# stand/durations.json; --record writes the measured durations of the passed scenarios
# there. Prints rc=<code> after each step and each scenario and fails when any failed.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=releases.sh disable=SC1091
source "${here}/scripts/releases.sh"

batch=all
record=0
selectors=()
while [[ $# -gt 0 ]]; do
  case $1 in
  --batch)
    batch=${2:-}
    shift 2 || exit 2
    ;;
  --record)
    record=1
    shift
    ;;
  *)
    selectors+=("$1")
    shift
    ;;
  esac
done
if [[ ${batch} != all && ! ${batch} =~ ^[1-9][0-9]*/[1-9][0-9]*$ ]]; then
  echo "--batch takes <k>/<n>, not ${batch}" >&2
  exit 2
fi

# One prefix with the three tarballs, as a user installs them: the Pi of the release
# satisfies the peer dependencies of pi-subagents and pi-web. node-gyp of a dependency
# of pi-web fetches the headers of Node, so a network failure gets two more attempts.
install_prefix() {
  local attempt
  mkdir -p "${prefix}" && cd "${prefix}" && npm init -y >/dev/null || return 1
  for attempt in 1 2 3; do
    npm add --no-audit --no-fund "${assets}/pi.tgz" "${assets}/subagents.tgz" \
      "${assets}/web.tgz" && return 0
    echo "prefix: attempt ${attempt} of 3 failed" >&2
    [[ ${attempt} -eq 3 ]] || sleep 10
  done
  return 1
}

select_scenarios() {
  cd "${here}" && node stand/lib/plan.ts select "${batch}" "${selectors[@]}" \
    >"${work}/list"
}

# node --test passes with a skipped test or none at all; a scenario does not.
run_scenario() {
  cd "${here}" || return 1
  node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="${HOME}/tap.txt" "stand/$1" ||
    return 1
  local tap=${HOME}/tap.txt
  grep -qx '# fail 0' "${tap}" && grep -qx '# skipped 0' "${tap}" &&
    grep -qx '# todo 0' "${tap}" && grep -Eqx '# pass [1-9][0-9]*' "${tap}"
}

case ${MS_STAND_INSIDE:-} in
prepare)
  work=${MS_STAND_WORK}
  assets=${work}/assets
  prefix=${work}/prefix
  prepare_releases "${here}" "${assets}" pi subagents web
  run_step prefix install_prefix
  run_step select select_scenarios
  exit 0
  ;;
scenario)
  run_scenario "${selectors[0]}"
  exit
  ;;
record)
  cd "${here}" && node stand/lib/plan.ts record "${MS_STAND_WORK}/durations.tsv"
  exit
  ;;
esac

image=${MS_IMAGE:-ghcr.io/megalomania428/node-builder:latest}
parallel=${MS_STAND_JOBS:-4}
if [[ ! ${parallel} =~ ^[1-9][0-9]*$ ]]; then
  echo "MS_STAND_JOBS takes a positive integer, not ${parallel}" >&2
  exit 2
fi
limit=${MS_STAND_TIMEOUT:-900}
npm_cache=${MS_CACHE_DIR:-${HOME}/.cache/mega-slam}
mkdir -p "${npm_cache}/npm" || exit 1
npm_cache=$(cd "${npm_cache}" && pwd) || exit 1
if [[ -n ${MS_STAND_DIR:-} ]]; then
  mkdir "${MS_STAND_DIR}" || exit 1
  work=$(cd "${MS_STAND_DIR}" && pwd -P) || exit 1
else
  work=$(mktemp -d "${TMPDIR:-/tmp}/mega-slam-stand.XXXXXX") || exit 1
  work=$(cd "${work}" && pwd -P) || exit 1
fi
# The socket of pi-web lies at <work>/runs/<n>/stand-XXXXXX/data/sessiond.sock: 38 bytes
# and the digits of n past the directory, within the 107 of a Unix socket path: two
# digits here, the check after the list takes more. A colon splits the volumes of podman
# and a space the command of the TUI driver.
if [[ ${#work} -gt 67 || ! ${work} =~ ^[A-Za-z0-9._/+-]+$ ]]; then
  echo "stand: ${work}: at most 67 characters of [A-Za-z0-9._/+-]" >&2
  rmdir -- "${work}"
  exit 2
fi
echo "stand: ${work}"
names=()
cleanup() {
  local name
  for name in "${names[@]}"; do
    podman rm -f --time 5 "${name}" >/dev/null 2>&1
  done
  [[ -n ${MS_STAND_DIR:-} ]] || rm -rf -- "${work}"
}
trap cleanup EXIT
trap 'exit 1' INT QUIT ABRT TERM

pull() {
  local attempt
  for attempt in 1 2 3 4; do
    podman pull --quiet "${image}" >/dev/null && return 0
    [[ ${attempt} -lt 4 ]] && sleep 5
  done
  podman image exists "${image}"
}
# The stand image adds tmux to the image of the package, so no scenario goes to the
# mirror of Debian; the layer cache of podman keeps it. Its Containerfile lives here,
# not as a file of the tree, which the image linters would take for a product image.
containerfile="FROM ${image}
RUN apt-get update -o Acquire::Retries=3 && apt-get install -y \\
  --no-install-recommends -o Acquire::Retries=3 tmux && apt-get clean && \\
  rm -rf /var/lib/apt/lists/*
"
hash=$(printf '%s' "${containerfile}" | sha256sum) || exit 1
tag=localhost/mega-slam-stand:${hash:0:12} # DevSkim: ignore DS162092
build() {
  mkdir -p "${work}/image" && printf '%s' "${containerfile}" >"${work}/Containerfile" &&
    podman build --quiet -t "${tag}" -f "${work}/Containerfile" "${work}/image" >/dev/null
}
run_step pull pull
run_step image build

# Only the prepare container reaches the network. A scenario runs in its own network
# namespace with a loopback alone: its ports cannot collide with the parallel ones, and
# it cannot reach the internet.
common=(--rm --init --userns=keep-id -v "${here}:${here}"
  -v "${npm_cache}:${npm_cache}" -v "${work}:${work}" -w "${here}"
  -e MS_STAND_WORK="${work}" -e MS_STAND_JOBS="${parallel}"
  -e npm_config_cache="${npm_cache}/npm")
mkdir -p "${work}/home" "${work}/runs" "${work}/logs" || exit 1
args=(--batch "${batch}" "${selectors[@]}")
echo "== prepare"
code=0
podman run "${common[@]}" --network=host -e MS_STAND_INSIDE=prepare \
  -e MS_PI_URL="$(release_url pi)" -e MS_SUBAGENTS_URL="$(release_url subagents)" \
  -e MS_WEB_URL="$(release_url web)" \
  -e HOME="${work}/home" -e TMPDIR="${work}/home" "${tag}" \
  bash "${here}/scripts/stand.sh" "${args[@]}" || code=$?
echo "rc=${code}"
[[ ${code} -eq 0 ]] || exit "${code}"
echo "stand: prepared in ${SECONDS} s"

scenarios=()
while IFS=$'\t' read -r _ path; do
  scenarios+=("${path}")
done <"${work}/list"
# A failed read ends the loop as the end of the file does, so the count must match.
lines=$(wc -l <"${work}/list") || exit 1
if [[ ${#scenarios[@]} -eq 0 || ${#scenarios[@]} -ne ${lines} ]]; then
  echo "stand: read ${#scenarios[@]} of ${lines} scenarios of the batch" >&2
  exit 1
fi
last=$((${#scenarios[@]} - 1))
if [[ $((${#work} + 38 + ${#last})) -gt 107 ]]; then
  echo "stand: ${work}: ${#scenarios[@]} scenarios take at most" \
    "$((69 - ${#last})) characters" >&2
  exit 2
fi
for n in "${!scenarios[@]}"; do
  names[n]="mega-slam-stand-${GITHUB_RUN_ID:-$$}-${n}-${RANDOM}"
done

# One scenario in its container, with its own home; the time and the code go to files.
launch() {
  local n=$1 path=${scenarios[$1]} home=${work}/runs/$1 start code=0
  mkdir -p "${home}"
  start=$(date +%s)
  timeout --kill-after=30 "${limit}" podman run "${common[@]}" --network=none \
    --name "${names[n]}" \
    -e MS_STAND_INSIDE=scenario -e MS_STAND_PREFIX="${work}/prefix" \
    -e MS_STAND_SCENARIO="${here}/stand/${path}" \
    -e HOME="${home}" -e TMPDIR="${home}" "${tag}" \
    bash "${here}/scripts/stand.sh" "${path}" >"${work}/logs/${n}.log" 2>&1 || code=$?
  podman rm -f --time 5 "${names[n]}" >/dev/null 2>&1
  printf '%s\t%s\n' "$(($(date +%s) - start))" "${code}" >"${work}/runs/${n}.done"
}
for n in "${!scenarios[@]}"; do
  while [[ $(jobs -rp | wc -l) -ge ${parallel} ]]; do
    wait -n
  done
  echo "== start ${scenarios[n]}"
  launch "${n}" &
done
wait

failed=0
: >"${work}/durations.tsv"
for n in "${!scenarios[@]}"; do
  path=${scenarios[n]}
  # A scenario without its result file, or with a broken one, failed.
  seconds=0
  code=1
  if [[ -f ${work}/runs/${n}.done ]]; then
    IFS=$'\t' read -r seconds code <"${work}/runs/${n}.done"
  fi
  [[ ${seconds} =~ ^[0-9]+$ && ${code} =~ ^[0-9]+$ ]] || code=1
  if [[ -n ${GITHUB_ACTIONS:-} ]]; then
    echo "::group::${path} ${seconds} s"
    cat "${work}/logs/${n}.log"
    echo "::endgroup::"
  elif [[ ${code} -ne 0 ]]; then
    tail -n 200 "${work}/logs/${n}.log"
  fi
  echo "== ${path} ${seconds} s"
  echo "rc=${code}"
  if [[ ${code} -eq 0 ]]; then
    printf '%s\t%s\n' "${path}" "${seconds}" >>"${work}/durations.tsv"
  else
    failed=$((failed + 1))
  fi
done
if [[ ${record} -eq 1 ]]; then
  run_step record podman run "${common[@]}" --network=none -e MS_STAND_INSIDE=record \
    -e HOME="${work}/home" -e TMPDIR="${work}/home" "${tag}" \
    bash "${here}/scripts/stand.sh"
fi
echo "== stand: ${#scenarios[@]} scenarios, ${failed} failed, logs in ${work}/logs"
[[ ${failed} -eq 0 ]]
