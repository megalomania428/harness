# Some LLM harness tools

<!-- cspell:ignore pipefail -->

Pi packages and tools of the LLM agent harness.

## Layout

- `pi-dev/<package>/` – one Pi package per directory, the way `/workspace/github/pi-dev` keeps Pi, pi-web and extensions side by side.
- `pi-dev/mega-slam/` – `@raven428/mega-slam`, the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles. See its [README](pi-dev/mega-slam/README.md).
- `golang/` – `bulge`, the utility that tests, packs and releases every package with a recipe `build.yaml` next to its `package.json`.
- `.bulge/` – the ignored work directory of `bulge`: `deps/<package>/` and `out/<package>/`.
- `.github/workflows/build.yaml` – chooses the packages and prepares the draft or the release; `bulge-package.yaml` is the chain of one package.
- `.github/actions/setup-bulge/` – installs Go and builds `bulge` for the jobs of both.
- `.github/workflows/repo-test.yaml` – the Go tests and `bulge check` in the job `tests`, the linters in `linters` and `MegaLinter`. The tests of the packages run only in `build.yaml`.
- `.megalinter/` – overrides of the shared MegaLinter configs.

## Installation

Packages are released as tarballs of GitHub releases, not published to npm. For `mega-slam`:

```bash
base='https://github.com/megalomania428/harness/releases/download'
npm i -g "${base}/mega-slam-v0.1.0/mega-slam-0_1_0.tgz"
npm root -g
```

Then add the absolute path `<npm root -g>/@raven428/mega-slam` to `packages` in `settings.json` of the agent profile and restart Pi.

The extension needs `@raven428/pi-subagents` `0.69.0-p011` or later in the same profile and Pi `0.85.1`. It registers its model provider while Pi starts, so it works from the profile only. `/mega-slam <task or plan path>` starts a run, see the [README](pi-dev/mega-slam/README.md) of the package.

## Adding a package

A package is a directory at any depth with `package.json` and `build.yaml`; the workflows stay as they are.

1. Name the directory with `a-z`, `0-9`, `_` and `-`, a letter or a digit first. The name is the package in `bulge` and the prefix of its tags, so it is unique in the repository.
2. Set `name` and `version` in `package.json`. The version is SemVer without `+` metadata and without `dev` as a part of its prerelease.
3. Write the recipe and run `bulge check`.
4. Add the `TAG4REL` of the package to «Releases and drafts».

## Recipe

```yaml
---
# Required: the image of the packing and of the steps without host.
image: ghcr.io/megalomania428/node-builder:latest
# Optional paths and globs from the root of the repository.
shared: [tools/common, "configs/**/*.json"]
# Optional tarballs of GitHub releases the tests need.
deps:
  - name: pi
    repo: megalomania428/update-graves
    tag: pi-v0.85.1p004
    asset: pi-0_85_1-p004.tgz
tests:
  # Before the packing, on the work tree.
  pre:
    timeout: 15
    steps:
      - bash scripts/check.sh
    jobs:
      - name: integration
        steps:
          - bash scripts/integration.sh
  # After the upload, on the tarball from the draft.
  post:
    host: true
    runner: ubuntu-24.04
    steps:
      - bash scripts/stand.sh --batch 1/2
    jobs:
      - name: stand-2
        steps:
          - bash scripts/stand.sh --batch 2/2
```

- `tests`, `pre`, `post`, `jobs`, `deps` and `shared` are optional; a section and a job need `steps`.
- The steps of a section are the job `pre` or `post`, an item of `jobs` is `pre-<name>` or `post-<name>`. All jobs of a section run in parallel, each on its own runner.
- `runner` is `ubuntu-24.04` by default, `timeout` – 22 minutes, from 1 to 360.
- `host: true` runs the steps on the runner itself instead of a container.
- A job inherits `runner`, `timeout`, `image` and `host` of its section.
  - Its own `image` or `host: false` cancels the inherited `host`.
  - `host: true` next to `image` on one level is an error.
