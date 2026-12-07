import type { FinalInfo, ThreadInfo } from '../../core/types'
import { sessionUsage } from '../shared'

export type AgyUsage = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheWriteInputTokens?: number
}

export function sessionLine(thread: ThreadInfo, usage: AgyUsage | null): string {
  const parts = [`agy session ${thread.name ?? '(unnamed)'}`, `sessionId ${thread.threadId}`]
  const modelEffort = [thread.model, thread.effort].filter(Boolean).join('/')
  if (modelEffort) parts.push(String(modelEffort))
  if (thread.sandbox) parts.push(`sandbox ${String(thread.sandbox)}`)
  if (usage) parts.push(sessionUsage(usage))
  return `[cc-subagent-bridge] ${parts.join(' · ')}`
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

/** Extracts the agy sessionId (UUID or non-UUID) from a `[cc-subagent-bridge]` (or legacy `[cc-agy-bridge]`) report footer. */
export function threadIdFromReport(report: string | undefined): string | undefined {
  const footers = (report ?? '').matchAll(/\[(?:cc-subagent-bridge|cc-agy-bridge)\][^\n]*\bsessionId (\S+)/g)
  return [...footers].at(-1)?.[1]
}
