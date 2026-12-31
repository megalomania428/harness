# Some LLM harness tools

Pi packages and tools of the LLM agent harness.

## Layout

- `pi-dev/<package>/` – one Pi package per directory, the way `/workspace/github/pi-dev` keeps Pi, pi-web and extensions side by side.
- `pi-dev/mega-slam/` – `@raven428/mega-slam`, the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles. See its [README](pi-dev/mega-slam/README.md).
- `.github/workflows/repo-test.yaml` – job `tests` runs `check.sh` and `integration.sh` of `pi-dev/mega-slam/scripts/`, jobs `linters` and `MegaLinter` lint the repository; a new package adds its `check.sh` step to `tests`.
- `.github/workflows/build.yaml` – `integration.sh`, then `check.sh` with the package tarball for the `v999` draft on pull requests and for the release on a package tag.
  - The matrix job `stand` runs `scripts/stand.sh --batch <k>/<n>` of `pi-dev/mega-slam/`, the batches balanced by `stand/durations.json`; the publication waits for it.
  - Every Monday and by hand the same jobs run on the latest releases of Pi, `pi-subagents` and pi-web from `update-graves` instead of the ones pinned in `scripts/releases.sh`, and publish nothing.
  - The job `releases` finds the three once for all jobs, by the version in the tag. GitHub mails a failure of the weekly run to the author of its schedule.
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

## Releases and drafts

A pushed `mega-slam-v<version>` tag releases `mega-slam`: `.github/workflows/build.yaml` fails unless the tag names the `version` of `pi-dev/mega-slam/package.json`, runs `scripts/check.sh` and attaches `mega-slam-<version>.tgz` with `_` for every `.` of the version, like `mega-slam-0_1_0.tgz`, to the release named after the tag. Pushing the tag again replaces the asset.

Any other run of `scripts/check.sh` packs the draft version `<version>-dev.<GITHUB_RUN_NUMBER>.<GITHUB_RUN_ATTEMPT>`, `0` for a number that is not set, into the tarball and its name, like `mega-slam-0_1_0-dev_12_1.tgz`; the version in the repository stays.

Pull requests from this repository add their tarball to the shared `v999` draft named `mega-slam branch [<branch>] binaries` after the latest build. The older assets stay until the draft or they are deleted by hand. Pull requests from forks and dependabot build nothing. The tag prefix of each package leaves room for releases of other packages.

When a pull request changes the `version` of a package, update that package's `TAG4REL` below in the same pull request.

- `mega-slam`:

  ```bash
  git checkout master && git pull; TAG4REL='mega-slam-v0.1.0'
  git tag -fm $(git branch --sho) ${TAG4REL} && git push --force origin ${TAG4REL}
  ```
