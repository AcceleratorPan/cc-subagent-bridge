import { describe, expect, test } from 'claude-code/testing'
import { parseDirective, resolveSettings, roleInstructions, sessionName, slug } from './policy'

describe('agy parseDirective', () => {
  test('parses and strips leading @agy directive', () => {
    const { directive, body } = parseDirective('@agy model=gemini-4-carbon-low name=fix-build effort=xhigh sandbox=read-only new\nCheck tests.')
    expect(directive).toEqual({
      model: 'gemini-4-carbon-low',
      name: 'fix-build',
      effort: 'xhigh',
      sandbox: 'read-only',
      fresh: true,
    })
    expect(body).toBe('Check tests.')
  })

  test('rejects unsupported effort (ultra/max) and widening sandbox (danger-full-access)', () => {
    const { directive } = parseDirective('@agy effort=ultra sandbox=danger-full-access\nx')
    expect(directive).toEqual({})
    const { directive: dMax } = parseDirective('@agy effort=max\nx')
    expect(dMax).toEqual({})
  })

  test('ignores @agy in the middle of a prompt', () => {
    const { directive, body } = parseDirective('Please check @agy docs.')
    expect(directive).toEqual({})
    expect(body).toBe('Please check @agy docs.')
  })
})

describe('agy session names', () => {
  test('normalizes slug and claude-subagent- prefix', () => {
    expect(slug('Γεια σου!')).toBe('γεια-σου')
    expect(sessionName('fix-build')).toBe('claude-subagent-fix-build')
    expect(sessionName('claude-subagent-fix-build')).toBe('claude-subagent-fix-build')
    expect(sessionName('***')).toBe('claude-subagent-agent')
  })
})

describe('agy resolveSettings matrix', () => {
  test('enforces permissionMode x agySandbox x agyApproval x directive.sandbox min rules', () => {
    // bypassPermissions + agySandbox=workspace-write must NOT yield danger-full-access
    expect(
      resolveSettings({
        options: { agySandbox: 'workspace-write', agyApproval: 'follow-claude' },
        directive: {},
        permissionMode: 'bypassPermissions',
      }),
    ).toEqual({ sandbox: 'workspace-write', permission: 'workspace-auto', steerMode: 'queue' })

    // directive sandbox=read-only forces permission=read-only even under bypassPermissions + never-prompt
    expect(
      resolveSettings({
        options: { agySandbox: 'danger-full-access', agyApproval: 'never-prompt' },
        directive: { sandbox: 'read-only' },
        permissionMode: 'bypassPermissions',
      }),
    ).toEqual({ sandbox: 'read-only', permission: 'read-only', steerMode: 'queue' })

    // plan mode cannot be widened by agySandbox=danger-full-access or agyApproval=never-prompt
    expect(
      resolveSettings({
        options: { agySandbox: 'danger-full-access', agyApproval: 'never-prompt' },
        directive: { sandbox: 'workspace-write' },
        permissionMode: 'plan',
      }),
    ).toEqual({ sandbox: 'read-only', permission: 'read-only', steerMode: 'queue' })

    // default mode + agyApproval=read-only keeps sandbox workspace-write but caps permission at read-only
    expect(
      resolveSettings({
        options: { agySandbox: 'follow-claude', agyApproval: 'read-only' },
        directive: {},
        permissionMode: 'default',
      }),
    ).toEqual({ sandbox: 'workspace-write', permission: 'read-only', steerMode: 'queue' })

    // bypassPermissions + follow-claude yields danger-full-access + never-prompt
    expect(
      resolveSettings({
        options: { agySandbox: 'follow-claude', agyApproval: 'follow-claude' },
        directive: {},
        permissionMode: 'bypassPermissions',
      }),
    ).toEqual({ sandbox: 'danger-full-access', permission: 'never-prompt', steerMode: 'queue' })

    expect(
      resolveSettings({
        options: { agySteer: 'interrupt-and-resend' },
        directive: {},
      }).steerMode,
    ).toBe('interrupt-and-resend')
  })

  test('resolves model and effort (including lower/higher steps and dropping ultra/max)', () => {
    expect(
      resolveSettings({
        options: { agyModel: 'gemini-4-neon', agyEffort: 'medium' },
        directive: {},
        agentEffort: 'lower',
      }),
    ).toEqual({
      sandbox: 'workspace-write',
      permission: 'workspace-auto',
      steerMode: 'queue',
      defaultModel: 'gemini-4-neon',
      defaultEffort: 'medium',
      effortStep: -1,
    })

    expect(
      resolveSettings({
        options: { agyEffort: 'low' },
        directive: {},
        agentEffort: 'higher',
      }).effortStep,
    ).toBe(1)

    // ultra and max from Agent effort are dropped cleanly
    expect(resolveSettings({ options: {}, directive: {}, agentEffort: 'ultra' }).effort).toBeUndefined()
    expect(resolveSettings({ options: {}, directive: {}, agentEffort: 'max' }).effort).toBeUndefined()
    expect(resolveSettings({ options: {}, directive: {}, agentEffort: 'xhigh' }).effort).toBe('xhigh')
  })

  test('roleInstructions states subagent constraints and nesting guard', () => {
    const r = roleInstructions()
    expect(r).toContain('[Subagent context]')
    expect(r).toContain('Do not spawn nested subagents, swarms or background agents')
    expect(r).toContain('[End of subagent context]')
  })
})
