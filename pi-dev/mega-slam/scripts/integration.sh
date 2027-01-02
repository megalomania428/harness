#!/usr/bin/env bash
# The job "pre-integration" of build.yaml, which bulge runs inside the image of the
# recipe: test/integration/ on Pi and pi-subagents of BULGE_DEPS_DIR with the provider
# stub.
# cspell:ignore pipefail subagents
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=common.sh disable=SC1091
source "${here}/scripts/common.sh"

deps=${BULGE_DEPS_DIR:?set by bulge test}
cd "${here}" || exit 1
work=$(mktemp -d) || exit 1
modules=${work}/prefix/node_modules
export MS_PI_ROOT="${modules}/@earendil-works/pi-coding-agent"
export MS_SUBAGENTS_ROOT="${modules}/@raven428/pi-subagents"
run_step npm-ci npm ci --ignore-scripts --no-audit --no-fund
run_step prefix install_prefix "${work}/prefix" "${deps}/pi.tgz" "${deps}/subagents.tgz"
run_step integration run_tests "${work}/tap.txt" 'test/integration/*.test.ts'
