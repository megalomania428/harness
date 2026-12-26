import type { RemarkDb, RemarkDecision, RemarkEvent, RemarkStatus } from './remarks.ts'
// Not tied to stage 2: the final review checks the decisions on the remarks of its
// reviewers and experts with the same code.
// New remarks, accepted ones waiting for a fix and disputed ones after their
// consultation need a decision; done and rejected ones wait for their author and take
// one only as a review.
const REQUIRED: readonly RemarkStatus[] = ['open', 'accepted', 'disputed']
const CLOSED: readonly RemarkStatus[] = ['addressed', 'settled']
// What goes back to the architect before anything applies. Only a final answer has to
// decide every remark that needs it: a research or a question comes first.
export function decisionProblems (
  db: RemarkDb, decisions: readonly RemarkDecision[], complete: boolean
): string[] {
  const problems: string[] = []
  const seen = new Set<string>()
  for (const decision of decisions) {
    const remark = db.remarks.find((item) => item.id === decision.id)
    if (seen.has(decision.id)) problems.push(`${decision.id}: решений несколько`)
    seen.add(decision.id)
    if (remark === undefined) {
      problems.push(`${decision.id}: нет в базе замечаний`)
    } else if (CLOSED.includes(remark.status)) {
      problems.push(`${decision.id}: замечание закрыто (${remark.status}), решение не ` +
        'принимается')
    } else if (decision.decision === 'done' && remark.status !== 'accepted') {
      problems.push(`${decision.id}: done – только для принятого замечания (accepted), ` +
        `статус ${remark.status}`)
    }
  }
  if (!complete) return problems
  for (const remark of db.remarks) {
    if (REQUIRED.includes(remark.status) && !seen.has(remark.id)) {
      problems.push(`нет решения по ${remark.id} (${remark.status})`)
    }
  }
  return problems
}
// Accepted remarks are fixed by a new version: db is the base after the decisions.
export function needsFix (db: RemarkDb, decisions: readonly RemarkDecision[]): boolean {
  return decisions.some((item) => item.decision !== 'reject') ||
    db.remarks.some((remark) => remark.status === 'accepted')
}
function historyLine (event: RemarkEvent): string | undefined {
  if (event.kind === 'raised') return undefined
  if (event.kind === 'mark') {
    return `отметка ${event.mark} (${event.source})` +
      (event.text === '' ? '' : `: ${event.text}`)
  }
  const item = event.decision
  const severity = item.severity === undefined ? '' : `, тяжесть ${item.severity}`
  const property = item.property === undefined ? '' : `; свойство: ${item.property}`
  const scope = item.scope === undefined ? '' : `; область: ${item.scope}`
  return `решение ${item.decision} (${event.source}${severity}): ${item.reason}` +
    `${property}${scope}`
}
// The remarks that are not closed, each with its earlier decisions and marks; the ones
// that need a decision say so.
export function remarksText (db: RemarkDb, title: string): string {
  const open = db.remarks.filter((remark) => !CLOSED.includes(remark.status))
  if (open.length === 0) return `# ${title}\n\nОткрытых замечаний нет.\n`
  const lines = open.flatMap((remark) => [
    `- ${remark.id} [${remark.severity}] (${remark.status}` +
      `${REQUIRED.includes(remark.status) ? ', нужно решение' : ''}) ${remark.text}; ` +
      `свойство: ${remark.property}; область: ${remark.scope}`,
    ...remark.history.map(historyLine)
      .filter((line): line is string => line !== undefined)
      .map((line) => `  - ${line}`)
  ])
  return `# ${title}\n\n${lines.join('\n')}\n`
}
