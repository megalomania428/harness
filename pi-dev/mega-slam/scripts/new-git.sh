#!/usr/bin/env bash
# cspell:ignore ABRT Acquire buildah containerfile mktemp pipefail Retries unshare userns
# cspell:ignore XXXXXX
# The job "pre-new-git" of build.yaml, which bulge runs on the host: npm test in the image
# of the recipe with git from Debian sid. The version is not pinned, so the job meets a
# change of git before the users do.
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=common.sh disable=SC1091
source "${here}/scripts/common.sh"

newer_git() {
  local old new last
  old=$(cat /etc/base-git-version) || return 1
  new=$(git --version) || return 1
  last=$(printf '%s\n%s\n' "${old}" "${new}" | sort -V | tail -n 1) || return 1
  echo "recipe image: ${old}, this image: ${new}"
  [[ ${new} != "${old}" && ${new} == "${last}" ]] && return
  echo 'new-git: git is not newer than in the recipe image, the job would repeat pre' >&2
  return 1
}

# The container starts this script again in the directory of the package.
if [[ -n ${MS_NEW_GIT_INSIDE:-} ]]; then
  run_step versions print_versions
  run_step newer-git newer_git
  run_step npm-ci npm ci --ignore-scripts --no-audit --no-fund
  run_step test npm test
  exit 0
fi

image=${MS_IMAGE:-ghcr.io/megalomania428/node-builder:latest}
cache=${BULGE_CACHE_DIR:-${HOME}/.cache/bulge}
mkdir -p "${cache}/npm" || exit 1
cache=$(cd "${cache}" && pwd) || exit 1
# Not "label": the trap of an exit inside run_step sees the local of that name.
run=mega-slam-new-git-${GITHUB_RUN_ID:-$$}-${RANDOM}
tag=localhost/${run} # DevSkim: ignore DS162092
work=$(mktemp -d "${TMPDIR:-/tmp}/mega-slam-new-git.XXXXXX") || exit 1
work=$(cd "${work}" && pwd -P) || exit 1
echo "new-git: ${work}, image and container ${run}"
# buildah names the container of a build after the base image, so the base has a tag of
# this run. bulge kills the step 30 s after the signal.
cleanup() {
  local clean=1 end=$((SECONDS + 27))
  trap '' INT QUIT ABRT TERM
  remove_containers "$((SECONDS + 15))" "${run}" "${run}-base-working-container" ||
    clean=0
  # The removal of the directory keeps at least 7 s, whatever the rounding of SECONDS.
  timeout --signal=KILL "$((end - SECONDS - 8))" \
    podman rmi --ignore "${tag}" "${tag}-base" >/dev/null || clean=0
  # A plain rm cannot enter the directories of an interrupted build. On a loaded host the
  # removal takes seconds, so it gets all the time left.
  timeout --signal=KILL "$((end - SECONDS))" podman unshare rm -rf -- "${work}" || clean=0
  [[ ${clean} -eq 1 ]] && return
  echo "new-git: ${work}, containers or images ${run}* may remain" >&2
  exit 1
}
trap cleanup EXIT
trap 'exit 1' INT QUIT ABRT TERM

containerfile="FROM ${tag}-base
RUN git --version >/etc/base-git-version && \\
  echo 'deb https://deb.debian.org/debian sid main' \\
    >/etc/apt/sources.list.d/sid.list && \\
  apt-get update -o Acquire::Retries=3 && apt-get install -y -t sid \\
  --no-install-recommends -o Acquire::Retries=3 git && apt-get clean && \\
  rm -rf /var/lib/apt/lists/*
"
mkdir -p "${work}/home" "${work}/tmp" || exit 1
run_step pull pull_image "${image}"
run_step base podman tag "${image}" "${tag}-base"
# A cached layer would keep an old git. An interrupted build with layers leaves containers
# and images without a name.
TMPDIR="${work}/tmp" run_step image build_image "${tag}" "${containerfile}" "${work}" \
  --no-cache --pull=never --layers=false
run_step tests await_container 0 "${run}" --rm --init --userns=keep-id --network=host \
  -v "${here}:${here}" -v "${cache}:${cache}" -v "${work}:${work}" -w "${here}" \
  -e MS_NEW_GIT_INSIDE=1 -e HOME="${work}/home" -e TMPDIR="${work}/home" \
  -e npm_config_cache="${cache}/npm" "${tag}" bash "${here}/scripts/new-git.sh"
