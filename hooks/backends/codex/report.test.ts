import { describe, expect, test } from 'claude-code/testing'
import { mirrorCommand, mirrorPatch } from '../../core/mirror'
import { movedLast, pluginsAfter } from '../../core/order'
import { formatReport, threadIdFromReport } from './report'

describe('reports', () => {
  const thread = {
    threadId: '01900000-0000-7000-8000-000000000001',
    name: 'claude-subagent-auth-fix',
    resumed: false,
    path: '/home/u/.codex/sessions/rollout.jsonl',
    model: 'gpt-6-astra',
    effort: 'high',
    serviceTier: 'priority',
    sandbox: 'workspace-write',
    approvalPolicy: 'never',
    approvalsReviewer: 'user',
  }
  const usage = { inputTokens: 41410, cachedInputTokens: 20480, outputTokens: 53, reasoningOutputTokens: 0 }

  test('carry a line naming the codex session and accept legacy tag on resume', () => {
    const report = formatReport({ status: 'completed', text: 'All done.', error: null, usage, lastUsage: null }, thread)
    expect(report).toContain('All done.')
    expect(report).toContain('[cc-subagent-bridge] codex session claude-subagent-auth-fix')
    expect(report).toContain('gpt-6-astra/high · fast')
    expect(threadIdFromReport(report)).toBe(thread.threadId)
    const legacy = `Done.\n\n[cc-codex-bridge] codex session claude-subagent-legacy · thread ${thread.threadId} · gpt-6-astra/high`
    expect(threadIdFromReport(legacy)).toBe(thread.threadId)
    const oldId = '01900000-0000-7000-8000-000000000002'
    expect(threadIdFromReport(`${legacy.replace(thread.threadId, oldId)}\n\n---\n\n${report}`)).toBe(thread.threadId)
  })

  test('say when the turn failed or was interrupted', () => {
    expect(formatReport({ status: 'failed', text: '', error: 'rate limited', usage: null, lastUsage: null }, undefined)).toBe(
      '⚠ The codex turn failed: rate limited',
    )
    expect(formatReport({ status: 'interrupted', text: 'half', error: null, usage: null, lastUsage: null }, undefined)).toContain(
      'interrupted',
    )
  })
})

describe('codex verbatim compatibility', () => {
  test('mirrorCommand and mirrorPatch keep exact codex strings when label is codex', () => {
    expect(mirrorCommand({ type: 'command', command: 'cmd', output: 'details\n', exitCode: null, status: 'declined', durationMs: 0 }, 'codex').answer).toEqual({
      deny: 'Command declined by the codex sandbox\ndetails\n',
    })
    const calls = mirrorPatch({
      type: 'patch',
      status: 'declined',
      changes: [
        { path: '/p/old.txt', kind: 'delete', movePath: null, diff: 'bye\n' },
        { path: '/p/a', kind: 'update', movePath: '/p/b', diff: '@@ -1 +1 @@\n-old\n+new\n' },
      ],
    }, 'codex')
    expect(calls[0]?.input).toEqual({ command: 'rm "/p/old.txt"', description: 'Delete /p/old.txt (codex apply_patch)' })
    expect(calls[2]?.input).toEqual({ command: 'mv "/p/a" "/p/b"', description: 'Move /p/a to /p/b (codex apply_patch)' })
    expect(calls.map(c => c.answer)).toEqual(Array.from({ length: 3 }, () => ({ deny: "codex's patch declined" })))
  })

  test('order helpers work for cc-subagent-bridge', () => {
    const enabled = { 'cc-subagent-bridge@cc-subagent-bridge': true, 'agent-radar@claude-code-mods': true }
    expect(pluginsAfter(enabled, 'cc-subagent-bridge')).toEqual(['agent-radar@claude-code-mods'])
    const moved = JSON.parse(movedLast(JSON.stringify({ enabledPlugins: enabled }), 'cc-subagent-bridge')!)
    expect(Object.keys(moved.enabledPlugins)).toEqual(['agent-radar@claude-code-mods', 'cc-subagent-bridge@cc-subagent-bridge'])
  })
})
