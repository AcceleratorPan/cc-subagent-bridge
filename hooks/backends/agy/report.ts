import type { FinalInfo, ThreadInfo } from '../../core/types'
import { formatReportBody, lastFooterId, modelAndEffort, REPORT_TAG, sessionUsage } from '../shared'

export const reportTags = [REPORT_TAG, '[cc-agy-bridge]']

export function formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string {
  let report = formatReportBody('agy', final)

  const warnings = Array.isArray(final.warnings) ? (final.warnings as unknown[]).map(w => String(w).trim()).filter(Boolean) : []
  if (warnings.length > 0) {
    report += `\n\nWarnings:\n${warnings.map(w => `- ${w}`).join('\n')}`
  }

  if (!thread) return report
  const parts = [`agy session ${thread.name ?? '(unnamed)'}`, `sessionId ${thread.threadId}`]
  const modelEffort = modelAndEffort(thread)
  if (modelEffort) parts.push(modelEffort)
  if (thread.sandbox) parts.push(`sandbox ${String(thread.sandbox)}`)
  if (final.usage) parts.push(sessionUsage(final.usage, 'run'))
  return `${report}\n\n${REPORT_TAG} ${parts.join(' · ')}`
}

/** Extracts the agy sessionId (UUID or non-UUID) from a `[cc-subagent-bridge]` (or legacy `[cc-agy-bridge]`) report footer. */
export function threadIdFromReport(report: string | undefined): string | undefined {
  return lastFooterId(report, /^\[(?:cc-subagent-bridge|cc-agy-bridge)\][^\n]*?\bsessionId (\S+)/gm)
}
