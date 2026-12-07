import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AGENT_FLAGS, assertNoAgentFlag, buildAgyArgs } from './args.mjs'

const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access']
const PERMISSIONS = ['read-only', 'workspace-auto', 'never-prompt']

describe('buildAgyArgs', () => {
  it('covers all sandbox x permission combinations without any custom-agent flag', () => {
    for (const sandbox of SANDBOXES) {
      for (const permission of PERMISSIONS) {
        const argv = buildAgyArgs({ sandbox, permission })
        const unrestricted = sandbox === 'danger-full-access' && permission === 'never-prompt'
        assert.deepEqual(argv, ['acp', '--stdio', unrestricted ? '--dangerously-skip-permissions' : '--sandbox'])
        for (const flag of AGENT_FLAGS) {
          assert.equal(argv.some(a => a === flag || a.startsWith(`${flag}=`)), false)
        }
      }
    }
  })
})

describe('assertNoAgentFlag', () => {
  it('rejects --agent, -agent, and = forms', () => {
    for (const bad of [
      ['acp', '--agent', 'foo'],
      ['acp', '--agent=foo'],
      ['acp', '-agent', 'foo'],
      ['acp', '-agent=foo'],
    ]) {
      assert.throws(() => assertNoAgentFlag(bad), /custom agent/)
    }
  })

  it('returns argv unchanged when clean', () => {
    const clean = ['acp', '--stdio', '--sandbox']
    assert.deepEqual(assertNoAgentFlag(clean), clean)
  })
})
