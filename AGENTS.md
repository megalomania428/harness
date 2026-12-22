# AGENTS.md

<!-- cspell:ignore userns gpgsign NOSYSTEM pipefail subshell -->

Pi packages of the LLM agent harness, one per `pi-dev/<package>/`; `README.md` describes the layout, the installation and the releases.

## Running Node

Node runs only inside the image `ghcr.io/megalomania428/node-builder:latest`. `pi-dev/mega-slam/scripts/check.sh` pulls it and runs itself there through `podman run --rm --init --network=host --userns=keep-id`, mounting the package, the caches and a temporary `HOME` at the same paths. Variables:

- `MS_IMAGE` – image, default `ghcr.io/megalomania428/node-builder:latest`;
- `MS_CACHE_DIR` – npm cache, default `~/.cache/mega-slam`;
- `MS_OUT_DIR` – directory of the tarball, default `out/` of the package.

## Checks

`pi-dev/mega-slam/scripts/check.sh` runs every check of the CI job `tests` in order, prints `rc=<code>` after each step and stops at the first failure:

1. `npm ci`;
2. `npm run typecheck` – `tsc` without output files;
3. `npm test` – `node --test` over `test/*.test.ts`;
4. `npm run lint` – `ts-standard`;
5. `npm pack`, renamed to `mega-slam-<version>.tgz`, the name of the release asset.

Run it before finishing any task. `package-lock.json` is committed and `npm ci` follows it.

### Full check

The full check repeats the jobs `tests`, `linters` and `MegaLinter` of `.github/workflows/repo-test.yaml` over the whole tree, on a separate copy of it, never in the work tree. On `coder@coding`, in a `tmux` session of your own: pick the name `harness-check-` with a random suffix, create the session with `tmux new-session -d -s <name>`, which refuses a name already in use, and run the block in it from the root of the work tree:

```bash
(
  set -euo pipefail
  tmp=$(mktemp -d /var/tmp/harness-check.XXXXXX)
  echo "${tmp}"
  rsync -a --exclude=.git --exclude=node_modules --exclude=/pi-dev/mega-slam/out \
    ./ "${tmp}/tree/"
  cd "${tmp}/tree"
  git init -q && git add -A && git -c commit.gpgsign=false commit -qm check
  pi-dev/mega-slam/scripts/check.sh
  rm -rf pi-dev/mega-slam/node_modules pi-dev/mega-slam/out
  base=https://raw.githubusercontent.com/megalomania428/container-images/refs/heads/master
  curl -fsSL -o "${tmp}/check-linters.sh" \
    "${base}/sources/linters-ubuntu-22_04/check-dir.sh"
  CONT_NAME="check-${tmp##*.}-linters" bash "${tmp}/check-linters.sh"
  curl -fsSL -o "${tmp}/check-ansible.sh" "${base}/_shared/install/ansible/check-dir.sh"
  CONT_NAME="check-${tmp##*.}-ansible" bash "${tmp}/check-ansible.sh"
  git clone -q --depth 1 https://github.com/megalomania428/github-actions \
    "${tmp}/github-actions"
  mkdir "${tmp}/runner"
  GITHUB_WORKSPACE="${tmp}/tree" RUNNER_TEMP="${tmp}/runner" \
    GITHUB_RUN_ID="check-${tmp##*.}" \
    bash "${tmp}/github-actions/megalinter/launch.sh" </dev/null
)
```

The subshell stops at the first failed command, so the check passes only when it ends with code 0. Keep the output, then remove the directory whose path it printed first and that `tmux` session, both by their exact names; the images stay as a cache.

## Tests

- Explicit user instructions to create tests or test cases, including ones given during the work, are followed for existing and new code and take precedence over the defaults below.
- When existing code changes for a task, existing tests follow the agreed behavior; new tests and cases are added only for the mandatory regression coverage below.
- A failing test means first inspecting the code, its call paths and the cause of the failure. Defects are fixed in the code; an expectation changes only when the agreed behavior made it obsolete.
  - Assertions are never weakened, and tests are never deleted or skipped to get a passing run.
- New code gets tests on explicit request, for especially complex cases at the model's discretion and for the mandatory regression coverage; by default other new code gets none.
- A bug found by a reviewer or expert gets tests of all its scenarios and edge cases that fail before the fix and pass after it; this overrides the limits above.
- Reports state failure causes, findings, reasons for changed expectations, covered regression scenarios and commands with results. Checks that did not run are listed as such.

### Package tests

- Tests use `node:test` and `node:assert/strict`. Tests of `src/<module>.ts` live in `test/<module>.test.ts`, shared fixtures in `test/helpers.ts`.
- Git fixtures are temporary repositories under `os.tmpdir()` with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and a fixed identity, so the configuration of the host cannot break them.
- Tests do not use the internet. The only external programs are `git` and `flock`.

## Code style

- TypeScript is checked by `ts-standard` and `tsc` of the package; lines are up to 90 characters, indented with two spaces.
- Comments and documentation are in US English. A comment explains why, not what the code does.
- Role templates under `pi-dev/mega-slam/src/templates/` and the rule texts of its `trace.json` are in Russian, like the skill they come from.
- The main Git branch is `master`.
- Words unknown to cspell in new file names go to `words` in `.megalinter/.cspell.json`; words in file content go to a `cspell:ignore` comment in that file.
