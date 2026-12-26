// cspell:ignore reglament
import { basename, dirname } from 'node:path'
export const NAME_RE = /^[a-z0-9]+(-[a-z0-9]+)*$/
export const SYLLABLE_RE = /^[a-z0-9]+$/
export interface RunNames {
  slug: string
  topic?: string
}
function clean (text: string): string {
  return text.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '')
}
// The short name and the topic of a run from the path of its plan, as earlier runs of
// the skill took them: 20261219-30-reglament-core.md gives reglament-core, and a plan in
// <topic>/_plans/ gives the topic. Undefined when the file name leaves no valid name.
export function namesFromPlan (path: string): RunNames | undefined {
  const slug = clean(basename(path).replace(/\.md$/i, '').replace(/^\d{8}-\d+-/, ''))
  if (!NAME_RE.test(slug)) return undefined
  const parent = dirname(path)
  if (basename(parent) !== '_plans') return { slug }
  const topic = clean(basename(dirname(parent)))
  return NAME_RE.test(topic) ? { slug, topic } : { slug }
}
