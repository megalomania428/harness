# mega-slam

<!-- cspell:ignore wtr4sdd FFFD comsplit subagents -->
<!-- cspell:ignore subsessions -->

`@raven428/mega-slam` is a Pi package with the run regulation of the refinement pipeline: code instead of an orchestrator model leads the roles through `pi-subagents`. This version holds the run library that replaces the scripts of the `spawn-spec-comsplit2-06` skill and the role templates of the skill variants `03`–`06`, and the Pi extension that leads a run from its setup to the commit.

## Library

`src/index.ts` exports the functions; each one takes the arguments of its script and refuses at least what the script refuses. Where a result differs from the script, the function below says how. Every failure of an asynchronous function of `src/index.ts` is a `ToolkitError`.

Files the functions write appear only complete: the content goes to a hidden `.mega-slam-<uuid>.tmp` next to the output, which is hard-linked in place and removed, so the output directory needs a file system with hard links. A process killed in the middle can leave that file behind, and `commitRunDir` then commits it with the run directory.

- `createRunDir` – the next free run directory of the day `<owner>/<repo>/[<topic>/]<YYYYMMDD>-<NN>-<slug>` in the specs repository (`run-dir.sh`).
  - Without `specsRepo` the repository is `SPECS_REPO` or `/workspace/vscode/agent/man4llm`, where the script takes it as an argument.
  - The number is chosen and the directory created under the `flock` of the parent directory, so parallel calls get different numbers; past 99 runs a day the call fails, where the script makes `-100-`.
- `createWorktree` – the branch `<branch>-<task>` and the worktree `<root>/<repo>-<branch without - and />-<task>` from HEAD of the main work tree, with suffixes `-2`, `-3` while a name is taken (`worktree.sh`).
  - The root is `WT_ROOT` or `/workspace/jobs/wtr4sdd`. Names are taken under the same `flock` of the root as the script takes.
- `snapshotTree` – the tree hash of the work tree state without touching its index, HEAD or refs, and without the configuration of the user and the system (`snapshot.sh`).
  - `snapshot.sh` honours that configuration and inherited `GIT_*` variables such as `GIT_DIR`, which every git call of `snapshotTree` drops, so any of them can make the hashes differ.
  - Without that configuration there is no `safe.directory`, so a work tree of another owner is refused, and no filters such as Git LFS run, so their files enter the tree as they are.
  - A moved submodule counts whatever its `ignore` in `.gitmodules`, where `snapshot.sh` misses it with `ignore = all` on newer git, such as 2.55.
  - A plain directory in place of a submodule counts as the old commit of the submodule, and its files do not enter the tree.
  - A moved submodule outside the sparse checkout whose directory is on disk fails the snapshot with the message of git, and `commitProject` too unless its paths leave the submodule out.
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
  - `commitProject` commits a moved submodule whatever its `ignore`, even as the only change.

Errors are `ToolkitError` subclasses with the distinction of the exit codes of the scripts: `InvalidArgumentError` for code 2, `DirtyWorkTreeError` for code 3 and `StepFailedError` for any other failure.

## Role templates

`src/templates/` holds the assignments of the roles in Russian, the language of the skill they come from, and `src/templates.ts` assembles them.

- An assignment is `<stage>/<role>-<task>.md`. Each stage directory belongs to the task of its stage – `setup` to 30, `inspection` to 40, `spec-review` to 50, `execution` to 60, `watch` to 70 – and `common/` to the run core of task 30.
- `{{name}}` is a field filled from the run data. A line holding only `{{> common/<name>}}`, spaces and line endings aside, inserts a common part; `{{> variant/<name>}}` and `{{> common/variant/<name>}}` insert the part of the architect type from `variants/<variant>/` of the stage or of `common/`, named `<role>-<slot>.md` in a stage, and a variant without its own part takes the part of its parent in `VARIANTS`. Inserted files lose their title line, and every file loses its full-line HTML comments.
- `buildAssignment` refuses missing, blank and unused data and fills `answer_schema`, where the template has it, with the JSON Schema of the answer from `<stage>/answers.ts`; `root` builds from another tree of templates. The common part `common/answer.md` asks the agent for the answer as the last `json` block of its reply; task 30 may replace that part, with or without the field. `assignmentFields` lists the data an assignment needs, `listAssignments` all assignments with their roles and answer schemas.
- `test/rules.json` is the table of the rules of the regulation as it is now. It stays out of the tarball.
  - A rule has a number `R001`, one phrase in Russian and its places: templates with the roles they reach, tests and scenarios of the stand. A rule of some architect types only names them in `variants`.
  - `actions` lists the choices of the answer schemas the rule describes, as `<stage>/<assignment>:<value>`.
  - A template marks a rule by a line `<!-- R001 -->` that the builder drops: with the indent of the text right after the text of a list item, before its nested items, or before a paragraph between blank lines.
  - `dropped` holds the rules no longer in force with a reason and a date. Numbers are never reused.
  - `test/rules.test.ts` checks the numbers, the places, the marks and the choices. `npm test` then checks that every named test has passed under its name, which a run of chosen files skips.

To change the table:

- add a rule – take the number after the largest one of both lists, name its places and mark its templates;
- change a rule – keep its number while its subject stays, and update the phrase, the places and the marks together;
- drop a rule – move its number and phrase to `dropped` with a reason and the date, and remove its marks; a rule that comes back gets a new number.

## Run regulation

`src/extension.ts`, named in the `pi` manifest, adds the command `/mega-slam`. It needs `@raven428/pi-subagents` `0.69.0-p011` or later: every agent is a caller-owned child, so no completion wakes the model of the regulation session, the idle watch reads the activity of a run from its status, and the coordinator comes from `peer.open`.

A stage is a `Stage` of `src/core/stage.ts`, registered in `src/stages/registry.ts`; `AGENTS.md` of the repository root gives the layout of the stage tasks.

A stage reaches its agents only through `StageContext`: requests, `retire`, the status of an agent and a steer of its turn. A request with `revive` continues a stopped agent in its own session, one with `fresh` starts a new session.

### Start and setup

- `/mega-slam <task or plan path>` creates the run directory with `task.md`, `ledger.md` and `state.json`; for a plan file `task.md` keeps a copy of the plan with its SHA256.
- The short name and the topic come from the path `<topic>/_plans/<date>-<n>-<name>.md` of a plan, otherwise from a form.
- The model of the session becomes the model of the moderator and the default architect.
- The form changes the models of a role by a menu or a typed list.
  - A role with one Sonnet offers Sonnet 5.5 and 5.6 in its place at its level, the architect the model of the session, Opus 5.5 and Opus 5.6 at the level of the session; the pick is then its only model.
  - A model Pi does not know, without a key or without that level is not offered; any other role takes the typed list at once.
