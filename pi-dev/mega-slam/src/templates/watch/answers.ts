import type { JsonSchema } from '../../templates.ts'
import { anyOf, constant, object, text } from '../common/answers.ts'
export const answers: Readonly<Record<string, JsonSchema>> = {
  'moderator-idle': anyOf(
    object({ decision: constant('wait'), reason: text }),
    object({ decision: constant('details'), reason: text }),
    object({ decision: constant('prompt'), reason: text, prompt: text })
  )
}
