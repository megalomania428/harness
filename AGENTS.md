# AGENTS.md

<!-- cspell:ignore userns gpgsign NOSYSTEM pipefail subshell GOMODCACHE GOCACHE MEGALIPASE gotests cweill aquasec testdata -->

Pi packages of the LLM agent harness, one per `pi-dev/<package>/`, and `bulge` of `golang/`, which tests, packs and releases them by their recipes `build.yaml`. `README.md` describes the layout, the recipe, the commands and variables of `bulge`, the workflows and the releases.

## Running Node

Node runs only inside the image of the recipe, `ghcr.io/megalomania428/node-builder:latest` for `mega-slam`. `bulge` starts a new container for every step and mounts the root of the repository, the cache and a temporary `HOME` at the same paths. The stand runs on the host and starts its containers itself.

- `BULGE_CACHE_DIR` – the cache, `~/.cache/bulge` by default, with the npm cache in its `npm/`.
- `GITHUB_RUN_NUMBER` and `GITHUB_RUN_ATTEMPT` – the version of a draft tarball, `0` by default.
- `GITHUB_REF_TYPE` and both numbers are passed to the steps in containers.

## Checks

The checks of a package are the jobs of its recipe. `bulge deps` downloads the releases they need, `bulge test` runs one job, see «Local runs» of `README.md`. Scripts of `mega-slam` print `rc=<code>` after each step. `check.sh` and `integration.sh` stop at the first failure, `stand.sh` stops at a failed preparation step, but after a failed scenario it runs the rest of the batch and fails at the end.

- `pre` – `scripts/check.sh`:
  1. `npm ci`;
  2. `npm run typecheck` – `tsc` without output files;
  3. `npm test` – `node --test` over `test/*.test.ts`, then the check that every test named in `test/rules.json` has passed;
  4. `npm run lint` – `ts-standard`.
- `pre-integration` – `scripts/integration.sh`: `npm ci`, then `test/integration/*.test.ts` on a terminal Pi in the RPC mode with the provider stub of `test/integration/fixtures/`.
  - Pi and `pi-subagents` of `bulge deps` are installed into one temporary prefix.
  - A skipped or missing test fails it.
- `pre-new-git` – `scripts/new-git.sh`: runs on the host, builds an image with git from Debian sid over `node-builder` and runs `npm ci` and `npm test` in it. It fails when that git is not newer than the one of `node-builder`.
- `post`, `post-stand-2` and `post-stand-3` – the batches of the stand, see «Stand».

Run `pre` before finishing any task that changes the package. `package-lock.json` is committed and `npm ci` follows it. A change of `golang/` or of a recipe takes the Go steps and `bulge check` of the full check.

### Full check

The full check repeats the jobs `tests`, `linters` and `MegaLinter` of `.github/workflows/repo-test.yaml` and the jobs `pre`, `pre-integration` and `pre-new-git` of `mega-slam` over the whole tree, on a separate copy of it, never in the work tree.

It runs on `coder@coding`, in a `tmux` session of your own. Pick the name `harness-check-` with a random suffix and create the session with `tmux new-session -d -s <name>`, which refuses a name already in use. Run the block in it from the root of the work tree:

