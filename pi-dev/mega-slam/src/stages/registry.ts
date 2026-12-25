import type { StageRegistry } from '../core/stage.ts'
import { executionStage } from './execution/index.ts'
import { inspectionStage } from './inspection/index.ts'
import { setupStage } from './setup/index.ts'
import { specReviewStage } from './spec-review/index.ts'
// The stage modules of the run by their ids in STAGE_ORDER; the task of a stage adds
// its own line and changes nothing else here.
export const STAGES: StageRegistry = {
  setup: setupStage,
  inspection: inspectionStage,
  'spec-review': specReviewStage,
  execution: executionStage
}
