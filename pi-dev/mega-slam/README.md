# mega-slam

<!-- cspell:ignore wtr4sdd FFFD comsplit -->

`@raven428/mega-slam` is a Pi package with the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles through `pi-subagents`. This version holds the run library that replaces the scripts of the `spawn-spec-comsplit2-06` skill; the Pi extension comes later.

## Library

`src/index.ts` exports the functions; each one takes the arguments of its script and refuses at least what the script refuses. Where a result differs from the script, the function below says how. Every failure of an asynchronous function of `src/index.ts` is a `ToolkitError`.

Files the functions write appear only complete: the content goes to a hidden `.mega-slam-<uuid>.tmp` next to the output, which is hard-linked in place and removed, so the output directory needs a file system with hard links. A process killed in the middle can leave that file behind, and `commitRunDir` then commits it with the run directory.

- `createRunDir` – the next free run directory of the day `<owner>/<repo>/[<topic>/]<YYYYMMDD>-<NN>-<slug>` in the specs repository (`run-dir.sh`).
  - Without `specsRepo` the repository is `SPECS_REPO` or `/workspace/vscode/raven/man4llm`, where the script takes it as an argument.
  - The number is chosen and the directory created under the `flock` of the parent directory, so parallel calls get different numbers; past 99 runs a day the call fails, where the script makes `-100-`.
- `createWorktree` – the branch `<branch>-<task>` and the worktree `<root>/<repo>-<branch without - and />-<task>` from HEAD of the main work tree, with suffixes `-2`, `-3` while a name is taken (`worktree.sh`).
  - The root is `WT_ROOT` or `/workspace/jobs/wtr4sdd`. Names are taken under the same `flock` of the root as the script takes.
- `snapshotTree` – the tree hash of the work tree state without touching its index, HEAD or refs, and without the configuration of the user and the system (`snapshot.sh`).
  - `snapshot.sh` honours that configuration and inherited `GIT_*` variables such as `GIT_DIR`, which every git call of `snapshotTree` drops, so any of them can make the hashes differ.
  - Without that configuration there is no `safe.directory`, so a work tree of another owner is refused, and no filters such as Git LFS run, so their files enter the tree as they are.
- `writeReviewBundle` – `git diff --stat` and `git diff -U10` between two trees, computed in a temporary bare repository without any configuration (`review-bundle.sh`).
- `manifest`, `baseHashes`, `writeReplaceDiff`, `writeChanges` – manifests, base hashes and diffs of spec attachments (`spec-files.sh`).
  - The diffs come from the `diff` package, not from GNU `diff`: three lines of context, only the `---` and `+++` headers and `/dev/null` for a missing side.
  - Files with a NUL byte or invalid UTF-8 show as `Binary files … differ`.
  - Paths in the headers are `a/<path>` and `b/<path>`, relative to the work tree or to the run directory; `changes` of the script prints the absolute paths it compared with their times instead.
- `findPrecedents` and `formatPrecedents` – past runs newest first with lines matching keywords regardless of case, and their text as `precedents.sh` prints it.
  - Files are read as UTF-8, so invalid bytes print as U+FFFD, where the script prints them as they are; case is folded by JavaScript `toLowerCase`, not by `grep -i`, so a few letters can match differently.
- `commitRunDir` and `commitProject` – a commit of only the run directory to the specs repository and the final project commit, unsigned, by the author of the git configuration (`commit-specs.sh`, `commit-project.sh`).
  - `commitRunDir` also refuses `.` and `..` components in the run directory path, which the script lets through.
  - `commitProject` takes paths literally, where the script lets git read `*`, `?` and `[` in them as patterns.

Errors are `ToolkitError` subclasses with the distinction of the exit codes of the scripts: `InvalidArgumentError` for code 2, `DirtyWorkTreeError` for code 3 and `StepFailedError` for any other failure.

## Build, tests and linters

The package ships its TypeScript sources: Pi loads them as they are, so there is no build step besides `tsc` without output files. Plain Node does not strip types under `node_modules`, so an installed package is not importable outside Pi. `scripts/check.sh` runs every check in the image `ghcr.io/megalomania428/node-builder:latest`, see `AGENTS.md` in the repository root.

- `npm run typecheck` – `tsc -p tsconfig.json`;
- `npm test` – `node --test "test/*.test.ts"` on temporary git repositories;
- `npm run lint` – `ts-standard`;
- `npm pack` – the tarball, renamed by `scripts/check.sh` to `mega-slam-<version>.tgz`.

The library runs `git` and `flock`; the diffs of attachments come from the `diff` package.
