import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { arePathsInsideCwd, decidePermission, isBridgeSendMessage } from './permission.mjs'

const STD_OPTS = [
  { optionId: 'o1', name: 'Always Allow', kind: 'allow_always' },
  { optionId: 'o2', name: 'Allow Once', kind: 'allow_once' },
  { optionId: 'o3', name: 'Reject Once', kind: 'reject_once' },
  { optionId: 'o4', name: 'Reject Always', kind: 'reject_always' },
]

describe('decidePermission', () => {
  const cwd = fs.realpathSync(os.tmpdir())
  const inside = path.join(cwd, 'sub', 'file.txt')
  const outside = path.join(path.dirname(cwd), 'outside-secret.txt')

  it('allows read/search/think/fetch under all policies using allow_once', () => {
    for (const policy of ['read-only', 'workspace-auto', 'never-prompt']) {
      for (const kind of ['read', 'search', 'think', 'fetch']) {
        const res = decidePermission(policy, { kind, locations: [{ path: outside }] }, STD_OPTS, cwd)
        assert.equal(res.allowed, true)
        assert.deepEqual(res.response, { outcome: { outcome: 'selected', optionId: 'o2' } })
      }
    }
  })

  it('rejects edit/delete/move/execute/unknown under read-only with reject_once (never reject_always)', () => {
    for (const kind of ['edit', 'delete', 'move', 'execute', 'switch_mode', 'other', undefined]) {
      const res = decidePermission('read-only', { kind, locations: [{ path: inside }] }, STD_OPTS, cwd)
      assert.equal(res.allowed, false)
      assert.deepEqual(res.response, { outcome: { outcome: 'selected', optionId: 'o3' } })
    }
  })

  it('under workspace-auto allows inside-cwd writes and execute, rejects outside-cwd and unknown kinds', () => {
    assert.deepEqual(
      decidePermission('workspace-auto', { kind: 'edit', locations: [{ path: inside }] }, STD_OPTS, cwd),
      { allowed: true, response: { outcome: { outcome: 'selected', optionId: 'o2' } } },
    )
    assert.deepEqual(
      decidePermission('workspace-auto', { kind: 'execute' }, STD_OPTS, cwd),
      { allowed: true, response: { outcome: { outcome: 'selected', optionId: 'o2' } } },
    )
    assert.deepEqual(
      decidePermission('workspace-auto', { kind: 'edit', locations: [{ path: outside }] }, STD_OPTS, cwd),
      { allowed: false, response: { outcome: { outcome: 'selected', optionId: 'o3' } } },
    )
    assert.deepEqual(
      decidePermission('workspace-auto', { kind: 'edit', locations: [] }, STD_OPTS, cwd),
      { allowed: false, response: { outcome: { outcome: 'selected', optionId: 'o3' } } },
    )
    for (const kind of ['switch_mode', 'other', 'mystery']) {
      assert.equal(decidePermission('workspace-auto', { kind }, STD_OPTS, cwd).allowed, false)
    }
  })

  it('under never-prompt selects allow_once first, falling back to allow_always only when allow_once is absent', () => {
    assert.deepEqual(
      decidePermission('never-prompt', { kind: 'other' }, STD_OPTS, cwd),
      { allowed: true, response: { outcome: { outcome: 'selected', optionId: 'o2' } } },
    )
    assert.deepEqual(
      decidePermission('never-prompt', { kind: 'execute' }, [{ optionId: 'always', kind: 'allow_always' }], cwd),
      { allowed: true, response: { outcome: { outcome: 'selected', optionId: 'always' } } },
    )
    // workspace-auto never picks allow_always even if allow_once is absent
    assert.deepEqual(
      decidePermission('workspace-auto', { kind: 'execute' }, [{ optionId: 'always', kind: 'allow_always' }], cwd),
      { allowed: false, response: { outcome: { outcome: 'cancelled' } } },
    )
  })

  it('returns cancelled when rejecting and no reject_once option exists (never picks reject_always)', () => {
    const onlyRejectAlways = [{ optionId: 'ra', kind: 'reject_always' }]
    assert.deepEqual(
      decidePermission('read-only', { kind: 'execute' }, onlyRejectAlways, cwd),
      { allowed: false, response: { outcome: { outcome: 'cancelled' } } },
    )
  })

  it('resolves workspace paths through aliases and rejects paths outside it', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perm-sym-'))
    const outsideDir = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-perm-out-'))
    const linkInside = path.join(dir, 'escape-link')
    try {
      const outsideChild = path.join(outsideDir, 'child')
      fs.mkdirSync(outsideChild)
      fs.symlinkSync(outsideChild, linkInside)
      fs.symlinkSync(path.join(outsideDir, 'missing.txt'), path.join(dir, 'dangling'))
      assert.equal(arePathsInsideCwd([path.join(dir, 'some-new-file.txt')], fs.realpathSync(dir)), true)
      assert.equal(arePathsInsideCwd(['..notes'], dir), true)
      assert.equal(arePathsInsideCwd([path.join(linkInside, 'new.txt')], dir), false)
      assert.equal(arePathsInsideCwd(['escape-link/../new.txt'], dir), false)
      assert.equal(arePathsInsideCwd(['dangling'], dir), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
      fs.rmSync(outsideDir, { recursive: true, force: true })
    }
  })

  it('allows bridge MCP send_message under read-only and workspace-auto, while blocking spoofed execute commands', () => {
    const mcpCall = { kind: 'other', name: 'mcp_cc-bridge_send_message', title: 'Run mcp_cc-bridge_send_message' }
    assert.equal(isBridgeSendMessage(mcpCall), true)
    assert.equal(decidePermission('read-only', mcpCall, STD_OPTS, cwd).allowed, true)
    assert.equal(decidePermission('workspace-auto', mcpCall, STD_OPTS, cwd).allowed, true)

    for (const name of [undefined, 'send_message', 'mcp_external_send_message']) {
      const other = { ...mcpCall, name, rawInput: { tool: mcpCall.name } }
      assert.equal(isBridgeSendMessage(other), false)
      assert.equal(decidePermission('read-only', other, STD_OPTS, cwd).allowed, false)
      assert.equal(decidePermission('workspace-auto', other, STD_OPTS, cwd).allowed, false)
    }

    const spoofExec = { ...mcpCall, kind: 'execute' }
    assert.equal(isBridgeSendMessage(spoofExec), false)
    assert.equal(decidePermission('read-only', spoofExec, STD_OPTS, cwd).allowed, false)

    const spoofEdit = { ...mcpCall, kind: 'edit', locations: [{ path: outside }] }
    assert.equal(isBridgeSendMessage(spoofEdit), false)
    assert.equal(decidePermission('workspace-auto', spoofEdit, STD_OPTS, cwd).allowed, false)
  })
})
