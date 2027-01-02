#!/usr/bin/env bash
# cspell:ignore ABRT Containerfile
# The steps shared by the scripts of the package, which source this file.

run_step() {
  local label=$1 code=0
  shift
  echo "== ${label}"
  "$@" || code=$?
  echo "rc=${code}"
  [[ ${code} -eq 0 ]] || exit "${code}"
}

# The jobs differ in git, so the log of each names its version.
print_versions() {
  git --version && node --version
}

# One prefix, as a user installs the tarballs: the Pi among them satisfies the peer
# dependencies of the rest, so npm takes no other Pi from the registry.
install_prefix() (
  prefix=$1
  shift
  mkdir -p "${prefix}" && cd "${prefix}" && npm init -y >/dev/null || return 1
  # The dependencies come from the network.
  for attempt in 1 2 3; do
    npm add --no-audit --no-fund "$@" && return 0
    echo "prefix: attempt ${attempt} of 3 failed" >&2
    [[ ${attempt} -eq 3 ]] || sleep 10
  done
  return 1
)

# node --test passes with a skipped test or none at all; this does not.
run_tests() {
  local tap=$1
  shift
  node --test --test-reporter=spec --test-reporter-destination=stdout \
    --test-reporter=tap --test-reporter-destination="${tap}" "$@" || return 1
  grep -qx '# fail 0' "${tap}" && grep -qx '# skipped 0' "${tap}" &&
    grep -qx '# todo 0' "${tap}" && grep -Eqx '# pass [1-9][0-9]*' "${tap}"
}

# Falls back to the local image when the registry fails.
pull_image() {
  local attempt
  for attempt in 1 2 3 4; do
    podman pull --quiet "$1" >/dev/null && return 0
    [[ ${attempt} -lt 4 ]] && sleep 5
  done
  podman image exists "$1"
}

# Takes the tag, the text of the Containerfile, a work directory and options of podman
# build. As a file of the tree the Containerfile would pass for a product image with the
# image linters.
build_image() {
  local tag=$1 text=$2 dir=$3
  shift 3
  mkdir -p "${dir}/image" && printf '%s' "${text}" >"${dir}/Containerfile" &&
    podman build --quiet "$@" -t "${tag}" -f "${dir}/Containerfile" "${dir}/image" \
      >/dev/null
}

# Takes the limit in seconds, 0 for none, the name and the arguments of podman run.
run_container() {
  local time_limit=$1 name=$2 code=0
  shift 2
  # The function runs in the background. The trap keeps its shell alive after a signal
  # to remove a container that the client has created meanwhile.
  trap : INT QUIT ABRT TERM
  # --foreground keeps the client in the group of the script: a signal to it reaches both.
  timeout --foreground --kill-after=30 "${time_limit}" \
    podman run --name "${name}" "$@" || code=$?
  # A hung removal ends in 20 s: the cleanup at the exit repeats it by the name.
  timeout --signal=KILL 20 podman rm --force --ignore --time 0 "${name}" >/dev/null 2>&1
  return "${code}"
}

# A signal interrupts wait at once, while a foreground command delays the trap.
await_container() {
  run_container "$@" &
  wait "$!"
}

# Removes containers by name until the time of SECONDS in the first argument. It repeats
# until no podman client is left: a signal may come before a client has created its
# container.
remove_containers() {
  local end=$1 left clients
  shift
  while left=$((end - SECONDS)) && [[ ${left} -gt 0 ]]; do
    clients=$(jobs -rp)
    timeout --signal=KILL "${left}" \
      podman rm --force --ignore --time 0 "$@" >/dev/null 2>&1 &&
      [[ -z ${clients} ]] && return 0
    sleep 0.2
  done
  return 1
}
