#!/usr/bin/env bash
# cspell:ignore ABRT Acquire Containerfile containerfile endgroup mktemp
# cspell:ignore pipefail Retries sessiond subagents userns XXXXXX
# Runs the stand of the package: the scenarios of stand/ on the tarball BULGE_TARBALL with
# the dependencies of BULGE_DEPS_DIR. Arguments and variables: "Stand" in README.md.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=common.sh disable=SC1091
source "${here}/scripts/common.sh"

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

select_scenarios() {
  node stand/lib/plan.ts select "${batch}" "${selectors[@]}" >"${MS_STAND_WORK}/list"
}

# The containers start this script again in the directory of the package.
case ${MS_STAND_INSIDE:-} in
prepare)
  run_step prefix install_prefix "${MS_STAND_WORK}/prefix" \
    "${BULGE_DEPS_DIR}"/{pi,subagents,web}.tgz "${BULGE_TARBALL}"
  run_step select select_scenarios
  exit 0
  ;;
scenario)
  run_tests "${HOME}/tap.txt" "stand/${selectors[0]}"
  exit
  ;;
record)
  node stand/lib/plan.ts record "${MS_STAND_WORK}/durations.tsv"
  exit
  ;;
esac

# The work tree never stands in for a missing tarball: the run would test other files.
deps=${BULGE_DEPS_DIR:-}
tarball=${BULGE_TARBALL:-}
for file in "${tarball}" "${deps:+${deps}/pi.tgz}" "${deps:+${deps}/subagents.tgz}" \
  "${deps:+${deps}/web.tgz}"; do
  [[ ! -f ${file} ]] || continue
  cat >&2 <<'EOF'
stand: BULGE_TARBALL names no file or BULGE_DEPS_DIR lacks pi.tgz, subagents.tgz or
web.tgz. In the root of the repository, with bulge pack again after a change of src/:
  BULGE_PACKAGE=mega-slam bulge deps
  BULGE_PACKAGE=mega-slam bulge pack
  BULGE_PACKAGE=mega-slam BULGE_TARGET=post bulge test
Chosen scenarios, with the path that bulge pack prints:
  BULGE_DEPS_DIR=.bulge/deps/mega-slam BULGE_TARBALL=<path> \
    pi-dev/mega-slam/scripts/stand.sh core
EOF
  exit 2