- `shared` – files outside the package whose change builds it in a pull request. A path covers everything below it, `**` is a whole segment for any number of levels.
- `deps` – `name` is the file `<name>.tgz` for the steps, `repo` is `owner/name`, `tag` holds `v` with a digit, `asset` is a `.tgz`.
  - The name of an `asset` holds the version after a hyphen, `-<digit>`, like `pi-0_85_1-p004.tgz`.
  - Without it the weekly and the manual run do not find the latest release. `bulge check` does not verify this yet.
- An unknown field, a repeated key, an empty value, an alias, a merge key and a second document are errors with the file and the field.

### Environment of the steps

Every step is `bash -euo pipefail` in the directory of the package, in a new container of the image unless `host` is set. The steps of a job run one by one until the first failure. `GH_TOKEN` never reaches them.

- `BULGE_PACKAGE_DIR` – the directory of the package.
- `BULGE_DEPS_DIR` – the directory with `<name>.tgz` of every dependency.
- `BULGE_CACHE_DIR` – the cache, with the npm cache in its `npm/`.
- `BULGE_TARBALL` – the tarball under test, only in `post`.

## bulge

### Commands

`bulge` takes one command, finds the root of the repository by git and returns 0, 1 for an error or 2 for a wrong command. Outputs go to `GITHUB_OUTPUT`, or to stdout without it.

- `check` – checks all recipes.
- `matrix` – chooses the packages for the event; outputs `packages`, `has_packages`, `mode` and `tag`.
- `ensure-release` – creates or updates the draft or the release; output `release_id`.
- `deps` – downloads the dependencies into `.bulge/deps/<package>/`.
- `pack` – packs the tarball into `.bulge/out/<package>/` and prints its path.
- `upload` – uploads that tarball; output `asset`.
- `fetch` – downloads the tarball from the draft back into `.bulge/out/<package>/`.
- `test` – runs the steps of one job; needs the files of `deps`, and for `post` also the tarball.

### Variables

- `BULGE_PACKAGES` – names separated by spaces or commas for `matrix`, all packages when empty. Only for a manual or a local run, an error on other events.
- `BULGE_PACKAGE` – the package of `deps`, `pack`, `upload`, `fetch` and `test`.
- `BULGE_TARGET` – the job of `test`: `pre`, `pre-<name>`, `post` or `post-<name>`.
- `BULGE_MODE` – `draft`, the default, or `release` for `pack`, `upload`, `fetch` and `ensure-release`; `fetch` takes only `draft`.
- `BULGE_DEPS` – `deps` of the package from `matrix` as JSON, the versions of the recipe when empty.
- `BULGE_RELEASE_ID` – `release_id` for `upload` and `fetch`.
- `BULGE_ASSET` – `asset` for `fetch`.
- `BULGE_CACHE_DIR` – the cache of `pack` and `test`, `~/.cache/bulge` by default.
- `BULGE_DRY_RUN=1` – `ensure-release`, `upload` and `fetch` only print their actions: no write to GitHub, no download, no LLM. It does not affect `matrix`, `deps`, `pack` and `test`.
- `GH_TOKEN` – the token of GitHub, required by `ensure-release`, `upload` and `fetch` except in a dry run.
  - `matrix` requires it in Actions on a weekly or manual run when a chosen package has `deps`.
  - Without it `deps` reads public releases within the anonymous limit.
  - A local `matrix` takes the versions of the recipe and needs no token.

`ensure-release` reads more variables for the notes of a release, only with `BULGE_MODE=release`:

