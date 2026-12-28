// cspell:ignore спеки
import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { basename } from 'node:path'
import { checkQuestions, type QuestionsCheck } from '../core/questions.ts'
import { lastJsonBlock } from '../core/schema.ts'
import { isFile } from '../paths.ts'
import type { FactsSummary } from './inspection/research.ts'
// The checks of the files an answer of the architect names, shared by stages 1–4: each
// stage passes the paths of its own turn.
export async function readQuestions (
  path: string, expected: string
): Promise<QuestionsCheck> {
  if (path !== expected) {
    return { ok: false, problems: [`questions_path ${path}: ожидался ${expected}`] }
  }
  if (!await isFile(path)) return { ok: false, problems: [`нет файла вопросов ${path}`] }
  const block = lastJsonBlock(await readFile(path, 'utf8'))
  if (!block.ok) return { ok: false, problems: [`${path}: ${block.problem}`] }
  const check = checkQuestions(block.value)
  if (check.ok) return check
  return { ok: false, problems: check.problems.map((problem) => `${path}: ${problem}`) }
}
export async function specProblems (
  path: string, sha256: string, expected: string
): Promise<string[]> {
  if (path !== expected) return [`spec_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла спеки ${path}`]
  const actual = createHash('sha256').update(await readFile(path)).digest('hex')
  return actual === sha256 ? [] : [`SHA256 файла ${path} – ${actual}, в ответе ${sha256}`]
}
export async function inquiryProblems (
  path: string, expected: string
): Promise<string[]> {
  if (path !== expected) return [`inquiry_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла вопросов инспекции ${path}`]
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [`файл вопросов инспекции ${path} пуст`] : []
}
export async function consultProblems (
  path: string, expected: string
): Promise<string[]> {
  if (path !== expected) return [`question_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла вопроса консультации ${path}`]
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [`файл вопроса консультации ${path} пуст`] : []
}
// The spec of fixes an answer names: the path of the turn, a file that is not empty.
export async function fixSpecProblems (
  path: string, expected: string
): Promise<string[]> {
  if (path !== expected) return [`fix_spec_path ${path}: ожидался ${expected}`]
  if (!await isFile(path)) return [`нет файла спеки исправлений ${path}`]
  const text = await readFile(path, 'utf8')
  return text.trim() === '' ? [`файл спеки исправлений ${path} пуст`] : []
}
// The summary names every report by its file name, so no report drops out unseen.
export async function summaryProblems (
  summary: FactsSummary | undefined
): Promise<string[]> {
  if (summary === undefined) return []
  if (!await isFile(summary.path)) return [`нет сводки фактов ${summary.path}`]
  const text = await readFile(summary.path, 'utf8')
  const missing = summary.reports.map((report) => basename(report))
    .filter((name) => !text.includes(name))
  if (missing.length === 0) return []
  return [`сводка ${summary.path} не ссылается на отчёты ${missing.join(', ')}`]
}
