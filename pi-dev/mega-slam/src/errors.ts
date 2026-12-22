// The kinds follow the exit codes of the skill scripts the library replaces: 2 is a bad
// argument or precondition, 3 a dirty main work tree, any other code a failed step.
export class ToolkitError extends Error {
  constructor (message: string, options?: ErrorOptions) {
    super(message, options)
    this.name = new.target.name
  }
}
export class InvalidArgumentError extends ToolkitError {}
export class DirtyWorkTreeError extends ToolkitError {}
export class StepFailedError extends ToolkitError {}
// Wraps a library function so that a failure other than a ToolkitError, such as a
// refused read of a directory, fails the step and keeps the original as the cause.
export function guarded<A extends unknown[], R> (
  fn: (...args: A) => Promise<R>
): (...args: A) => Promise<R> {
  return async (...args) => {
    try {
      return await fn(...args)
    } catch (error) {
      if (error instanceof ToolkitError) throw error
      throw new StepFailedError(`${fn.name} failed: ${String(error)}`, { cause: error })
    }
  }
}
