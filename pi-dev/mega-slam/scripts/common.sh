#!/usr/bin/env bash
# The steps shared by the scripts of the package, which source this file.

run_step() {
  local label=$1 code=0
  shift
  echo "== ${label}"
  "$@" || code=$?
  echo "rc=${code}"
  [[ ${code} -eq 0 ]] || exit "${code}"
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
