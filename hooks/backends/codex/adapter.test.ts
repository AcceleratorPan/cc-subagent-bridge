import { describe, expect, test } from 'claude-code/testing'
import type { RunContext } from '../../core/types'
import { codexBackend } from './adapter'
import { roleInstructions } from './policy'

function makeCtx(input: string, overrides: Partial<RunContext> = {}): RunContext {
  const intent = codexBackend.parseIntent(input)
  return {
    agentId: 'agent_1',
    options: {},
    intent,
    rawInput: input,
    facts: { backend: 'codex', description: 'Fix build script', permissionMode: 'default', effort: 'high' },
    description: 'Fix build script',
    cwd: '/repo',
    socket: '/tmp/cc-subagent-bridge/agent_1.sock',
    continuing: false,
    forceFresh: false,
    agentEffort: 'high',
    ...overrides,
  }
}

describe('codexBackend.buildRunRequest snapshots', () => {
  test('description-derived session name sets reuseName=false', () => {
    const req = codexBackend.buildRunRequest(makeCtx('Check tests'))
    expect(req).toEqual({
      op: 'run',
      codexPath: 'codex',
      cwd: '/repo',
      threadId: undefined,
      name: 'claude-subagent-fix-build-script',
      reuseName: false,
      developerInstructions: roleInstructions(),
      claudeTools: true,
      input: 'Check tests',
      controlSocket: '/tmp/cc-subagent-bridge/agent_1.sock',
      effort: 'high',
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    })
  })

  test('explicit name= sets reuseName=true and strips directive line', () => {
    const req = codexBackend.buildRunRequest(makeCtx('@codex name=auth-fix model=gpt-6-astra\nFix auth'))
    expect(req).toMatchObject({
      name: 'claude-subagent-auth-fix',
      reuseName: true,
      model: 'gpt-6-astra',
      input: 'Fix auth',
    })
  })

  test('explicit name= with new sets reuseName=false and fresh intent', () => {
    const ctx = makeCtx('@codex name=auth-fix new\nFresh run')
    expect(ctx.intent.fresh).toBe(true)
    expect(ctx.intent.requestedName).toBe('claude-subagent-auth-fix')
    const req = codexBackend.buildRunRequest(ctx)
    expect(req).toMatchObject({ name: 'claude-subagent-auth-fix', reuseName: false, input: 'Fresh run' })
  })

  test('continuing with threadId omits name, sets reuseName=false and keeps agentEffort undefined', () => {
    const ctx = makeCtx('Follow up', {
      continuing: true,
      threadId: '01900000-0000-7000-8000-000000000001',
      agentEffort: undefined,
    })
    const req = codexBackend.buildRunRequest(ctx)
    expect(req).toMatchObject({
      threadId: '01900000-0000-7000-8000-000000000001',
      name: undefined,
      reuseName: false,
    })
    expect(req.effort).toBeUndefined()
  })

  test('forceFresh sets reuseName=false without mutating directive', () => {
    const ctx = makeCtx('@codex name=auth-fix\nRun anyway', { forceFresh: true })
    const before = structuredClone(ctx.intent.directive)
    const req = codexBackend.buildRunRequest(ctx)
    expect(req.reuseName).toBe(false)
    expect(ctx.intent.directive).toEqual(before)
  })

  test('supports Agent effort lower, higher and ultra', () => {
    expect(codexBackend.buildRunRequest(makeCtx('x', { agentEffort: 'lower' })).effortStep).toBe(-1)
    expect(codexBackend.buildRunRequest(makeCtx('x', { agentEffort: 'higher' })).effortStep).toBe(1)
    expect(codexBackend.buildRunRequest(makeCtx('x', { agentEffort: 'ultra' })).effort).toBe('ultra')
  })

  test('maps permissionMode plan, auto, default and bypassPermissions', () => {
    expect(codexBackend.buildRunRequest(makeCtx('x', { facts: { backend: 'codex', description: 'd', permissionMode: 'plan' } }))).toMatchObject({
      sandbox: 'read-only',
      approvalPolicy: 'never',
    })
    expect(codexBackend.buildRunRequest(makeCtx('x', { facts: { backend: 'codex', description: 'd', permissionMode: 'auto' } }))).toMatchObject({
      sandbox: 'workspace-write',
      approvalPolicy: 'on-request',
      approvalsReviewer: 'auto_review',
    })
    expect(codexBackend.buildRunRequest(makeCtx('x', { facts: { backend: 'codex', description: 'd', permissionMode: 'default' } }))).toMatchObject({
      sandbox: 'workspace-write',
      approvalPolicy: 'never',
    })
    expect(codexBackend.buildRunRequest(makeCtx('x', { facts: { backend: 'codex', description: 'd', permissionMode: 'bypassPermissions' } }))).toMatchObject({
      sandbox: 'danger-full-access',
      approvalPolicy: 'never',
    })
  })

  test('falls back to rawInput when stripped body is empty', () => {
    const req = codexBackend.buildRunRequest(makeCtx('@codex name=only-header'))
    expect(req.input).toBe('@codex name=only-header')
  })
})

describe('codexBackend notices and prompts', () => {
  test('threadNotice matches original streamRun notice verbatim', () => {
    expect(
      codexBackend.threadNotice(
        {
          threadId: '01900000-0000-7000-8000-000000000001',
          name: 'claude-subagent-auth-fix',
          resumed: false,
          model: 'gpt-6-astra',
          effort: 'high',
          serviceTier: 'priority',
          sandbox: 'workspaceWrite',
        },
        'claude-subagent-auth-fix',
      ),
    ).toBe('codex session claude-subagent-auth-fix (new) · gpt-6-astra/high · fast · sandbox workspaceWrite · thread 01900000-0000-7000-8000-000000000001')

    expect(
      codexBackend.threadNotice(
        {
          threadId: 't-2',
          name: null,
          resumed: true,
          model: 'gpt-6-sol',
          effort: null,
          serviceTier: 'default',
          sandbox: null,
        },
        undefined,
      ),
    ).toBe('codex session (unnamed) (resumed) · gpt-6-sol · sandbox ? · thread t-2')
  })

  test('describeAgent and fallbackPrompt keep original text', () => {
    const desc = codexBackend.describeAgent({})
    expect(desc).toContain('Delegates a task to OpenAI Codex:')
    expect(desc).toContain("Defaults: model codex's own, effort codex's own, fast codex's own, sandbox follow-claude.")
    expect(desc).toContain('Keep at most 5 codex subagents running at once (agy subagents count separately).')
    expect(codexBackend.fallbackPrompt()).toContain('cc-subagent-bridge error: the Codex bridge did not handle this turn')
  })
})

test('/codex reads settings and sessions in one helper call', async () => {
  const calls: unknown[] = []
  const result = await codexBackend.runCommand({
    options: { codexPath: '/bin/codex', effort: 'high' },
    cwd: '/repo',
    args: '',
    pluginsAfter: ['other-plugin'],
    async runHelper(...args) {
      calls.push(args)
      return [
        { type: 'config', config: { model: 'codex-config', effort: 'medium' } },
        { type: 'threads', data: [{ id: 'thread-1', name: 'claude-subagent-build', model: 'codex-session', updatedAt: 123 }] },
      ]
    },
  })
  expect(calls).toEqual([['status', { cwd: '/repo', codexPath: '/bin/codex' }, 60_000]])
  expect(result.text).toContain('model codex-config · effort medium')
  expect(result.text).toContain('claude-subagent-build')
  expect(result.text).toContain('Plugin order: other-plugin')
})
