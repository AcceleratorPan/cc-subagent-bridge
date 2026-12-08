import type { FinalInfo, ThreadInfo } from '../../core/types'
import { formatReportBody, lastFooterId, modelAndEffort, REPORT_TAG, sessionUsage } from '../shared'

export const reportTags = [REPORT_TAG, '[cc-codex-bridge]']

/** One line naming the codex session, so Claude can find it again or read its rollout. */
export function formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string {
  const report = formatReportBody('codex', final)
  if (!thread) return report
  const parts = [`codex session ${thread.name ?? '(unnamed)'}`, `thread ${thread.threadId}`]
  const modelEffort = modelAndEffort(thread)
  if (modelEffort) parts.push(modelEffort)
  if (thread.serviceTier === 'priority') parts.push('fast')
  if (thread.sandbox) parts.push(`sandbox ${thread.sandbox}`)
  if (final.usage) parts.push(sessionUsage(final.usage))
  if (thread.path) parts.push(`rollout ${thread.path}`)
  return `${report}\n\n${REPORT_TAG} ${parts.join(' · ')}`
}

/** The thread id a report's `[cc-subagent-bridge]` (or legacy `[cc-codex-bridge]`) line names, for a run that lost its state. */
export function threadIdFromReport(report: string | undefined): string | undefined {
  return lastFooterId(report, /^\[(?:cc-subagent-bridge|cc-codex-bridge)\][^\n]*?\bthread ([0-9a-f-]{36})/gm)
}