```bash
(
  set -euo pipefail
  tmp=$(mktemp -d /var/tmp/harness-check.XXXXXX)
  echo "${tmp}"
  rsync -a --exclude=.git --exclude=node_modules --exclude=/.bulge ./ "${tmp}/tree/"
  cd "${tmp}/tree"
  git init -q && git add -A && git -c commit.gpgsign=false commit -qm check
  mod="${HOME}/.cache/bulge/mod"
  mkdir -p "${mod}" "${tmp}/go" "${tmp}/tmp"
  export TMPDIR="${tmp}/tmp"
  podman run --rm --init --network=host --userns=keep-id \
    --name "check-${tmp##*.}-go" -v "${PWD}:${PWD}" -v "${mod}:${mod}" \
    -v "${tmp}/go:${tmp}/go" -v "${tmp}/tmp:${tmp}/tmp" -w "${PWD}" \
    -e TMPDIR="${tmp}/tmp" -e GOMODCACHE="${mod}" \
    -e GOCACHE="${tmp}/go/cache" -e HOME="${tmp}/go" \
    "mirror.gcr.io/library/golang:$(sed -n 's/^go //p' golang/go.mod)" bash -euc '
      go -C golang mod verify
      go -C golang build ./...
      go -C golang vet ./...
      go -C golang test -race -count=1 -timeout=300s ./...
      CGO_ENABLED=0 go -C golang build -o "${HOME}/bulge" ./cmd/bulge'
  "${tmp}/go/bulge" check
  export BULGE_PACKAGE=mega-slam
  "${tmp}/go/bulge" deps
  BULGE_TARGET=pre "${tmp}/go/bulge" test
  BULGE_TARGET=pre-integration "${tmp}/go/bulge" test
  BULGE_TARGET=pre-new-git "${tmp}/go/bulge" test
  rm -rf pi-dev/mega-slam/node_modules .bulge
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
    GITHUB_RUN_ID="check-${tmp##*.}" MEGALIPASE='TRIVY_DB_REPOSITORY TRIVY_TIMEOUT' \
    TRIVY_TIMEOUT=30m TRIVY_DB_REPOSITORY=mirror.gcr.io/aquasec/trivy-db:2 \
    bash "${tmp}/github-actions/megalinter/launch.sh" </dev/null
)
```

The `TRIVY_*` variables are there because the trivy database of ghcr often does not download in time on this host. A network failure of trivy, lychee or a Go download stops the block. It is a failure to download or to reach a host in the output, not a finding of a linter.

1. Open a new subshell with `set -euo pipefail`, set `tmp` to the printed path, repeat all assignments and exports of the block except the one of `tmp`, and enter `${tmp}/tree`.
2. A step is one top-level command of the block, so the `podman run` with the Go checks is one step. Repeat the failed step as a whole, up to three times, with the configuration as it is. Passed steps are not repeated.
3. Run the rest of the block in the same subshell.

The subshell stops at the first failed command, so the check passes only when it ends with code 0 or, after a network failure, the repeated step and all the steps below it have ended with code 0. Keep the output, then remove the directory whose path it printed first and that `tmux` session, both by their exact names; the images and the caches stay.

## Tests

- Explicit user instructions to create tests or test cases, including ones given during the work, are followed for existing and new code and take precedence over the defaults below.
- When existing code changes for a task, existing tests follow the agreed behavior; new tests and cases are added only for the mandatory regression coverage below.
- A failing test means first inspecting the code, its call paths and the cause of the failure. Defects are fixed in the code; an expectation changes only when the agreed behavior made it obsolete.
  - Assertions are never weakened, and tests are never deleted or skipped to get a passing run.
- New code gets tests on explicit request, for especially complex cases at the model's discretion and for the mandatory regression coverage; by default other new code gets none.
- A bug found by a reviewer or expert gets tests of all its scenarios and edge cases that fail before the fix and pass after it; this overrides the limits above.
- Reports state failure causes, findings, reasons for changed expectations, covered regression scenarios and commands with results. Checks that did not run are listed as such.

### Package tests

- Tests use `node:test` and `node:assert/strict`. Tests of `src/<path>.ts` live in `test/<path>.test.ts` with `-` for `/` and without a final `/index`, shared fixtures in `test/helpers.ts`.
  - For example, `src/core/run.ts` is tested in `test/core-run.test.ts` and `src/stages/setup/index.ts` in `test/stages-setup.test.ts`.
  - The run state builder and the fakes of Pi and `pi-subagents` are in `test/run-builder.ts`.
