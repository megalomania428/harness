import type { JsonSchema } from '../templates.ts'
// The keywords the answer schemas of the templates use; any other keyword is a defect of
// the schema, reported instead of silently passing a value it would refuse.
const KEYWORDS = new Set([
  'type', 'properties', 'required', 'additionalProperties', 'items', 'minItems',
  'maxItems', 'enum', 'const', 'anyOf', 'pattern', 'minLength', 'maxLength', 'minimum',
  'maximum', 'description'
])
export function isRecord (value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function fitsType (type: string, value: unknown): boolean {
  switch (type) {
    case 'object': return isRecord(value)
    case 'array': return Array.isArray(value)
    case 'string': return typeof value === 'string'
    case 'boolean': return typeof value === 'boolean'
    case 'integer': return typeof value === 'number' && Number.isInteger(value)
    case 'number': return typeof value === 'number' && Number.isFinite(value)
    case 'null': return value === null
    default: return false
  }
}
function show (value: unknown): string {
  return JSON.stringify(value) ?? String(value)
}
function checkString (schema: JsonSchema, value: string, at: string): string[] {
  // A blank text names nothing, so minLength counts what is left after trimming.
  const length = [...value.trim()].length
  if (typeof schema.minLength === 'number' && length < schema.minLength) {
    return [`${at}: must not be blank`]
  }
  if (typeof schema.maxLength === 'number' && [...value].length > schema.maxLength) {
    return [`${at}: longer than ${String(schema.maxLength)} characters`]
  }
  const pattern = schema.pattern
  if (typeof pattern === 'string' && !new RegExp(pattern, 'u').test(value)) {
    return [`${at}: does not match ${pattern}`]
  }
  return []
}
function checkNumber (schema: JsonSchema, value: number, at: string): string[] {
  if (typeof schema.minimum === 'number' && value < schema.minimum) {
    return [`${at}: less than ${String(schema.minimum)}`]
  }
  if (typeof schema.maximum === 'number' && value > schema.maximum) {
    return [`${at}: greater than ${String(schema.maximum)}`]
  }
  return []
}
function checkArray (schema: JsonSchema, value: unknown[], at: string): string[] {
  if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
    return [`${at}: fewer than ${String(schema.minItems)} items`]
  }
  if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
    return [`${at}: more than ${String(schema.maxItems)} items`]
  }
  if (!isRecord(schema.items)) return []
  const items = schema.items
  return value.flatMap((item, index) => checkValue(items, item, `${at}[${index}]`))
}
function checkObject (
  schema: JsonSchema, value: Record<string, unknown>, at: string
): string[] {
  const properties = isRecord(schema.properties) ? schema.properties : {}
  const problems: string[] = []
  const required = Array.isArray(schema.required) ? schema.required : []
  for (const name of required) {
    if (typeof name === 'string' && !Object.hasOwn(value, name)) {
      problems.push(`${at}.${name}: is required`)
    }
  }
  for (const [name, item] of Object.entries(value)) {
    const property = properties[name]
    if (isRecord(property)) {
      problems.push(...checkValue(property, item, `${at}.${name}`))
    } else if (schema.additionalProperties === false) {
      problems.push(`${at}.${name}: is not allowed`)
    }
  }
  return problems
}
// How many const properties of an object branch the value gives other values.
function constMisses (branch: JsonSchema, value: unknown): number {
  const properties = branch.properties
  if (!isRecord(value) || !isRecord(properties)) return 0
  return Object.entries(properties).filter(([name, property]) =>
    isRecord(property) && Object.hasOwn(property, 'const') &&
    Object.hasOwn(value, name) && value[name] !== property.const).length
}
// Checks a value against the subset of JSON Schema in KEYWORDS and returns the problems
// with JSONPath-like places, empty when the value fits.
export function checkValue (schema: JsonSchema, value: unknown, at = '$'): string[] {
  const unknown = Object.keys(schema).filter((key) => !KEYWORDS.has(key))
  if (unknown.length > 0) {
    return [`${at}: the schema uses unsupported ${unknown.join(', ')}`]
  }
  if (Array.isArray(schema.anyOf)) {
    const results = schema.anyOf.filter(isRecord).map((branch) =>
      ({ problems: checkValue(branch, value, at), missed: constMisses(branch, value) }))
    if (results.length === 0) return [`${at}: the schema has no branches`]
    if (results.some((result) => result.problems.length === 0)) return []
    // The branch whose constants the value names is what the agent meant, such as the
    // decision it took; among equals the closest branch tells it most.
    return results.reduce((best, next) => next.missed < best.missed ||
      (next.missed === best.missed && next.problems.length < best.problems.length)
      ? next
      : best).problems
  }
  if (Object.hasOwn(schema, 'const') && value !== schema.const) {
    return [`${at}: must be ${show(schema.const)}`]
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return [`${at}: must be one of ${schema.enum.map(show).join(', ')}`]
  }
  if (typeof schema.type === 'string' && !fitsType(schema.type, value)) {
    return [`${at}: must be ${schema.type}`]
  }
  if (typeof value === 'string') return checkString(schema, value, at)
  if (typeof value === 'number') return checkNumber(schema, value, at)
  if (Array.isArray(value)) return checkArray(schema, value, at)
  if (isRecord(value)) return checkObject(schema, value, at)
  return []
}
export type JsonBlock = { ok: true, value: unknown } | { ok: false, problem: string }
const FENCE_RE = /^ {0,3}(`{3,}|~{3,})\s*([^\s`]*)/
// The last fenced json block of a reply; earlier blocks are drafts or examples. The
// closing fence is the first line of the same fence character at least as long. A json
// block left open runs to the end, so it is the last one: a reply cut short is refused,
// not answered by an earlier example.
export function lastJsonBlock (text: string): JsonBlock {
  const lines = text.split(/\r?\n/)
  let last: string[] | undefined
  for (let index = 0; index < lines.length; index++) {
    const open = FENCE_RE.exec(lines[index])
    if (open === null) continue
    const fence = open[1]
    const body: string[] = []
    let closed = false
    for (index++; index < lines.length; index++) {
      const line = lines[index].trim()
      if (line.length >= fence.length && [...line].every((char) => char === fence[0])) {
        closed = true
        break
      }
      body.push(lines[index])
    }
    if (open[2].toLowerCase() !== 'json') continue
    if (!closed) return { ok: false, problem: 'the last json block is not closed' }
    last = body
  }
  if (last === undefined) {
    return { ok: false, problem: 'the reply has no closed json block' }
  }
  try {
    return { ok: true, value: JSON.parse(last.join('\n')) }
  } catch (error) {
    return { ok: false, problem: `the last json block is not JSON: ${String(error)}` }
  }
}