- Then the session switches to `mega-slam/none`: a stray turn reaches no real provider and is logged, and a model picked by hand is switched back.
- Pi saves a session only once it has an answer of a model, so the binding adds an empty aborted answer of `mega-slam/none`. It reaches no provider; a reopened session keeps the run and goes back to `mega-slam/none`.
- The moderator proposes the architect type, the models of the roles, the idle threshold and the worktree syllables. The code checks them, the human confirms or edits them by a form, and `createWorktree` makes the worktree.

### Agents and questions

- Every agent is one persistent session per role and model, `mega-slam-<role>` in `pi-subagents`; a later request continues it by `resume`, never two at a time.
- An answer is the last `json` block of the reply, checked against the schema of its assignment; an answer out of schema or a failed turn goes back to the same session a few times, then the run pauses.
- A request about something else starts with `compact_context` when the profile has that tool.
- Agents do not get `ask_user`: questions come as a `json` block in its form, go to `questions-<NN>.md` and to a form of the regulation session, and the answers go to `decisions.md` and back to the agent.
- The form is the tabbed one in the TUI and select and input dialogs in pi-web and the RPC mode; without UI the questions and notices go to stderr and wait. A request of `contact_supervisor` gets its answer through the RPC `reply`.
- A run with a coordinator asks it every question set too, see «Coordinator»: the first answer wins, and an answer of the coordinator closes the open form.
- A session with UI and without `ask_user` gets the tool of the package with the same question form.
- Agents do not get the tool `mega_slam` of the coordinator either.

### Commands and restarts

- `/mega-slam pause` interrupts the working agents, `/mega-slam continue` resumes them; Stop in pi-web pauses the run too. Answers and forms given during a pause wait for continue, and commands work while a form is open.
- `/mega-slam note` steers a working agent or waits for its next request.
- `/mega-slam amend` adds a new answer to `decisions.md` or a new task edition to `task.md` and asks the architect of the stage for an action; before a stage with an architect it waits.
- Notes and amendments are refused after the commit of the run. `/mega-slam answer` shows a form the human put off, `/mega-slam status` prints the state of the run.
- `state.json` is rewritten atomically after every change. A reopened session waits for a working agent, asks an idle one to repeat its last answer and pauses when it cannot tell whether a launch happened.
- A request saved before a restart but never handed to `pi-subagents` pauses the run too, and `/mega-slam continue` sends it without a question about a second launch. A crash at the very moment of the call leaves a launch of unknown outcome.
- A write the disk refuses or another error of the regulation pauses the run. `/mega-slam continue` takes up what it cut short: a message not sent, the result of an ended turn, the decision of the stage on a failed agent, the entry of the next stage.
  - An answer its stage has handled does not go to the stage again.
  - A ledger line may appear twice or be missing after such an error, and the answers of one question set may appear twice in `decisions.md` after a crash.
- The end of a turn that a stop, the exit of a stage, a pause or the idle watch interrupted is also looked up in the status of the agent, so a lost completion does not hold the run.
- A question dropped by a stop or by the exit of its stage closes its open form, and the next form comes up.
- The terminal controls an agent by its latest run, pi-web by its child session. A turn stopped while the regulation was closed pauses the run; a terminal resume of unknown outcome goes to the human.

### Known limits

- One regulation session must not be open in two processes at once, such as pi-web and a terminal: both would write one `state.json` and launch the same agents.
  - The core hands a run over only within one process; a lock for the whole life of a session would add refusals of its own for a case nobody has met.
  - Close the session in one of them before opening it in the other.
- A pause that a version without stall messages saved is not told to the coordinator after an update: the saved state does not tell it from a pause by a command. `status` of the tool shows it.
- An answer of the coordinator out of shape is sent back for a correction. When the disk refuses both that mark and the request id of the correction, and the process dies before the disk is back, the reopened run does not know the correction.
  - The corrected answer is refused then, and the form of the regulation session answers the question.
  - Without the correction a living process would not ask the coordinator again at all.

### Inspection

- `src/stages/inspection/` leads the architect of stage 1 by `architect-start` and `architect-next` turns until a spec; the exit carries the path and SHA256 of `spec-v01.md` and the count of rounds without questions.
- The architect writes a question round to `ask-<NN>.md`; the stage checks it and asks by the form of the regulation, which writes `questions-<NN>.md` and the answers to `decisions.md`.
- Questions asked with a research action go in parallel with it. A new turn starts once the action is done or, while the architect waits for answers, once they come; events meanwhile go with that turn.
- A spec or new questions given while events wait do not hold them: the spec is sent back with them, the questions go with a turn at once.
- A spec does not end the stage while a question round is open: the stage waits for the answers and sends the architect back with them.
- The stage checks the spec file against its SHA256; after three refused answers returned in a row the next one goes to the human by a form.
- Three research rounds without questions in a row mark the human away; questions, answers, amendments and forms of the stage reset the count.
- `inspect`, `precedents` and `consult` go to the handlers of `RESEARCH` in `src/stages/inspection/research.ts`; without one a form offers a retry after an update or to tell the architect to go on without it.
- `src/stages/inspection/scouts.ts` handles `inspect` and `precedents`; `RESEARCH` imports it.
  - `inspect` with `all` sends the inquiry to every scout of the setup at once, with `main` to the first one.
  - Each scout is one persistent session and writes `facts-<NN>-<model>.md`: the model part of the id, with the level only when two scouts of the round share it.
  - `new_topic: true` of the architect compacts the scout sessions before the request.
- `src/stages/inspection/consult.ts` runs `consult` of stages 1 and 3 like stage 2: every setup reviewer gets the question and contract files, on stage 3 also the approved spec and the last run's spec, diff, report, logs.
  - Each writes one argument to `consult-<stage>-<NN>-<model>.md`, `NN` being the number of the architect turn that asked; the paths come with the next turn of the architect.
  - Its sessions are those of the reviews. A question file that is missing, empty or not the one of the turn sends the answer back. «Повторить» of a form checks it the same way.
- `precedents` searches the specs repository by the keywords itself, writes the candidates to `precedents-<NN>.md` and hands them to every scout.
  - Without candidates or after a failed search no scout starts, and the architect gets the reason.
- A scout that answers `DONE` without its report gets the request back up to three times in a row and then counts as failed.
  - Failed and `BLOCKED` scouts are named to the architect; their reports on disk count as reports whenever the round ends.