- Git fixtures are temporary repositories under `os.tmpdir()` with `GIT_CONFIG_GLOBAL=/dev/null`, `GIT_CONFIG_NOSYSTEM=1` and a fixed identity, so the configuration of the host cannot break them.
- Tests do not use the internet. The only external programs are `git` and `flock`.
  - The tests of the `tree=` command of `common/report.md` also run `sh` and the utilities of that command: `env`, `sed`, `mktemp` and `rm`.
  - The integration tests of `test/integration/` also run the Pi that `scripts/integration.sh` installed.

### Go tests

- New code of `golang/` gets tests: this is a standing explicit request. They cover decisions and refusals, not every function.
- `github.com/cweill/gotests/gotests@v1.6.0`, installed outside the repository, makes the skeletons for the functions under test and does not change `go.mod`.
- The network, GitHub and podman are replaced: a test HTTP server and a fake `podman` in `PATH`.
- A test with a temporary git repository clears the inherited `GIT_*` variables, as `isolateGit` does.
- Recipes for tests are created in temporary directories, not in `testdata`: `bulge check` would find them there.

### Stand

`pi-dev/mega-slam/stand/` is the stand of the package: scenarios of whole runs on Pi, `pi-subagents` and pi-web of their releases with the provider stub, without a human. `scripts/stand.sh` runs them, see «Stand» in the README of the package; the jobs `post`, `post-stand-2` and `post-stand-3` of its recipe run them in batches on the tarball from the draft.

#### Rules

- The stand runs only on `coder@coding` and in CI.
- Scenarios of the stand are tests: they are never deleted or skipped and are fixed together with the code, as the tests of the package.
- A task whose plan has a stand adds its scenarios to `stand/`; a stand only in the logs of a run does not close the task.
- The framework of the stand is shared: a task adds scenarios and extends the framework instead of copying it into its run.
- The limit on new tests above does not apply to the scenarios of the stand that the plan of a task asks for.

#### Fixtures

- A fixture stage that hosts the scenarios of the core and the watchers, as `stand/fixtures/stage.ts` does, is allowed, like the fakes of `test/run-builder.ts`.
- A scenario of a stage replaces a neighbor stage by a fixture only while the real stage is missing; once the stage appears, the scenario moves to the real code.

#### Layout

- One scenario is one test file `stand/<area>/<name>.<driver>.test.ts` and runs in its own container.
  - The body of the scenario lives in its file, or in `stand/<area>/helpers.ts` when several scenarios share it; the file of the other driver imports it, and only the file `scripts/stand.sh` runs registers its test.
  - Parts shared by the scenarios of an area live in `stand/<area>/helpers.ts`.
  - Only `**/*.test.ts` are excluded from jscpd and DevSkim: `helpers.ts`, `stand/lib/` and `stand/fixtures/` are linted as the test helpers of the package.
  - A finding of DevSkim on a local address takes a `DevSkim: ignore` comment on its line.
- `stand/durations.json` holds the measured durations that `--batch` balances by; `--record` updates them after a run.
- A task that adds or changes scenarios records their durations with `--record`.
  - When a batch outgrows the `timeout` of `post`, the task adds a job to the recipe `pi-dev/mega-slam/build.yaml`.
  - Every job of `post` then gets the new number of batches in its `--batch <k>/<n>`.
- The stand takes the tarballs of `bulge deps` and of `bulge pack` or `bulge fetch`.
- The stand prepares its prefix over the network and runs podman, tmux and pi-web: the limits of «Package tests» on the internet and external programs do not cover it.

## Package `mega-slam`: layout and file ownership

The stages of the regulation are developed by parallel runs, the tasks 040–210 of the `mega-slam` plans `20261224-*`. Each run changes only its own files and only adds to the shared ones.

### Owners

