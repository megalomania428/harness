# mega-slam

<!-- cspell:ignore wtr4sdd FFFD comsplit -->

`@raven428/mega-slam` is a Pi package with the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles through `pi-subagents`. This version holds the run library that replaces the scripts of the `spawn-spec-comsplit2-06` skill and the role templates of the skill variants `03`–`06`; the Pi extension comes later.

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

## Role templates

`src/templates/` holds the assignments of the roles in Russian, the language of the skill they come from, and `src/templates.ts` assembles them.

- An assignment is `<stage>/<role>-<task>.md`. Each stage directory belongs to the task of its stage – `setup` to 30, `inspection` to 40, `spec-review` to 50, `execution` to 60, `watch` to 70 – and `common/` to the run core of task 30.
- `{{name}}` is a field filled from the run data. A line holding only `{{> common/<name>}}`, spaces and line endings aside, inserts a common part; `{{> variant/<name>}}` and `{{> common/variant/<name>}}` insert the part of the architect type from `variants/<variant>/` of the stage or of `common/`, named `<role>-<slot>.md` in a stage, and a variant without its own part takes the part of its parent in `VARIANTS`. Inserted files lose their title line, and every file loses its full-line HTML comments.
- `buildAssignment` refuses missing, blank and unused data and fills `answer_schema`, where the template has it, with the JSON Schema of the answer from `<stage>/answers.ts`; `root` builds from another tree of templates. The common part `common/answer.md` asks the agent for the answer as the last `json` block of its reply; task 30 may replace that part, with or without the field. `assignmentFields` lists the data an assignment needs, `listAssignments` all assignments with their roles and answer schemas.
- `templates/trace.json` traces every rule of `SKILL.md` and `references/*.md` of the skill variants `03`–`06` at a commit of `update-graves`. It records the number of source files and lines and a SHA256 digest of the rule segments, the line ranges of every source file, and for every rule its text, its SHA256 and where it goes: templates, a task 30–90 whose code takes it over, or the reason it is dropped. The segments follow the sources at that commit; the tests check the ranges, totals and digest, and that every template target is part of some assignment.

## Build, tests and linters

The package ships its TypeScript sources: Pi loads them as they are, so there is no build step besides `tsc` without output files. Plain Node does not strip types under `node_modules`, so an installed package is not importable outside Pi. `scripts/check.sh` runs every check in the image `ghcr.io/megalomania428/node-builder:latest`, see `AGENTS.md` in the repository root.

- `npm run typecheck` – `tsc -p tsconfig.json`;
- `npm test` – `node --test "test/*.test.ts"` on temporary git repositories;
- `npm run lint` – `ts-standard`;
- `npm pack` – the tarball, renamed by `scripts/check.sh` to `mega-slam-<version>.tgz`.

The library runs `git` and `flock`; the diffs of attachments come from the `diff` package.