- A launch the human declined and an error of `pi-subagents` are no failure of the scout: the run pauses without dropping it.
  - A busy session needs no `/mega-slam continue`: the request waits until it is free.
  - Any other error but a timeout or an unreadable reply counts as a launch that did not start: `/mega-slam continue` sends the scout its assignment again.
  - A timeout or an unreadable reply leaves a launch of unknown outcome, also after the human declined to repeat it. A first launch and any launch in the terminal are asked about once more. A later launch in pi-web checks the session of the scout instead and sends the same message without a question once that session is neither running nor in an unknown state.
- A round where every scout failed waits for the human, even with reports on disk.
  - After a technical last failure the run pauses, and `/mega-slam continue` sends that scout its request again.
  - After a last answer without its report a form offers to repeat the round, to go on without the missing reports or to put it off; going on hands over the reports on disk.
- The stage takes `inquiry_path` only as the filled `inquiry-<NN>.md` of the turn.
- The first answer of the architect after the reports must leave the summary `facts-<NN>.md` naming every report by its file name.
  - A refused answer keeps the summary to check; refused inquiries and summaries count with the other returns.

### Spec review

- The stage `spec-review` takes the result of inspection and starts only while the SHA256 of the spec file is the one of the result; otherwise the run waits for `/mega-slam continue`.
- On entry the stage writes `spec-v<NN>-replace.diff` from the work tree when `spec-v<NN>-files/` replaces files and the diff does not exist, so the reviewers see the diff that execution compares with. A diff already there must equal the one of the work tree, as on entry to execution; otherwise, and with a directory `spec-v<NN>-replace/` of the labelled layout, the entry stops.
- Round 1 goes to every reviewer of the setup with `reviewer-review.md`: the spec set in the flat layout, the plan `plan-reviewer-2-<NN>-<model>.md` and the remarks file `review-2-<NN>-<model>.md`.
  - The model part of the id names the files; reviewers that share it get the level and then a number.
- The closed list of files: `task.md`, every summary `facts-<NN>.md`, `decisions.md`, `autonomous-decisions.md`, `criteria.md` and `deferred.md` if present, the plan of the run and the files that `task.md` and `decisions.md` name by an absolute path in backticks outside the run directory, spaces included and `:line` dropped unless the file has that name; a path that cannot be checked, such as one under a closed directory, is left out.
- An answer goes back to the same reviewer session, with its problems in front of the assignment, when:
  - its path is not the given remarks file, or its verdict is not the first line of the file;
  - the plan is missing or empty, unless the file says `BLOCKED`;
  - the remarks file is missing, empty or fails the parser of the base of remarks.
- The reviewer fixes the same files. After three returns in a row the next refused answer goes to the human by a form, which sends it back once more with a comment or puts it off.
- An accepted file goes to the base of remarks in the stage data, its notes to the ledger.
- `BLOCKED` goes to the human by a form: repeat with the same reviewer, with the old plan and remarks file renamed with `-blocked` and the comment in front of the assignment; exclude the reviewer from the round, offered only while two other reviewers remain; or put it off.
- When the core gives up on a reviewer, the round goes on without it while two others remain; otherwise the run pauses, and `/mega-slam continue` sends it the assignment again.
  - A launch the human declined and an error of pi-subagents are no failure of the reviewer: the run pauses without dropping it, and `/mega-slam continue` sends the same request again.
- When no reviewer works or waits for a form, the stage writes the remarks that are not closed, with their earlier decisions and marks, to `remarks-2-<NN>.md` and sends the architect `architect-remarks.md`.
- The architect must decide the `open` and `accepted` remarks; others take a decision only as a review, closed ones and unknown ids none, one decision per remark, `done` only on an `accepted` one.
  - The architect must also decide the `disputed` remarks after a consultation or a repeat of a confirmed rejection.
  - With `inspect`, `precedents`, `run` or `ask` the decisions may be partial; `spec` and `none` need all of them.
  - `none` is refused while the answer accepts or marks done or an `accepted` remark is left; `spec` must be the next `spec-v<NN>.md` with its SHA256, and the reviewed version must keep its SHA256.
- An `accept` of a remark of a `criteria.md` line that two earlier turns already accepted goes back unless its `reason` names the common cause, by `src/stages/spec-review/limits.ts`.
  - The whole `reason` is `Общая причина: <cause>`; a local fix adds `; локальная правка: <justification>`, nothing else.
- An answer that fails these checks or the files they name applies nothing and goes back to the same session with its problems; after three returns in a row a form sends it back with a comment or puts it off.
- A passed answer goes to the base of remarks and `criteria.md`; an answer `spec` or `none` waits while questions are open or events came during the turn.
- A new version gets `spec-v<NN>-replace.diff` by the code of the entry and `spec-v<NN>-changes.diff`; then the stage waits for the next step of the cycle.
- `src/stages/spec-review/cycle.ts` takes the next step from the base of remarks after a final answer of the architect and after each full round or recheck, in this order:
  - a `DISPUTED` mark of any reviewer or a decision marked `disputable` puts the stage on the step `consult` of `src/stages/spec-review/consult.ts`, one dispute at a time, before anything else; the ledger names each dispute;
  - remarks to decide go to the architect as above; with none of them the architect gets no turn and no remarks file is written;
  - a fixed `CRIT` or a rewritten mechanism takes a full round of every reviewer of the setup with `reviewer-repeat.md`, marking the remarks not closed before the previous full round;
  - otherwise each author rechecks its fixed `WARN` and its lowered or rejected `CRIT` with `reviewer-recheck.md` in `recheck-2-<NN>-<K>-<model>.md`; these fixes and applied `INFO` go to `deferred.md`;
  - with nothing left, more than half of at least two reviewers of the latest full round approving after the recount, the stage leaves with `{ path, sha256, db }` of the current version.
    - The ledger names the version as approved with its SHA256.
- A consultation goes with `reviewer-consult.md` to the reviewers that finished the latest full round and failed no recheck, without the author of a `DISPUTED` remark.
  - Each writes one argument to `consult-2-<NN>-<model>.md`, `NN` counting the consultations of the stage.
  - A refused file goes back three times, then the reviewer leaves the consultation, as a failed one does; a declined launch and an error of pi-subagents pause the run.
  - The arguments reach the architect as an event, and its turn comes after the last consultation; without arguments the event says so and the architect decides alone.
  - A `disputable` decision makes the remark `disputed`; a rejection after the consultation of a `DISPUTED` or `disputable` remark closes it as `settled`.
  - A later `DISPUTED` of a confirmed rejection goes to the architect without a consultation, and its rejection is an `ACCEPTED_REJECTION`.
