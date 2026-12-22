// The asynchronous functions are guarded: every failure of theirs is a ToolkitError.
import * as commit from './commit.ts'
import { guarded } from './errors.ts'
import * as precedents from './precedents.ts'
import * as reviewBundle from './review-bundle.ts'
import * as runDir from './run-dir.ts'
import * as snapshot from './snapshot.ts'
import * as specFiles from './spec-files.ts'
import * as templates from './templates.ts'
import * as worktree from './worktree.ts'
export type { CommitRunDirOptions } from './commit.ts'
export {
  DirtyWorkTreeError, InvalidArgumentError, StepFailedError, ToolkitError
} from './errors.ts'
export { formatPrecedents } from './precedents.ts'
export type { PrecedentMatch, PrecedentOptions, PrecedentRun } from './precedents.ts'
export type { ReviewBundleOptions } from './review-bundle.ts'
export { DEFAULT_SPECS_REPO } from './run-dir.ts'
export type { RunDirOptions } from './run-dir.ts'
export { ANSWER_FIELD, ROLES, STAGES, VARIANTS, listAssignments } from './templates.ts'
export type {
  Assignment, AssignmentRef, AssignmentRequest, JsonSchema, Role, Stage, Variant
} from './templates.ts'
export { DEFAULT_WORKTREE_ROOT } from './worktree.ts'
export type { Worktree, WorktreeOptions } from './worktree.ts'
export const commitProject = guarded(commit.commitProject)
export const commitRunDir = guarded(commit.commitRunDir)
export const findPrecedents = guarded(precedents.findPrecedents)
export const writeReviewBundle = guarded(reviewBundle.writeReviewBundle)
export const createRunDir = guarded(runDir.createRunDir)
export const snapshotTree = guarded(snapshot.snapshotTree)
export const manifest = guarded(specFiles.manifest)
export const baseHashes = guarded(specFiles.baseHashes)
export const writeReplaceDiff = guarded(specFiles.writeReplaceDiff)
export const writeChanges = guarded(specFiles.writeChanges)
export const createWorktree = guarded(worktree.createWorktree)
export const assignmentFields = guarded(templates.assignmentFields)
export const buildAssignment = guarded(templates.buildAssignment)