- `LLM_URL`, `LLM_NAME` and `LLM_KEY` – the URL, name and key of the model. Without any of them the notes are the list of commits.
- `LLM_API` – the API of the provider, `openai-responses` by default.
- `LLM_LVL` – the thinking level, `max` by default.
- `LLM_EFF` and `LLM_RSN` – whether the model takes a reasoning effort and reasons, `true` by default.
- `LLM_CTX` and `LLM_MAX` – the context window and the output limit in tokens, `1000000` and `131072` by default.
- `LLM_RETRIES` – the retries of a request with `NOTES_EXTENSIONS`, `111` by default.
- `SEARCH_MCP_URL` with `SEARCH_MCP_KEY` and `FETCH_MCP_URL` with `FETCH_MCP_KEY` – optional servers. One without its URL or key is left out.
- `NOTES_TIMEOUT` – minutes for all calls of the model, `25` by default and for a value that is not a positive number.
- `NOTES_IMAGE` – the image of the model, `ghcr.io/megalomania428/review-pi_dev:latest` by default.
- `NOTES_EXTENSIONS` – the directory of `log.ts` and `retry.ts`, absolute or from the root of the repository; none by default.

### Local runs

Podman runs the containers; Node is needed only in the image. From the root of the repository:

```bash
go -C golang build -o ../.bulge/bulge ./cmd/bulge
export BULGE_PACKAGE=mega-slam
.bulge/bulge deps
BULGE_TARGET=pre .bulge/bulge test
.bulge/bulge pack
BULGE_TARGET=post .bulge/bulge test
```

- Run a long `bulge test` in `tmux`. When its terminal is lost, `bulge` dies, but a step with `host` and its containers keep working.
- In a container git does not work on a linked worktree: its git directory lies outside the mounted root.

## Workflows

`build.yaml` builds the chosen packages side by side, and the failure of one does not stop another. Nothing is passed through Actions artifacts.

- A pull request builds the changed packages and those whose `shared` is touched, on the pinned `deps`.
  - A change of `golang/`, `.github/actions/`, `build.yaml` or `bulge-*.yaml` in `.github/workflows/` builds all of them.
  - Pull requests from forks and dependabot run no job of `build.yaml`.
- A tag `<package>-v<version>` packs and releases this package without tests.
  - The release is published before `build`, so a failed `build` can leave it without a tarball or with the old one.
  - A rerun of the failed jobs uploads the tarball into the same release.
- Every Monday all packages are built on the latest releases of their `deps`, found once per run. GitHub mails a failure of the weekly run to the author of its schedule.
- A manual run does the same for the packages of its input `packages`, all of them when it is empty.

The chain of a package is `pre` → `build` → `post`:

- `pre` tests the work tree. A failed or cancelled job stops the chain before the packing.
- `build` packs the tarball and uploads it to the draft or the release.
- `post` downloads the tarball from the draft and tests it. A failure leaves the tarball in the draft; a rerun of the failed jobs takes the same file.

`packages green` is the summary check of a pull request: it passes when all chosen packages have passed or none was chosen. `all green` of `repo-test.yaml` is a separate check.

## Releases and drafts

A pushed tag `<package>-v<version>` releases the package under the name of the tag. The version must be the one of its `package.json`, otherwise the run fails before the packing. The tarball is `<package>-<version>.tgz` with `_` for every `.` of the version, like `mega-slam-0_1_0.tgz`.

All other runs pack the draft version `<version>-dev.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`, `0` for a number that is not set, into the tarball and its name, like `mega-slam-0_1_0-dev_12_1.tgz`; the version in the repository stays.

Drafts of all packages share one draft `v999`, named `branch [<branch>] binaries` after the latest run. The older assets stay until the draft or they are deleted by hand.

### Release notes

An LLM writes the notes of a release from the commits and the diff of the package and its `shared` since its previous tag. The secrets `LLM_API_URL`, `LLM_API_MDL2PI` and `LLM_API_KEY` name the model, the optional `SEARCH_MCP_*` and `FETCH_MCP_*` – its search and fetch servers.

- Without an answer of the model the release gets the list of commits, or a note about the first release. A rerun of the workflow replaces it.
- Pushing a tag again replaces the tarball and rewrites the notes, including the ones edited by hand.

### Tags

When a pull request changes the `version` of a package, update that package's `TAG4REL` below in the same pull request.

- `mega-slam`:

  ```bash
  git checkout master && git pull; TAG4REL='mega-slam-v0.1.1'
  git tag -fm $(git branch --sho) ${TAG4REL} && git push --force origin ${TAG4REL}
  ```