- A version no check saw, apart from applied `INFO` fixes, takes a full round before the quorum counts.
- Full rounds and recheck batches count toward 33 rounds of the cycle; the next one waits for a question to the human.
  - The answer allows 33 or the given number of rounds more or leaves the cycle waiting for the next amendment, which asks again.
- Each full round and recheck batch goes on the count of rounds without questions from stage 1; questions of the architect, answers, forms and amendments reset it, and the ledger says when the human counts as away.
- An amendment reaches the architect of the stage: a new version replaces the reviewed one, drops its approval and takes a full round.
  - With the quorum there and an amendment in the queue the exit waits for its answer: `none` lets it go, `stop` at any step keeps it waiting for the next amendment.
- A recheck without a new version gets the remarks file with the decision instead of the changes. A refused recheck file goes back three times, then a form sends it back or puts it off.
- An author that did not work in the latest full round or failed a recheck since is replaced by the first reviewer that worked in it and failed no recheck; with nobody left the run pauses.
- The files of an architect turn are `inquiry-2-<NN>.md`, `facts-2-<NN>.md`, `ask-2-<NN>.md` and `run-2-<NN>.md`.
  - `inspect` and `precedents` go to the scouts by the handlers of stage 1; results and answers come in front of the next assignment.
- `run` goes to every reviewer that finished the round with `reviewer-run.md`, each writing `run-2-<NN>-<model>.md`; a refused file goes back three times, then the reviewer drops out, as a failed one does.
  - A repeat of the request writes `run-2-<NN>.<K>-<model>.md`, so a file of an earlier run never passes for a result.
  - A run without a single result goes to the human by a form: repeat it, go on without results or put it off.
  - The results of a run reach the architect as reports of the scouts do: the next answer passes only with `facts-2-<NN>.md` naming each of them.
- The checks of the questions, spec, inquiry and summary files of an architect answer live in `src/stages/architect-checks.ts` for stages 1–4.
- The assignments, the names of the files and the check of an answer in `src/stages/spec-review/assignments.ts` take the role, the template and the stage number as parameters, for the final review.

### Execution

- The stage `execution` takes `{ path, sha256 }` of the approved `spec-v<NN>.md` from `spec-review`. While the SHA256 of the file differs, it does not start, and the run waits for `/mega-slam continue`.
- On entry the base of the attachments must still be the one of the review: the diff of full replacements made from the work tree equals `spec-v<NN>-replace.diff`, or both are absent or empty.
- That diff names a binary file without its content, so the base of a binary replacement is checked by presence only, as the ledger notes.
- The stage expects the flat layout of the spec set and checks only a directory `spec-v<NN>-replace/` of the labelled layout of the skill, which stops it the same way.
- The stage records the snapshot `T0` and gives the spec set to the first executor model of the setup with `executor-spec.md` of the architect type.
- When the core gives up on a model after its retries, the stage takes a snapshot and the next model takes over without a new check of the base, but only while the SHA256 of the spec is the approved one.
- After the last model or with a changed spec the run pauses.
- A snapshot git cannot take pauses the run too, and `/mega-slam continue` takes it again. Then the next model takes over; without one the run pauses once more, and the next continue repeats the assignment.
- A launch the human declined and an error of pi-subagents are no failure of the model: the run pauses without a new model, and `/mega-slam continue` asks about or repeats the same launch.
- The snapshot before the pause goes to the ledger only: the paused stage keeps its data from before the failed launch, so after `/mega-slam continue` the bundles of the repeated launch also cover the failed attempt.
- After the answer the stage takes a snapshot and writes `diff-<N>.patch` from `T0`, and `diff-<N>-round.patch` only when an earlier failed launch moved the tree.
- It records the attachments that differ from their manifest taken at the start and a change of the attachments directory during the run, also one that appears without attachments at the start. The report check takes the run from there.
- The report check of `src/stages/execution/report.ts` wants the answered `report_path` equal to the given one, the report file not empty and the logs directory.
  - Logs are only the files `<NN>-<name>.log` directly in the logs directory; each needs a first line and the last line `rc=<code>`. `DONE` and `DONE_WITH_CONCERNS` need at least one, `NEEDS_CONTEXT` and `BLOCKED` none.
  - A `.log` the report names in the logs directory, by an absolute path or after the directory name as a path segment, must be there:
    - `<NN>-<name>.log` directly in it as one of these logs, any other path as a file;
    - an absolute path elsewhere must exist;
    - bare names, other relative paths and paths after `host:` or in a URL are not checked.
  - An unreadable report, logs directory or log is a contradiction with its error.
  - For `DONE` and `DONE_WITH_CONCERNS` the attachments that differ after the run are contradictions too.
- Contradictions go back to the same executor session with their list in front of the assignment, to fix the same report and logs; every answer gets a new snapshot and bundle.
- After three returns in a row the next refused report goes to the human by a form, which sends it back once more with a comment.
- A full check counts only from a log `<NN>-full-check.log` whose second line `tree=<hash>` equals the snapshot after the answer and whose last line is `rc=0`; the run data keep its path for the commit.
- A report that passes waits for the check by the architect, whatever the status.
- The check by the architect lives in `src/stages/execution/fix.ts`: `architect-check.md` with the run and its status, the report, the logs, `diff-<N>.patch` from `T0`, the round bundle, the spec set of the run and the paths of the turn `fix-spec-<NN>.md`, `inquiry-3-<NN>.md`, `ask-3-<NN>.md`, `consult-3-<NN>.md`.
- `accept` starts the final review of `src/stages/execution/final.ts` or goes on with it.
- `fix` needs the next `fix-spec-<NN>.md`, not empty, and models of the chosen `complexity` in the setup. The fixer gets it with `fixer-fix.md` and the feedback of the architect on the first model of `fixer_simple` or `fixer_complex`, with `report-fixer-<NN>.md` and `logs-fixer-<NN>/` of its own count.
  - A fixer of the same model goes on in its session. When the core gives up on it, the next model of the same list takes the spec of fixes in a new session; after the last one the run pauses.
