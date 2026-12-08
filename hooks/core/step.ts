// What a bridged agent's next model step should be, read off its transcript.

export const HANDBACK = 'SubagentHandback'

/** The rows `$.session.messages({ agentId })` returns, as far as they matter here. */
type ToolResult = { text: string; isError?: boolean }

export type Row = {
  role: 'user' | 'assistant'
  text: string
  toolUses: readonly { tool_use_id: string; tool: string; input: Record<string, unknown>; text?: string; isError?: boolean }[]
  toolResults?: readonly (ToolResult & { tool_use_id: string })[]
}

export function toolResult(use: Row['toolUses'][number], rows: readonly Row[], after: number): ToolResult | undefined {
  if (use.text !== undefined) return { text: use.text, isError: use.isError }
  for (let i = after + 1; i < rows.length; i++) {
    const result = rows[i]!.toolResults?.find(t => t.tool_use_id === use.tool_use_id)
    if (result) return { text: result.text, isError: result.isError ?? use.isError }
  }
}

/** The same conversation as the next request carries it (`as: 'api'`): reminders included. */
export type ApiMessage = { role: 'user' | 'assistant'; content: readonly { type: string; text?: string }[] }

type StepPlan =
  | { kind: 'run'; input: string }
  | { kind: 'deliver'; report: string }
  | { kind: 'text'; text: string }

// Rows the engine writes itself, which are no instruction for the bridged agent.
const ENGINE_NOTE = /^\s*\[(?:handback-[a-z-]+|Request interrupted[^\]]*)\]/
// How a message sent to a busy agent reaches it: as a row, or as a reminder.
const RELAYED = /The coordinator sent a message while you were working:\n([\s\S]*?)\n\nAddress this before completing your current task\./

const lastAssistant = (messages: readonly { role: string }[]) => {
  let at = messages.length - 1
  while (at >= 0 && messages[at]!.role !== 'assistant') at--
  return at
}

/** True when the engine told this agent to report through SubagentHandback. */
export function handbackActive(api: readonly ApiMessage[]): boolean {
  return api.some(m => m.role === 'user' && m.content.some(b => b.type === 'text' && b.text?.includes(`${HANDBACK}(`)))
}

export function lastReport(rows: readonly Row[], ...tags: string[]): string | undefined {
  for (let i = rows.length - 1; i >= 0; i--) {
    const row = rows[i]!
    if (row.role !== 'assistant') continue
    const use = row.toolUses.find(u => u.tool === HANDBACK)
    if (use && typeof use.input.message === 'string') return use.input.message
    if (!row.toolUses.length && tags.some(tag => row.text.startsWith(tag) || row.text.includes('\n' + tag))) return row.text
  }
  return undefined
}

/** What Claude asked since the agent last answered: new rows, and messages relayed as reminders. */
export function newInstructions(rows: readonly Row[], api: readonly ApiMessage[]): string[] {
  const fromRows = rows
    .slice(lastAssistant(rows) + 1)
    .filter(r => r.role === 'user' && r.text.trim() !== '' && !ENGINE_NOTE.test(r.text))
    .map(r => RELAYED.exec(r.text)?.[1] ?? r.text)
  const fromReminders = api
    .slice(lastAssistant(api) + 1)
    .flatMap(m => m.content)
    .flatMap(b => (b.type === 'text' && b.text?.trimStart().startsWith('<system-reminder') ? [RELAYED.exec(b.text)?.[1]] : []))
    .filter((text): text is string => text !== undefined)
  return [...new Set([...fromRows, ...fromReminders].map(text => text.trim()).filter(Boolean))]
}

/**
 * New instructions since the agent last answered run the agent; an engine nudge
 * gets the last report again; anything else ends the turn quietly.
 */
export function planStep(rows: readonly Row[], api: readonly ApiMessage[], knownReport?: string, ...tags: string[]): StepPlan {
  const instructions = newInstructions(rows, api)
  if (instructions.length > 0) return { kind: 'run', input: instructions.join('\n\n') }

  const last = lastAssistant(rows)
  const report = knownReport ?? lastReport(rows, ...tags) ?? ''
  const nudged = rows.slice(last + 1).some(r => r.role === 'user' && ENGINE_NOTE.test(r.text))
  const handback = last >= 0 ? rows[last]!.toolUses.find(u => u.tool === HANDBACK) : undefined
  if (handback) {
    const answer = toolResult(handback, rows, last)?.text ?? ''
    // No hand-back for this agent after all: its plain text is the report.
    if (/not active|No such tool/.test(answer)) return { kind: 'text', text: report }
    if (nudged) return { kind: 'deliver', report }
    return { kind: 'text', text: '' }
  }
  if (nudged && report) return { kind: 'deliver', report }
  return { kind: 'text', text: report }
}
