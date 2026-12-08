import type { PromptComposeInput, PromptComposeSection } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

const input: PromptComposeInput = {
  model: 'opus',
  promptModel: 'opus',
  surfaces: [],
  tools: [],
  outputStyle: null,
  traits: [],
}

const sections: readonly PromptComposeSection[] = [
  { id: 'intro', text: 'Base system prompt', scope: 'shared' },
]

describe('orchestration protocol', () => {
  test('appends the protocol to the main prompt when on', { options: { orchestrator: 'on' } }, async ($, on) => {
    let path: string | undefined
    on('prompt.compose', () => ({ sections }))
    on('fs.read', (_, e) => {
      path = e.path
      return { value: 'PROTOCOL' }
    })

    const result = await $.prompt.compose({ ...input, tools: ['Agent'] })
    const last = result.sections.at(-1)
    expect(last?.id).toBe('cc-subagent-bridge:orchestrator')
    expect(last?.scope).toBe('session')
    expect(last?.text).toBe('PROTOCOL')
    expect(path?.endsWith('/ORCHESTRATOR.md')).toBe(true)
  })

  test('leaves prompts without the Agent tool unchanged when on', { options: { orchestrator: 'on' } }, async ($, on) => {
    on('prompt.compose', () => ({ sections }))

    const result = await $.prompt.compose(input)
    expect(result.sections).toEqual(sections)
  })

  test('leaves the prompt sections unchanged when off', { options: { orchestrator: 'off' } }, async ($, on) => {
    on('prompt.compose', () => ({ sections }))

    const result = await $.prompt.compose({ ...input, tools: ['Agent'] })
    expect(result.sections).toEqual(sections)
  })

  test('appends the research addendum after the protocol in research mode', { options: { orchestrator: 'research' } }, async ($, on) => {
    on('prompt.compose', () => ({ sections }))
    on('fs.read', (_, e) => {
      if (e.path.endsWith('/ORCHESTRATOR.md')) return { value: 'BASE' }
      expect(e.path.endsWith('/ORCHESTRATOR-RESEARCH.md')).toBe(true)
      return { value: 'RESEARCH' }
    })

    const result = await $.prompt.compose({ ...input, tools: ['Agent'] })
    const last = result.sections.at(-1)
    expect(last?.id).toBe('cc-subagent-bridge:orchestrator')
    expect(last?.scope).toBe('session')
    expect(last?.text).toBe('BASE\n\nRESEARCH')
  })
})