- `return` sends the work back to the session of the latest run with the feedback in front, to fix the same report and logs.
- Each run of the cycle gets a snapshot, the bundles and the report check as the executor does; a fixer run answers for the attachments of its spec of fixes, not of the approved spec. Then the architect checks again.
- `inspect` and `precedents` go to the scouts of stage 1 and `ask` to the human, `consult` to the reviewers as on stage 1. The assignments of stages 3 and 4 tell the architect that the human counts as away.
- An answer that fails the checks goes back three times in a row, then to the human by a form; a result while questions of the architect are open waits for their answers.
- After 33 launches by `fix` or `return` of the architect the stage asks the human, as the review cycle does: 33 more, a number of rounds, or none, and then the cycle waits for the next amendment. Launches by amendments stay out of the count.
- An amendment `fix` goes to the complex fixer at once or, while a run of the executor or the fixer, the scouts of the architect or a stop are under way, joins a queue: the specs of fixes of the queue go to the fixer one by one before the next turn of the architect, and an `accept` with a queue sends the queue first. It takes the place of a check held behind the amendment, but for the check of a stopped run, and of a rejected report waiting for its form. `spec` has no place on stage 3 and goes to the architect as an event.
- After `stop` the stage waits until the core ends the stop of the worker and calls `onAgentStopped` of the stage, then takes the bundles of the stopped run and asks the architect to check it, even with a queue, which the event names; a worker with no request out is taken at once. A `stop` while no run of the executor or the fixer is under way changes nothing: the architect that chose it checks or has checked the latest run. When the core could not interrupt the turn or stopped a launch of unknown outcome, a form waits for the human to tell that the agent has stopped. The core keeps the stop in `state.json` until the stage has handled it, as an accepted answer: a failed snapshot pauses the run, and `continue` hands the stop to the stage again. Only `return` or `fix` of the architect brings a stopped session back.

### Final review

- `src/stages/execution/final.ts` configures the cycle of `src/stages/spec-review/` for a tree: the version under review is `diff-<NN>.patch` from `T0`, its SHA256 is the snapshot of the tree.
- The base of remarks and `criteria.md` of the spec review go on; its remarks count as closed and no round marks them again.
- Round 01 goes to every reviewer of the setup with `reviewer-final.md`, the later rounds with `reviewer-final-repeat.md`.
- With the quorum of the reviewers the academy passes once: every expert of the setup gets `expert-final.md` in a round of its own number, so a model in both roles has files of its own.
  - In the base of remarks the author of an expert remark is `expert/<name>`.
  - The verdict of an expert counts for no quorum; its open `CRIT` and `WARN` hold the end of the review.
- Besides the diff, the files under review are the approved spec, every spec of fixes and the reports and logs of every run.
- The architect answers with `architect-final.md`; the files of its turns are `remarks-4-<NN>.md`, `inquiry-4-<NN>.md`, `ask-4-<NN>.md`, `consult-4-<NN>.md` and `facts-4-<NN>.md`.

#### Fixes

- `fix` sends `fix-spec-<NN>.md` to the executor with `executor-fix.md`, in the session of the model that worked last, with the next report and logs of the executor.
- The run goes through the report check and the check by the architect of stage 3, and their cycle of fixes counts anew.
- Its `accept` returns to the final review with the new tree; a change since a version is `diff-<NN>-from-<MM>.patch`, and without one the remarks file with the decisions.

#### Rechecks and consultations

- A fixed `CRIT` of an expert takes one recheck by an expert with `expert-recheck.md`, a fixed `WARN` a recheck by a reviewer.
  - The expert is its author; one `CRIT` of two experts, joined to one line of `criteria.md`, is rechecked only by the expert of the first of their remarks.
- A full round of the reviewers replaces it after `NOT ADDRESSED`, for a `CRIT` raised by a recheck and without the expert.
- A rejected remark of an expert that was raised as `CRIT` or `WARN` is consulted by the reviewers without being marked `disputable`; a rejected `INFO` is closed.
- A rejected `CRIT` of an expert stays open after the consultation until a recheck answers it: by its expert once, otherwise by a reviewer.
  - A full round of the reviewers does not close it before that recheck, unless the expert has already answered about the remark.
- A failed expert has no substitute: its fixed `CRIT` takes a full round, its rejected one goes to a reviewer.
- `consult` of the architect goes to the reviewers of the latest full round with the question among the files.
- `BLOCKED` and a failed model of an expert work as those of a reviewer, but the academy goes on with one expert; without any the run pauses.

#### Limit, amendments and the end

- Full rounds, the academy and recheck batches count toward 33 rounds; consultations and runs of the executor do not.
- An amendment `fix` joins a queue: its spec of fixes goes to the executor after the current step, and after its `accept` a full round follows.
  - While the executor runs a spec of fixes, the amendment waits for the accept of that work.
  - An open question of the architect to the human, a form about its answer, an open question of the limit and a refusal to go on at it do not hold the queue; a form or a question of the limit closes without effect.
- `spec` has no place in the final review and goes to the architect as an event; `stop` keeps the review from its end until the next amendment.
- The end of the review starts the way to the commit, `src/stages/execution/finish.ts`. A snapshot approved anew gets the line «финальное ревью пройдено» with its diff in the ledger; a return to the approved one, as after a failed full check, writes none.

### Full check and commit

- Before the check and the commit `HEAD` of the worktree has to be the branch of the run; a detached `HEAD` or another branch pauses the run.
- Before each step the tree of the worktree is compared with the approved snapshot. A tree that differs is a new version: a new `diff-<NN>.patch`, a full round of the reviewers, no academy.
- Without a full check on the approved snapshot in the logs of the last report the executor gets `executor-check.md`, in the session of the model that worked last, with its next report and logs. The assignment names where the project defines the check.
  - A check that did not pass goes to the architect as an event: `fix` orders a spec of fixes, `none` repeats the check. The third one in a row on a tree waits for the human by a form, as does a report refused four times.
  - No form opens while a spec of fixes is queued or an event waits for the architect: the failure goes to the architect.
- The moderator proposes one line in the style of the last 15 commits. An empty message, several lines or a trailer `…-by:` goes back three times, then the human is asked.
- The regulation commits only the files of the approved diff, with the hooks and the author of the project, and compares the commit with the approved snapshot. Before that it resets the index of the worktree.
  - Git settings of the user do not change the list: `core.excludesFile` hides no file of the diff. Under filters or `core.autocrlf` a file is approved if the commit stores what git would, or checks it out as approved.
  - Files changed before `T0` and left alone by the run stay out of the commit and are named in the outcome. Any other file in the commit, one changed before `T0` too, is a difference and pauses the run.
  - A refusal of a hook or a commit that differs pauses the run and leaves the branch as it is; `continue` takes a commit that has become right or tries again.
  - A commit found in the branch, such as one made before a crash, is recognized by its parent and tree, never repeated and taken only if its message passes the same rules.
- An approved diff that changes nothing against the start of the run ends it without a commit.

#### Amendments before the commit

- `fix` waits for the end of a full check; at the message of the commit and at a form it goes to the executor at once.
- `spec` goes to the architect after the check, `stop` ends the check and holds the commit until the next amendment, `none` changes nothing.
- An amendment in the queue holds the commit, and a late message of the moderator is dropped.

