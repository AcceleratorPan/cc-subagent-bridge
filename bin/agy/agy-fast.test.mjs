import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { agyFastMcpServers } from './agy-fast.mjs'
import { AcpMapper } from './mapper.mjs'
import { decidePermission } from './permission.mjs'

const WS = '/ws'
const OPTIONS = [{ optionId: 'allow', kind: 'allow_once' }, { optionId: 'deny', kind: 'reject_once' }]

// Shapes captured from `agy acp` 1.5.25 with agy-fast 0.3.4 mounted as `agy-fast_fast`.
const call = (id, tool, rawInput) => ({
  sessionUpdate: 'tool_call', toolCallId: id, name: `mcp_agy-fast_fast_${tool}`,
  status: 'in_progress', kind: 'other', title: `Run mcp_agy-fast_fast_${tool}`, rawInput,
})
const done = (id, text) => ({
  sessionUpdate: 'tool_call_update', toolCallId: id, status: 'completed', kind: 'other', rawOutput: text,
  content: [{ type: 'content', content: { type: 'text', text } }],
})
const EDITS = {
  cwd: WS,
  edits: [
    { path: 'inventory.py', hunks: [{ target: 'a <= b', replacement: 'a < b' }] },
    { path: 'new.py', create: 'x = 1\n' },
  ],
  verify: 'python3 -m unittest',
}
const CHECKS = { cwd: WS, commands: [{ name: 'unit', command: 'python3 -m unittest' }, { command: 'git diff --stat' }] }

function run(updates) {
  const mapper = new AcpMapper({ replaying: false, cwd: WS })
  return updates.flatMap(update => mapper.onUpdate(update))
}

describe('agy-fast', () => {
  it('mounts an installed plugin server under its own name, unless disabled', () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-fast-'))
    const root = path.join(home, 'config', 'plugins', 'agy-fast')
    fs.mkdirSync(root, { recursive: true })
    fs.writeFileSync(path.join(root, 'plugin.json'), '{}')
    fs.writeFileSync(path.join(root, 'mcp_config.json'), JSON.stringify({ mcpServers: { fast: { command: 'node', args: ['${PLUGIN_ROOT}/dist/mcp-server.mjs'] } } }))
    assert.deepEqual(agyFastMcpServers(WS, { GEMINI_HOME: home }), [{
      name: 'agy-fast_fast', command: process.execPath, args: [`${root}/dist/mcp-server.mjs`], env: [{ name: 'PLUGIN_ROOT', value: root }],
    }])
    fs.writeFileSync(path.join(home, 'config', 'config.json'), JSON.stringify({ plugins: { 'agy-fast': { enabled: false } } }))
    assert.deepEqual(agyFastMcpServers(WS, { GEMINI_HOME: home }), [])
    fs.rmSync(home, { recursive: true })
  })

  it('mirrors apply_edits as file changes plus its verify command', () => {
    const events = run([call('e', 'apply_edits', EDITS), done('e', 'Applied edits to 2 file(s)')])
    assert.equal(events.length, 2)
    const [patch, verify] = events
    assert.equal(patch.type, 'patch')
    assert.deepEqual(patch.changes.map(c => [c.path, c.kind]), [['/ws/inventory.py', 'update'], ['/ws/new.py', 'add']])
    assert.match(patch.changes[0].diff, /^-a <= b$/m)
    assert.match(patch.changes[0].diff, /^\+a < b$/m)
    assert.equal(patch.changes[1].diff, 'x = 1\n')
    assert.deepEqual([verify.type, verify.command, verify.output], ['command', 'python3 -m unittest', 'Applied edits to 2 file(s)'])
  })

  it('mirrors run_checks as one command with all of its commands and output', () => {
    const events = run([call('c', 'run_checks', CHECKS), done('c', 'Checks: 2/2 passed')])
    assert.deepEqual(events.map(e => e.type), ['command-start', 'command'])
    assert.equal(events[1].command, 'python3 -m unittest\ngit diff --stat')
    assert.equal(events[1].output, 'Checks: 2/2 passed')
    assert.equal(events[1].status, 'completed')
  })

  it('treats read tools as searches and leaves other MCP tools alone', () => {
    const events = run([call('s', 'batch_search', { queries: [] }), done('s', 'hits')])
    assert.deepEqual(events, [{ type: 'note', text: 'search: Run mcp_agy-fast_fast_batch_search (completed)' }])
    const mapper = new AcpMapper({ replaying: false })
    const other = mapper.mergeToolCall({ toolCallId: 'o', kind: 'other', name: 'mcp_other_apply_edits' })
    assert.equal(other.kind, 'other')
  })

  it('applies the sandbox policy by what each tool does', () => {
    const mapper = new AcpMapper({ replaying: false, cwd: WS })
    const decide = (policy, tool, rawInput) =>
      decidePermission(policy, mapper.mergeToolCall(call(`${policy}-${tool}-${JSON.stringify(rawInput)}`, tool, rawInput)), OPTIONS, WS).allowed
    assert.equal(decide('read-only', 'batch_search', {}), true)
    assert.equal(decide('read-only', 'apply_edits', EDITS), false)
    assert.equal(decide('read-only', 'run_checks', CHECKS), false)
    assert.equal(decide('workspace-auto', 'apply_edits', EDITS), true)
    assert.equal(decide('workspace-auto', 'apply_edits', { ...EDITS, cwd: '/etc' }), false)
    assert.equal(decide('workspace-auto', 'apply_edits', { edits: [{ path: '../out.py', create: '' }] }), false)
    assert.equal(decide('workspace-auto', 'run_checks', CHECKS), true)
  })
})
