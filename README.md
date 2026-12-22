# Some LLM harness tools

Pi packages and tools of the LLM agent harness.

## Layout

- `pi-dev/<package>/` – one Pi package per directory, the way `/workspace/github/pi-dev` keeps Pi, pi-web and extensions side by side.
- `pi-dev/mega-slam/` – `@raven428/mega-slam`, the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles. See its [README](pi-dev/mega-slam/README.md).
- `.github/workflows/repo-test.yaml` – job `tests` runs `pi-dev/mega-slam/scripts/check.sh`, jobs `linters` and `MegaLinter` lint the whole repository. A new package adds its own `check.sh` step to `tests`.
- `.github/workflows/build.yaml` – the package tarball for the `v999` draft on pull requests and for the release on a package tag.
- `.megalinter/` – overrides of the shared MegaLinter configs.

## Installation

Packages are released as tarballs of GitHub releases, not published to npm. For `mega-slam`:

```bash
base='https://github.com/megalomania428/harness/releases/download'
npm i -g "${base}/mega-slam-v0.1.0/mega-slam-0.1.0.tgz"
npm root -g
```

Then add the absolute path `<npm root -g>/@raven428/mega-slam` to `packages` in `settings.json` of the agent profile and restart Pi. The package has no Pi extension yet, so Pi loads nothing from it.

## Releases and drafts

A pushed `mega-slam-v<version>` tag releases `mega-slam`: `.github/workflows/build.yaml` fails unless the tag names the `version` of `pi-dev/mega-slam/package.json`, runs `scripts/check.sh` and attaches `mega-slam-<version>.tgz` to the release named after the tag. Pushing the tag again replaces the asset.

Pull requests from this repository replace the same asset in the shared `v999` draft; pull requests from forks and dependabot build nothing. The tag prefix of each package leaves room for releases of other packages.

When a pull request changes the `version` of a package, update that package's `TAG4REL` below in the same pull request.

- `mega-slam`:

  ```bash
  git checkout master && git pull; TAG4REL='mega-slam-v0.1.0'
  git tag -fm $(git branch --sho) ${TAG4REL} && git push --force origin ${TAG4REL}
  ```