#### Outcome

- The lines before the exit of the stage in the ledger, shown to the human too: the decisions of `autonomous-decisions.md` cut to 200 characters each, the changes of a dirty main work tree left out, then the worktree, the branch and the commit.

### Idle watch

- `src/watch/` asks every 30 s, all at once, for the activity of each agent that owes a turn: its request is out, and no question, pause, stop or interrupt holds it. An agent with an open episode is asked too, to close it.
- A status slower than 10 s fails for the tick; a tick still running skips the next one.
- A running run with no open tool and no activity for `idle_minutes` of the setup, 5 before the setup is saved, opens an idle episode. A closed pi-web session counts as idle, a compacting one does not.
- The episode starts at the last activity, or at the launch before the first one, but not before the end of the last pause the watch saw, and stays in `state.json` across restarts.
- Activity, an open tool, the end of the turn or a pause closes it, a pause at its start. Both ends go to `ledger.md` with the tool status shows, before `state.json`: a crash may repeat a line, never lose it.
- A watcher interrupts an agent through the controller, which saves the intent first: the interrupted turn is no Stop of the human and, unless a watcher takes the agent over, goes on as after a pause.
- An intent of a watcher saved before a restart interrupts the still running turn again; an agent a watcher took over stays with it across a restart, and a lost completion of the interrupt is found by the status poll.

### Moderator escalation

- `src/watch/escalation.ts` asks the moderator once per open idle episode outside a pause, with a summary of the role, the assignment, the state and the last turns.
- The turns come from the turns view of status, so the extension needs `statusTurns` of pi-subagents.
- A turn shows its tools with durations and outcomes and the growth of its context, the input tokens with the cached ones; the times of a parallel batch are marked approximate.
- The request waits in the queue while the moderator answers another one; its answer goes to the watch, not to a stage, and a request the core gives up on pauses the run.
- `wait` asks again with a fresh summary once the episode outlasts the threshold after the answer; `details` gives 15, then 50 turns, and after 50 counts as `wait`.
- `prompt` interrupts the agent and resumes it in its own session with the prompt and a reminder to finish its assignment, also when a pause or a restart came between; the reason and the prompt go to `ledger.md`.
- A stopped agent, a run stopped by `stop` and an agent that moved on before the answer are neither interrupted nor resumed; the refusal goes to `ledger.md`.
- A turn a stop ended instead of the interrupt gets no prompt: the run pauses as after a Stop of the human.
- A request still queued for an episode that has closed leaves the queue.
- Without a status reply no action is taken on the answer and the episode asks again after the threshold. A turn a pause interrupted needs no status: `prompt` waits for continue, other answers end the escalation.
- An agent that moved on while the watch still sees its episode, say after a failed poll, is asked about again only after the threshold.
- An idle moderator pauses the run: no one else could take its question. A stopped moderator gets no escalations, which the ledger tells once per episode, also when it stopped after its answer.
- The ledger tells whether the text of the watch went out, waits for a free session or failed to launch; a deferred text tells it again when it goes out.
- A resume after an interrupt of the watch may find no session file yet: the child writes it only with its first message. The resume goes again every 2 s for 30 s, then the run pauses as for any failed resume.

### Coordinator

- In pi-web the session that opened the regulation session by `peer.open` of pi-subagents is the coordinator of the run: the start reads it by the RPC `peerOpener` and keeps it as `coordinator` of `state.json`.
- The terminal, a session opened by hand and a failed read give a run without a coordinator; the ledger tells which at the start. pi-web is told by its `ask_user`: pi-web without it counts as the terminal.
- `/mega-slam coordinator` prints the session id and the session file of the coordinator.
- `/mega-slam coordinator <session>` binds the run to another session, also when it has no coordinator; `/mega-slam coordinator off` leaves it without one.
  - `<session>` is the full session id or the absolute path of the session file. An id is looked up in the session directory of the regulation and in every project directory under `sessions` of the Pi agent directory.
  - The regulation session itself, a missing file and a file without a session header are refused. A new session has no file until the first answer of its model.
  - A session that cannot answer – a child agent, another regulation session, one without `pi-subagents` – is not told apart: its questions expire in seven days, the forms stay.
  - The coordinator may live in a terminal, but nothing opens a closed terminal session for a question.
- `/mega-slam attach <run>` in a fork of the coordinator binds the run to that fork. `<run>` is the path of the run directory from the specs repository, as the cards and questions name it, or its absolute path.
  - Only a descendant of the bound coordinator by `parentSession` is bound, at any depth `pi-subagents` reads: 32 parents at most. `/fork` and `/clone` make one, and so do the subsessions of pi-web.
  - Any other session is refused, and so is every session while the run has no coordinator. The card is tried once, even with no writable ledger; only a writable one tells the refusal and a failed send.
  - A chain that breaks before the coordinator is refused too: the file of an ancestor is gone or unreadable, or the chain is too long. The card names the cause.
  - `/mega-slam coordinator <session>` in the regulation session binds a refused session.
  - The fork sends `peerMessage` with `{ type: "mega-slam.attach", version: 1, runRel, runDir }`.
  - The coordinator has to be in the chain `pi-subagents` read and in the one the regulation session reads again while handling: a session detached before that is refused.
  - A fork whose session file is not there then is judged by the first chain alone.
  - The answer – bound, bound already or refused with the reason – is sent to the fork once, as a card by `peerNote`.
  - Without a card within a minute in an open regulation session the command is worth a repeat, which changes nothing twice.
  - The request does not wake a closed regulation session: it waits for its opening, 7 days at most.
  - In a session without a run `attach` and one word is the command, a longer text is a task as before. A path with spaces is not supported. The regulation session refuses the command.
- The model of the coordinator reads its run and acts on it by the tool `mega_slam`.
  - Every session with the package has the tool, except the agents of a run. An agent started before a package update may still see the tool and is refused.
  - `action: "status"` gives the text of `/mega-slam status`, the run directory and the id of the regulation session.
  - It also lists the keys of all agents, the answered questions and the outcomes of the last 20 actions.
  - `action: "questions"` gives every open question set in full and tells whether its request waits for this session; until the run saves the id of the request, the tool says that it may. A stage form is only named: the regulation session alone answers it.
  - Sets that make the text too long are named with their `questions-<NN>.md` instead.
  - `run` is the path of the run directory from the specs repository or its absolute path. Without it the tool looks through the specs repository for the only unfinished run of the session.
  - Several unfinished runs are an error that names them; with none the error names the done runs of the session, which are read by `run`.
  - The search follows no symbolic links and names the directories and states it could not read. Only the first five paths are named, with the number of the rest.
  - Any session but the bound coordinator gets an error, a former coordinator and a fork too. The ledger does not tell it.
  - The tool reads `state.json` itself, so it works with the regulation session closed and shows what that session saved last.
