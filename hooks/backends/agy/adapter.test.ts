import { describe, expect, test } from 'claude-code/testing'
import type { RunContext } from '../../core/types'
import { agyBackend } from './adapter'
import { roleInstructions } from './policy'

function makeCtx(input: string, overrides: Partial<RunContext> = {}): RunContext {
  const intent = agyBackend.parseIntent(input)
  return {
    agentId: 'agent_1',
    options: {},
    intent,
    rawInput: input,
    facts: { description: 'Fix build', permissionMode: 'default', effort: 'high' },
    description: 'Fix build',
    cwd: '/repo',
    socket: '/tmp/cc-subagent-bridge/agent_1.sock',
    continuing: false,
    forceFresh: false,
    agentEffort: 'high',
    ...overrides,
  }
}

describe('agyBackend.buildRunRequest', () => {
  test('produces pure request body without any argv or args fields', () => {
    const req = agyBackend.buildRunRequest(makeCtx('@agy model=gemini-4-carbon name=fix-build\nRepair tests'))
    expect(req).toEqual({
      op: 'run',
      agyPath: 'agy',
      cwd: '/repo',
      sessionId: undefined,
      name: 'claude-subagent-fix-build',
      reuseName: true,
      roleInstructions: roleInstructions(),
      claudeTools: true,
      claimSession: true,
      input: 'Repair tests',
      controlSocket: '/tmp/cc-subagent-bridge/agent_1.sock',
      model: 'gemini-4-carbon',
      effort: 'high',
      sandbox: 'workspace-write',
      permission: 'workspace-auto',
      steerMode: 'queue',
    })
    expect('argv' in req).toBe(false)
    expect('args' in req).toBe(false)
  })

  test('continuing session clears name, reuseName, and agentEffort', () => {
    const req = agyBackend.buildRunRequest(
      makeCtx('Follow up', { continuing: true, threadId: 'sess-xyz', agentEffort: undefined }),
    )
    expect(req).toMatchObject({
      sessionId: 'sess-xyz',
      name: undefined,
      reuseName: false,
    })
    expect(req.effort).toBeUndefined()
  })

  test('forceFresh overrides reuseName without mutating directive', () => {
    const ctx = makeCtx('@agy name=x\nRun', { forceFresh: true })
    const before = structuredClone(ctx.intent.directive)
    const req = agyBackend.buildRunRequest(ctx)
    expect(req.reuseName).toBe(false)
    expect(ctx.intent.directive).toEqual(before)
  })
})

describe('agyBackend.formatReport & threadIdFromReport', () => {
  const thread = {
    threadId: 'non-uuid-session_42',
    name: 'claude-subagent-fix',
    model: 'gemini-4-carbon',
    effort: 'low',
    sandbox: 'workspace-write',
  }

  test('formats completed, interrupted, failed, warnings, and halt reports and recovers non-UUID sessionIds', () => {
    const ok = agyBackend.formatReport({ status: 'completed', text: 'Fixed.', warnings: ['w1'] }, thread)
    expect(ok).toContain('Fixed.')
    expect(ok).toContain('- w1')
    expect(ok).toContain('[cc-subagent-bridge] agy session claude-subagent-fix · sessionId non-uuid-session_42')
    expect(agyBackend.threadIdFromReport(ok)).toBe('non-uuid-session_42')
    expect(agyBackend.threadIdFromReport('Done.\n\n[cc-agy-bridge] agy session claude-subagent-fix · sessionId legacy_42')).toBe('legacy_42')
  expect(agyBackend.threadIdFromReport(`[cc-agy-bridge] agy session claude-subagent-fix · sessionId legacy_42\n\n${ok}`)).toBe('non-uuid-session_42')

    const interrupted = agyBackend.formatReport({ status: 'interrupted', text: 'partial' }, thread)
    expect(interrupted).toContain('⚠ The agy turn was interrupted.')
    expect(interrupted).toContain('partial')

    const halted = agyBackend.formatReport({ status: 'failed', error: 'quota hit', halt: true }, thread)
    expect(halted).toContain('⚠ The agy turn failed: quota hit')
    expect(halted).toContain('Do not retry automatically')
  })
})

describe('agyBackend.describeAgent & threadNotice & runCommand', () => {
  test('describeAgent states concurrency limit, no-retry quota rule, and P0-calibrated effort keys', () => {
    const desc = agyBackend.describeAgent({})
    expect(desc).toContain('Keep at most 5 agy subagents running at once (codex subagents count separately).')
    expect(desc).toContain('do not retry: tell the user.')
    expect(desc).toContain('effort=<low|medium|high|xhigh>')
    expect(desc).toContain('SendMessage')
    expect(desc).toContain('cc-subagent-bridge/bin/agy-agent.mjs')
    expect(desc).toContain('always stop subagents via `TaskStop`')
    expect(desc).not.toContain('xhigh|max')
    expect(agyBackend.agentTools).toContain('SendMessage')
    expect(agyBackend.outboundTools).toEqual({ send_message: 'SendMessage' })

    const preemptDesc = agyBackend.describeAgent({ agySteer: 'interrupt-and-resend' })
    expect(preemptDesc).toContain('interrupt-and-resend')
  })

  test('threadNotice formats agy session summary', () => {
    expect(
      agyBackend.threadNotice(
        { threadId: 's1', name: 'claude-subagent-a', resumed: false, model: 'gemini-4-neon', effort: 'high', sandbox: 'read-only', permission: 'read-only' },
        'claude-subagent-a',
      ),
    ).toBe('agy session claude-subagent-a (new) · gemini-4-neon/high · sandbox read-only · permission read-only · sessionId s1')
  })

  test('runCommand handles usage success and degrades gracefully when usage fails', async () => {
    const ok = await agyBackend.runCommand({
      options: {},
      cwd: '/repo',
      pluginsAfter: [],
      runHelper: async op =>
        op === 'list'
          ? [{ type: 'sessions', data: [{ sessionId: 's1', name: 'claude-subagent-a', model: 'gemini-4-neon', updatedAt: 1700000000 }] }]
          : [{ type: 'usage', text: 'Gemini Models\tWeekly\t80%' }],
    })
    expect(ok.text).toContain('agySteer queue')
    expect(ok.text).toContain('claude-subagent-a  s1  gemini-4-neon')
    expect(ok.text).toContain('Gemini Models\tWeekly\t80%')

    const degraded = await agyBackend.runCommand({
      options: {},
      cwd: '/repo',
      pluginsAfter: ['other@m'],
      runHelper: async op => {
        if (op === 'usage') throw new Error('offline')
        return [{ type: 'sessions', data: [] }]
      },
    })
    expect(degraded.text).toContain('usage unavailable')
    expect(degraded.text).toContain('/agy order moves it last')
  })
})
