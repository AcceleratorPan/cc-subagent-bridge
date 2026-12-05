import type { FinalInfo, ThreadInfo } from '../../core/types'

export type AgyUsage = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheWriteInputTokens?: number
}

const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n))

export function sessionLine(thread: ThreadInfo, usage: AgyUsage | null): string {
  const parts = [`agy session ${thread.name ?? '(unnamed)'}`, `sessionId ${thread.threadId}`]
  const modelEffort = [thread.model, thread.effort].filter(Boolean).join('/')
  if (modelEffort) parts.push(String(modelEffort))
  if (thread.sandbox) parts.push(`sandbox ${String(thread.sandbox)}`)
  if (usage) {
    parts.push(
      `session tokens ${tokens(usage.inputTokens)} in (${tokens(usage.cachedInputTokens)} cached) / ${tokens(usage.outputTokens)} out`,
    )
  }
  return `[cc-agy-bridge] ${parts.join(' · ')}`
}

export function formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string {
  const body = String(final.text ?? '').trim()
  let report: string
  if (final.status === 'completed') {
    report = body || '(agy finished without a final message)'
  } else if (final.status === 'interrupted') {
    report = `⚠ The agy turn was interrupted.${body ? `\n\nLast message:\n${body}` : ''}`
  } else {
    const errText = String(final.error ?? final.status)
    const haltNote = final.halt && !/do not retry/i.test(errText) ? ' (Do not retry automatically; inform the user.)' : ''
    report = `⚠ The agy turn failed: ${errText}${haltNote}${body ? `\n\nLast message:\n${body}` : ''}`
  }

  const warnings = Array.isArray(final.warnings) ? (final.warnings as unknown[]).map(w => String(w).trim()).filter(Boolean) : []
  if (warnings.length > 0) {
    report += `\n\nWarnings:\n${warnings.map(w => `- ${w}`).join('\n')}`
  }

  const usage = (final.usage ?? null) as AgyUsage | null
  return thread ? `${report}\n\n${sessionLine(thread, usage)}` : report
}

/** Extracts the agy sessionId (UUID or non-UUID) from a `[cc-agy-bridge]` report footer. */
export function threadIdFromReport(report: string | undefined): string | undefined {
  return report?.match(/\[cc-agy-bridge\][^\n]*\bsessionId (\S+)/)?.[1]
}