- The actions `amend`, `note`, `pause` and `continue` of the tool go the way of the commands of the same name in the regulation session.
  - `amend` takes `text` and the `question` of a new answer, as `status` lists it; without `question` the text is a new edition of the task.
  - `note` takes `agent` and `text`.
  - A parameter of another action is an error, for `status` and `questions` too: of the parameters they take only `run`. So is any unknown parameter. A blank one counts as absent.
  - `continue` lifts any pause, one of the human too.
  - The ledger, `decisions.md` and `task.md` name the coordinator and its session id as the author.
  - Without `run` an action is refused when the search could not read a directory: another run of the session may be there.
  - The tool sends `peerMessage` with `{ type: "mega-slam.action", version: 1, requestId, runRel, runDir, action }`; the regulation session checks the sender and the target again right before the change.
  - The tool makes the `requestId` itself and names it in every answer without an outcome; `status` lists the outcomes by it.
  - The outcome is saved in `state.json` together with the change, and the tool waits for it up to a minute. A refusal is an error of the tool.
  - Without an outcome, or when the wait is interrupted, the tool says that the action is sent. `status` shows the outcome later, after a change of the coordinator only the ledger does.
  - The death of the process right after the save of an action that changed the run may lose its ledger line. An action that changed nothing gets its line first, and a repeat may write it twice.
  - A message delivered twice changes the run once while its outcome is among the 20 kept. A note to a working agent is saved first and then sent by steer, and the next message repeats it.
- A closed regulation session is opened for an action in pi-web: with no outcome in 5 s the tool sends it a `peerAsk` and withdraws it at once by `peerCancel`.
  - This depends on `pi-subagents` `0.69.0-p011`: its `peerAsk` starts the opening within the call, and the cancel does not stop it.
  - The stand scenario `coordinator/16-actions-closed` checks that and names the wake-up when it fails.
  - A session busy for longer than 5 s may show the card of that question; its model turn is aborted as any other.
  - Nothing opens a session last started in a terminal or by another daemon, or never started with `p011`: the action waits until it opens, 7 days at most.
  - A restart of the process may lose an action taken from `pi-subagents` whose outcome is not saved yet, of an open run too. It looks like a waiting one, and a repeat of a waiting one is carried out twice.
  - So the model repeats an action without an outcome only at the word of the human, who sees the regulation session open and idle.
- A change saves the new binding first, with the requests of the former coordinator to withdraw; a change that is not saved is undone.
  - Then those requests are cancelled by `peerCancel`, a late answer of the former coordinator is refused with a ledger line, and its session gets a card by `peerNote`, outside the context of its model.
  - The card is tried once, its failure goes to the ledger. A coordinator whose session file is gone gets none.
  - Every open question set goes to the new coordinator, with its corrections counted anew; the forms stay open. So does every open stall.
  - A done run sends its outcome to the new coordinator, even if the former one confirmed it.
  - Naming the bound session again changes nothing.
  - The death of the process right after the save may lose the card; the questions go to the new coordinator when the session reopens.
  - A close of the regulation session right after the save may lose the card.
- Every question set of the run goes to the coordinator by `peerAsk` of pi-subagents while its form stays open in the regulation session.
  - `reason` is `interview_request`, `interview` is `{ type: "mega-slam.questions", version: 1, runRel, runDir, file, title, questions }`.
  - The question waits for the end of the current turn of the coordinator, 7 days at most.
  - A set over the size limit of pi-subagents with its text is tried again with a short message, which keeps the problems of a correction; the questions stay in `interview`.
  - A set over the limit even so does not reach the coordinator, also after a reopening: the ledger tells it, the form alone asks.
- The coordinator answers JSON by the question ids, `{ "answers": { "<id>": { "values": [...], "custom": "…" } } }`, checked as the form would give it.
  - An answer out of shape goes back with its problems three times, then the form alone answers.
- A run that stalls tells the coordinator by `peerAsk`: a pause with its reason, or a stage form that waits for the human.
  - `interview` is `{ type: "mega-slam.stall", version: 1, runRel, runDir, stall, title }`, `stall` is `pause` or `form`. The answer is `{"ack": true}` and goes to the ledger only.
  - A pause by a command or by the tool and the form that confirms the setup tell nothing.
  - One stall is one question: a reopened session does not repeat it, a new pause asks anew.
  - A stall that ends first, by `continue` or by the answer of the form, withdraws its question by `peerCancel`.
  - The coordinator lifts a pause by `continue` of the tool; the form is answered in the regulation session alone.
  - A pause whose save fails is told after the first save that stores it.
- The calls `peerAsk` and `peerCancel` of the questions wait for pi-subagents beside the queue of the run: the form, the answer of the human and its stage effects never wait for them.
  - These are the calls of the opening, the answer of the form, a dropped question, the reopening and the retry with corrections; the stage effects and the outcome with its cancels still call pi-subagents in the queue.
  - A question closed while its `peerAsk` was on its way is withdrawn with the result of the call.
  - A `peerAsk` on its way when the session closes goes over to the reopened one in the same process; after the death of the process its answer is not taken.
- Only the coordinator the question went to answers it: the reply is tied to the question by its request id, or by the send on its way while the id is not known yet.
- The first answer wins. An answer of the coordinator closes the form and goes to `decisions.md` as «Ответ координатора»; an answer of the form withdraws the question by `peerCancel`.
- An answer that beats the result of `peerAsk` is taken at once only if exactly one set of questions to the coordinator is on its way with its request id unknown. Otherwise it waits for the result, and a form answered meanwhile wins.
  - After a `peerAsk` to the same coordinator failed past a possible delivery, no such answer is taken at once until a restart, whatever its ids: it waits for the result of a send on its way.
  - With no send on its way it is held while a question whose send failed is open, and refused once the form closes the last one.
  - Cancelled and failed requests are remembered until a restart: a late answer to one from before it may pass for the answer to a send on its way.
- A question closed by the exit of its stage, a stop of its agent or a drop of its request is withdrawn too.
- A reply that comes while the regulation session opens waits for the run; a reply a closed session left unhandled goes to the reopened one in the same process. So does a `contact_supervisor` request of an agent.
- An attach request waits the same way, whatever other sessions the process opens. A restart of the process loses one already taken from `pi-subagents`: the command is worth a repeat.
- A closing session starts no new work and closes its open forms; the work already in its queue ends with its writes, and work beside the queue writes nothing more.
- The session reopened in the same process reads `state.json` only after that work has ended.
  - A question or a correction that this work asks and can no longer send goes to the coordinator from the reopened session.
  - After 65 s the run stays closed even over a hung storage, the ledger tells why if it can, and reopening the session tries again.
