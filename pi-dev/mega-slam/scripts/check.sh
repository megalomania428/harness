#!/usr/bin/env bash
# Checks the work tree of the package, the job "pre" of build.yaml: bulge runs it inside
# the image of the recipe. Prints rc=<code> after each step and stops at the first
# failure.
# cspell:ignore pipefail
set -uo pipefail

here=$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd) || exit 1
# shellcheck source=common.sh disable=SC1091
source "${here}/scripts/common.sh"

cd "${here}" || exit 1
run_step versions print_versions
run_step npm-ci npm ci --ignore-scripts --no-audit --no-fund
run_step typecheck npm run typecheck
run_step test npm test
run_step lint npm run lint
