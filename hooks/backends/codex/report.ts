export type ThreadEvent = {
  threadId: string
  name: string | null
  resumed: boolean
  path: string | null
  model: string
  effort: string | null
  serviceTier: string | null
  sandbox: string | null
  approvalPolicy: string | null
  approvalsReviewer: string | null
}

export type Usage = { inputTokens: number; cachedInputTokens: number; outputTokens: number; reasoningOutputTokens: number }

export type FinalEvent = {
  status: 'completed' | 'interrupted' | 'failed' | string
  text: string
  error: string | null
  usage: Usage | null
  lastUsage: Usage | null
}

const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n))

/** One line naming the codex session, so Claude can find it again or read its rollout. */
export function threadLine(thread: ThreadEvent, usage: Usage | null): string {
  const parts = [`codex session ${thread.name ?? '(unnamed)'}`, `thread ${thread.threadId}`]
  parts.push([thread.model, thread.effort].filter(Boolean).join('/'))
  if (thread.serviceTier === 'priority') parts.push('fast')
  if (thread.sandbox) parts.push(`sandbox ${thread.sandbox}`)
  if (usage) {
    parts.push(
      `session tokens ${tokens(usage.inputTokens)} in (${tokens(usage.cachedInputTokens)} cached) / ${tokens(usage.outputTokens)} out`,
    )
  }
  if (thread.path) parts.push(`rollout ${thread.path}`)
  return `[cc-codex-bridge] ${parts.join(' · ')}`
}

export function formatReport(final: FinalEvent, thread: ThreadEvent | undefined): string {
  const body = final.text.trim()
  let report: string
  if (final.status === 'completed') report = body || '(codex finished without a final message)'
  else if (final.status === 'interrupted') report = `⚠ The codex turn was interrupted.${body ? `\n\nLast message:\n${body}` : ''}`
  else report = `⚠ The codex turn failed: ${final.error ?? final.status}${body ? `\n\nLast message:\n${body}` : ''}`
  return thread ? `${report}\n\n${threadLine(thread, final.usage)}` : report
}

/** The thread id a report's `[cc-codex-bridge]` line names, for a run that lost its state. */
export function threadIdFromReport(report: string | undefined): string | undefined {
  return report?.match(/\[cc-codex-bridge\][^\n]*\bthread ([0-9a-f-]{36})/)?.[1]
}