- An expired or refused question, a failed send and a late answer only go to the ledger; the question stays open for the form and `/mega-slam answer`.
  - A question or a stall whose send failed or was lost with the process goes out again when the regulation session reopens; an expired or refused one does not.
  - The death of the process between a send and its save asks twice.
- A coordinator whose session file is gone loses its binding before a question, the outcome and a reopening: the ledger tells it, its open questions are withdrawn, the questions go to the form alone.
  - Only a missing file counts: another error of its check goes to the ledger and keeps the binding.
- Once the run is done and settled – no effect queued, no pause, no agent stopping or dropping its request – the outcome goes to the coordinator by `peerAsk` too; its answer goes to the ledger only.
  - The text is the worktree, the branch and the commit, the path of `ledger.md` and its lines from the entry of the last stage, cut to their tail when long.
  - `interview` is `{ type: "mega-slam.outcome", version: 1, runRel, runDir, wtDir, branch, commit }`, without `commit` when the run changed nothing; the text then says «коммита нет».
- The ledger tells the request id of the sent outcome or why it failed. A reopened done run sends the outcome it has not sent; a crash or a close of the session right after the send may send it twice.

## Stand

The stand runs whole regulation runs on the tarball of the package, installed into one npm prefix with the Pi, `pi-subagents` and pi-web that `build.yaml` names, with the provider stub `stand/lib/provider.ts`. From the work tree it takes only `stand/`, `scripts/` and `package.json`. It runs only on `coder@coding` and in CI.

Every scenario `stand/<area>/<name>.<driver>.test.ts` runs in its own container of the image `node-builder` with tmux, `MS_STAND_JOBS` of them at once, 4 by default.

- `bulge` of `golang/` runs the whole stand as three jobs, from the root of the repository. `bulge pack` prints the path of the tarball and is repeated after every change of `src/`:

  ```bash
  export BULGE_PACKAGE=mega-slam
  bulge deps && bulge pack && (
    failed=0
    for target in post post-stand-2 post-stand-3; do
      BULGE_TARGET="${target}" bulge test || failed=1
    done
    exit "${failed}"
  )
  ```

- Chosen scenarios run by the script itself, which takes the directory of `bulge deps` and that path:

  ```bash
  export BULGE_DEPS_DIR=.bulge/deps/mega-slam
  export BULGE_TARBALL='<path>'
  pi-dev/mega-slam/scripts/stand.sh core
  ```

Arguments of the script select the scenarios:

- The whole stand: no arguments.
- A group: `core`, or several directories and files at once.
- One scenario: `core/05-questions.web.test.ts`.
- A batch of the CI matrix: `--batch 2/3`; `--record` writes the durations of the passed scenarios into `stand/durations.json`.

Without the tarball or one of `pi.tgz`, `subagents.tgz` and `web.tgz` the stand stops with code 2. `BULGE_CACHE_DIR` names the cache, `~/.cache/bulge` by default, with the npm cache in its `npm/`. `MS_IMAGE` replaces `ghcr.io/megalomania428/node-builder:latest`, the image under tmux.

`MS_STAND_TIMEOUT` limits one scenario, 900 s by default. `MS_STAND_DIR` names a new directory that keeps the prefix and the logs; otherwise a temporary one is removed at the end. On a signal the stand removes its containers first, for 25 seconds at most.

The directory of the stand, `MS_STAND_DIR` or the temporary one, takes at most 67 characters of letters, digits and `._/+-`: the socket of pi-web lies up to 40 bytes deeper within the 107 of a Unix socket path. A run of more than 100 scenarios takes one character less for each digit of its last index past two and stops with code 2 after the prepare step otherwise. `MS_STAND_JOBS` takes a positive integer. Otherwise the stand stops with code 2.

The areas: `core/` – the core on the fixture stage `stand/fixtures/stage.ts`; `watch/` – the watchers on it; `inspection/`, `spec-review/`, `execution/` – the stages; `end-to-end/` – whole runs from the plan to the commit, in the terminal and by a coordinator; `coordinator/` – the coordinator on the real stages.

A scenario file holds its body or calls a body several scenarios share in `helpers.ts` of its area, the file of its other driver imports it, and `helpers.ts` holds the other shared parts.

## Build, tests and linters

The package ships its TypeScript sources: Pi loads them as they are, so there is no build step besides `tsc` without output files. Plain Node does not strip types under `node_modules`, so an installed package is not importable outside Pi.

`build.yaml` is the recipe of the package for `bulge`: the image, the releases of Pi, `pi-subagents` and pi-web it is tested on, and the test jobs.

- `scripts/check.sh`, the job `pre` – `npm ci`, then the type check, the tests and the linter below;
  - `npm run typecheck` – `tsc -p tsconfig.json`;
  - `npm test` – `node --test` over `test/*.test.ts` on temporary git repositories, then the names of the tests in `test/rules.json`; `npm test -- <file>` runs only that file;
  - `npm run lint` – `ts-standard`;
- `scripts/integration.sh`, the job `pre-integration` – `node --test` of `test/integration/` on Pi and `pi-subagents` of `bulge deps` with the provider stub; `npm run test:integration` alone lacks their paths;
- `scripts/new-git.sh`, the job `pre-new-git` – `npm ci` and `npm test` with git from Debian sid, while `pre` has the git of `node-builder`;
  - the script runs on the host, builds its image anew each time and removes it at the end or on a signal;
  - the job fails when that git is not newer than the one of `node-builder`, and `MS_IMAGE` replaces `node-builder`;
- `scripts/stand.sh`, the jobs `post`, `post-stand-2` and `post-stand-3` – the stand, see «Stand» above;
- `bulge pack` – the tarball, named as the release or draft asset, see the root `README.md`.
- The jobs `pre` and `pre-integration` run in the image and `pre-new-git` on the host, all on the work tree after `bulge deps`:

  ```bash
  BULGE_PACKAGE=mega-slam bulge deps
  BULGE_PACKAGE=mega-slam BULGE_TARGET=pre bulge test
  BULGE_PACKAGE=mega-slam BULGE_TARGET=pre-integration bulge test
  BULGE_PACKAGE=mega-slam BULGE_TARGET=pre-new-git bulge test
  ```

The library runs `git` and `flock`; the diffs of attachments come from the `diff` package.
