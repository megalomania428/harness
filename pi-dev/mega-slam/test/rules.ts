import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { VARIANTS } from '../src/templates.ts'
export const PACKAGE_ROOT = fileURLToPath(new URL('..', import.meta.url))
export interface TemplatePlace {
  // Relative to src/templates/.
  file: string
  // The roles of the assignments the template has to reach.
  roles: string[]
  // The architect types it has to reach, all of them by default.
  variants?: string[]
}
export interface TestPlace {
  // Relative to test/.
  file: string
  // The name as the run reports it, the names of nested tests joined by ' > '.
  name: string
}
export interface Rule {
  id: string
  text: string
  templates?: TemplatePlace[]
  tests?: TestPlace[]
  // Scenarios relative to the root of the package.
  stand?: string[]
  // Choices of the answer schemas as <stage>/<assignment>:<value>.
  actions?: string[]
}
export interface DroppedRule {
  id: string
  text: string
  reason: string
  date: string
}
interface RuleTable {
  rules: Rule[]
  dropped: DroppedRule[]
}
export const table: RuleTable = JSON.parse(
  await readFile(new URL('rules.json', import.meta.url), 'utf8'))
export function variantsOf (place: TemplatePlace): string[] {
  return place.variants ?? VARIANTS.map((variant) => variant.id)
}
export function testKey (place: TestPlace): string {
  return `${place.file}: ${place.name}`
}