done
deps=$(cd "${deps}" && pwd -P) || exit 1
tarball=$(cd "$(dirname "${tarball}")" && pwd -P)/${tarball##*/} || exit 1

image=${MS_IMAGE:-ghcr.io/megalomania428/node-builder:latest}
parallel=${MS_STAND_JOBS:-4}
if [[ ! ${parallel} =~ ^[1-9][0-9]*$ ]]; then
  echo "MS_STAND_JOBS takes a positive integer, not ${parallel}" >&2
  exit 2
fi
limit=${MS_STAND_TIMEOUT:-900}
npm_cache=${BULGE_CACHE_DIR:-${HOME}/.cache/bulge}
mkdir -p "${npm_cache}/npm" || exit 1
npm_cache=$(cd "${npm_cache}" && pwd) || exit 1
if [[ -n ${MS_STAND_DIR:-} ]]; then
  mkdir "${MS_STAND_DIR}" || exit 1
  work=$(cd "${MS_STAND_DIR}" && pwd -P) || exit 1
else
  work=$(mktemp -d "${TMPDIR:-/tmp}/mega-slam-stand.XXXXXX") || exit 1
  work=$(cd "${work}" && pwd -P) || exit 1
fi
# The socket <work>/runs/<n>/stand-XXXXXX/data/sessiond.sock of pi-web fits 107 bytes:
# 38 and the digits of n past <work>, two assumed here. A colon splits podman volumes, a
# space the command of the TUI driver.
if [[ ${#work} -gt 67 || ! ${work} =~ ^[A-Za-z0-9._/+-]+$ ]]; then
  echo "stand: ${work}: at most 67 characters of [A-Za-z0-9._/+-]" >&2
  rmdir -- "${work}"
  exit 2
fi
label=mega-slam-stand-${GITHUB_RUN_ID:-$$}-${RANDOM}
echo "stand: ${work}, containers ${label}-*"
names=("${label}-prepare" "${label}-record")
# The removal repeats until it succeeds with no podman client left: a signal may come
# before a client has created its container. bulge kills the step 30 s after the signal.
# Containers that may remain fail the run.
cleanup() {
  local end=$((SECONDS + 25)) left clients clean=0
  trap '' INT QUIT ABRT TERM
  while left=$((end - SECONDS)) && [[ ${left} -gt 0 ]]; do
    clients=$(jobs -rp)
    if timeout --signal=KILL "${left}" \
      podman rm --force --ignore --time 0 "${names[@]}" >/dev/null 2>&1 &&
      [[ -z ${clients} ]]; then
      clean=1
      break
    fi
    sleep 0.2
  done
  [[ -n ${MS_STAND_DIR:-} ]] || rm -rf -- "${work}"
  [[ ${clean} -eq 1 ]] && return
  echo "stand: containers ${label}-* may remain" >&2
  exit 1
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
# tmux is built into the stand image, so no scenario goes to the Debian mirror. As a file
# of the tree the Containerfile would pass for a product image with the image linters.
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

# No container sees src/ and node_modules of the work tree.
common=(--rm --init --userns=keep-id -v "${here}/stand:${here}/stand"
  -v "${here}/scripts:${here}/scripts:ro"
  -v "${here}/package.json:${here}/package.json:ro"
  -v "${npm_cache}:${npm_cache}" -v "${work}:${work}" -w "${here}"
  -e MS_STAND_WORK="${work}" -e MS_STAND_JOBS="${parallel}"
  -e npm_config_cache="${npm_cache}/npm")
run_container() {
  local time_limit=$1 name=$2 code=0
  shift 2
  # The function runs in the background. The trap keeps its shell alive after a signal
  # to remove a container that the client has created meanwhile.
  trap : INT QUIT ABRT TERM
  # --foreground keeps the client in the group of the script: a signal to it reaches both.
  timeout --foreground --kill-after=30 "${time_limit}" \
    podman run --name "${name}" "${common[@]}" "$@" || code=$?
  # A hung removal ends in 20 s: the cleanup at the exit repeats it by the name.
  timeout --signal=KILL 20 podman rm --force --ignore --time 0 "${name}" >/dev/null 2>&1
  return "${code}"
}
# A signal interrupts wait at once, while a foreground command delays the trap.
await_container() {
  run_container "$@" &
  wait "$!"
}
mkdir -p "${work}/home" "${work}/runs" "${work}/logs" || exit 1
args=(--batch "${batch}" "${selectors[@]}")
run_step prepare await_container 0 "${label}-prepare" --network=host \
  -v "${deps}:${deps}:ro" -v "${tarball}:${tarball}:ro" -e MS_STAND_INSIDE=prepare \
  -e BULGE_DEPS_DIR="${deps}" -e BULGE_TARBALL="${tarball}" \
  -e HOME="${work}/home" -e TMPDIR="${work}/home" "${tag}" \
  bash "${here}/scripts/stand.sh" "${args[@]}"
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
  names+=("${label}-${n}")
done

# One scenario in its container, with its own home; the time and the code go to files.
launch() {
  local n=$1 path=${scenarios[$1]} home=${work}/runs/$1 start code=0
  mkdir -p "${home}"
  start=$(date +%s)
  # With a loopback alone parallel ports cannot collide and the internet is out of reach.
  run_container "${limit}" "${label}-${n}" --network=none \
    -e MS_STAND_INSIDE=scenario -e MS_STAND_PREFIX="${work}/prefix" \
    -e MS_STAND_SCENARIO="${here}/stand/${path}" \
    -e HOME="${home}" -e TMPDIR="${home}" "${tag}" \
    bash "${here}/scripts/stand.sh" "${path}" >"${work}/logs/${n}.log" 2>&1 || code=$?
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
  run_step record await_container 0 "${label}-record" --network=none \
    -e MS_STAND_INSIDE=record -e HOME="${work}/home" -e TMPDIR="${work}/home" "${tag}" \
    bash "${here}/scripts/stand.sh"
fi
echo "== stand: ${#scenarios[@]} scenarios, ${failed} failed, logs in ${work}/logs"
[[ ${failed} -eq 0 ]]