- Task 10, the run library: `src/index.ts`, `errors.ts`, `git.ts`, `lock.ts`, `paths.ts`, `run-dir.ts`, `worktree.ts`, `snapshot.ts`, `review-bundle.ts`, `spec-files.ts`, `precedents.ts`, `commit.ts`.
- Task 20, the role templates: `src/templates.ts` and `src/templates/`, except the directories of the tasks below.
- Task 30, the core: `src/extension.ts`, `src/core/`, `src/stages/setup/`, `src/templates/common/`, `src/templates/setup/`, `test/run-builder.ts`, `test/integration/` and `scripts/integration.sh`.
- A stage owns `src/stages/<stage>/`, `test/stages-<stage>*.test.ts` and `src/templates/<stage>/` with `answers.ts`: `inspection` is tasks 040–050, `spec-review` 060–100, `execution` 110–150.
- Task 260, the end-to-end run in the terminal: `src/stages/inspection/consult.ts` and `stand/end-to-end/`; it may change any file of the package.
- Task 270, the end-to-end run in pi-web: `src/coordinator/stall.ts` and the web scenarios of `stand/end-to-end/`; it may change any file of the package.
- Tasks 160–170 own `src/watch/` and `src/templates/watch/`, tasks 180–210 `src/coordinator/`.
- The framework of the stand is shared, a task only adds to it: `stand/lib/`, `stand/fixtures/`, `stand/durations.json` and `scripts/stand.sh`.
- The scenarios of the stand and their `helpers.ts` belong to the owner of their area: `stand/core/` to task 30, `stand/<stage>/` to the stage, `stand/watch/` to tasks 160–170, `stand/coordinator/` to tasks 180–210.
- Tasks 220–230, the tool of the coordinator, share `src/coordinator/` and `stand/coordinator/` with tasks 180–210.
- `src/stages/architect-checks.ts` holds the checks of the files an architect answer names, shared by stages 1–4: task 080 made it, the stage tasks only add to it.

### Rules of the stages

- A stage implements `Stage` of `src/core/stage.ts` and reaches agents, the human and the run files only through `StageContext`.
  - The core enters the stages in `STAGE_ORDER` and passes the result of one stage to the next; without a registered module the run waits for it.
  - Requests, questions, forms and stops of a handler take place after it returns, saved with its new data.
  - A handler that exits may only stop agents; the open requests, queued effects and forms of the stage end with the exit.
  - Other side effects of a handler must bear a repeat after a restart.
  - `test/run-builder.ts` builds a run at any point for the tests of a stage: a ready spec with its SHA256, an approved spec, a working agent.
- Shared files only take additions: the stage line of `src/stages/registry.ts`, sections of `README.md` and of this file, `words` of `.megalinter/.cspell.json`. A conflict keeps both additions.
- A task may add a hook, a subcommand or a state field to `src/core/` and `src/extension.ts` without changing their behavior; conflicting additions keep both.
- A task asks the user instead of changing the behavior of the core, `src/templates/common/` with the spec form inserts of `common/variants/`, or the dependencies in `package.json`.
- A task that adds, changes or drops a rule of the regulation does the same in `test/rules.json` and in the marks of the templates, see «Role templates» in the README of the package.
  - The mark of a list item is a line of its own right after the text of the item, with the indent of that text and before the nested items. The mark of a paragraph is a line before it, between blank lines.
  - A new rule takes the next number; a dropped one moves to `dropped` with a reason and the date, and its number is never reused.
  - When two runs take the same number, the one merged later gives its rules the next free numbers, in the table and in the marks.
  - A renamed or removed test or scenario is updated in the rules that name it.
- `inspection` hands `inspect`, `precedents` and `consult` of its architect to `RESEARCH` of `src/stages/inspection/research.ts`; task 050 and the end-to-end task add their handlers there.
- Stage 3 hands its actions to the same table.

## Code style

- TypeScript is checked by `ts-standard` and `tsc` of the package; lines are up to 90 characters, indented with two spaces.
- Comments and documentation are in US English. A comment explains why, not what the code does.
- Role templates under `pi-dev/mega-slam/src/templates/` and the rule texts of its `test/rules.json` are in Russian, like the skill they come from.
- The main Git branch is `master`.
- Words unknown to cspell in new file names go to `words` in `.megalinter/.cspell.json`; words in file content go to a `cspell:ignore` comment in that file.
