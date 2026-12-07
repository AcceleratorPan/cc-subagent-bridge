import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { AcpMapper } from './mapper.mjs'
import { decidePermission } from './permission.mjs'

// Real T0.3 captured notification sequence (sanitized workspace path)
const T03_UPDATES = [
  { sessionUpdate: 'session_info_update', title: 'Execute File And Shell Tasks' },
  { sessionUpdate: 'usage_update', used: 15120, size: 1048576 },
  {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_read_1',
    name: 'read_file',
    args: { Path: '/ws/hello.txt' },
    status: 'in_progress',
    kind: 'read',
    title: 'File hello.txt',
    locations: [{ path: '/ws/hello.txt' }],
    rawInput: { Path: '/ws/hello.txt' },
  },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_read_1',
    name: 'read_file',
    status: 'completed',
    kind: 'read',
    title: 'File hello.txt',
    locations: [{ path: '/ws/hello.txt' }],
    rawOutput: 'Showing lines 1-3 of 3\n1: alpha\n2: beta\n3: gamma',
    content: [{ type: 'content', content: { type: 'text', text: 'Showing lines 1-3 of 3\n1: alpha\n2: beta\n3: gamma' } }],
  },
  {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_exec_1',
    name: 'run_command',
    args: { CommandLine: 'echo hello', WaitMsBeforeAsync: 5000, toolSummary: 'Echo hello command' },
    status: 'in_progress',
    kind: 'execute',
    title: 'echo hello',
    rawInput: { CommandLine: 'echo hello', WaitMsBeforeAsync: 5000, toolSummary: 'Echo hello command' },
  },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_exec_1',
    name: 'run_command',
    status: 'completed',
    kind: 'execute',
    title: 'echo hello',
    rawInput: { CommandLine: 'echo hello', WaitMsBeforeAsync: 5000, toolSummary: 'Echo hello command' },
    rawOutput: { output: 'Command exited with code 0.\n\nCommand output:\nhello\r\n', exit_code: 0 },
    content: [{ type: 'content', content: { type: 'text', text: 'Command exited with code 0.\n\nCommand output:\nhello\r\n' } }],
  },
  { sessionUpdate: 'usage_update', used: 15240, size: 1048576 },
  {
    sessionUpdate: 'tool_call',
    toolCallId: 'call_edit_1',
    name: 'edit_file',
    status: 'in_progress',
    kind: 'edit',
    title: 'File hello.txt',
    locations: [{ path: '/ws/hello.txt' }],
    rawInput: { Path: '/ws/hello.txt', Replacement: 'BETA', Target: 'beta' },
  },
  {
    sessionUpdate: 'tool_call_update',
    toolCallId: 'call_edit_1',
    name: 'edit_file',
    status: 'completed',
    kind: 'edit',
    title: 'File hello.txt',
    locations: [{ path: '/ws/hello.txt' }],
    rawOutput: {},
    content: [{ type: 'diff', path: '/ws/hello.txt', newText: 'alpha\nBETA\ngamma\n', oldText: 'alpha\nbeta\ngamma\n' }],
  },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'All three steps—reading hello.txt, ' } },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'running `echo hello`, and updating `beta` to `BETA`—' } },
  { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'are complete.' } },
  { sessionUpdate: 'usage_update', used: 15343, size: 1048576 },
]

describe('AcpMapper', () => {
  it('maps the T0.3 captured notification sequence cleanly', () => {
    const mapper = new AcpMapper({ permission: 'workspace-auto' })
    mapper.endReplay()
    const emitted = T03_UPDATES.flatMap(u => mapper.onUpdate(u))
    assert.deepEqual(
      emitted.map(e => e.type),
      ['note', 'command-start', 'command', 'patch'],
    )
    assert.match(emitted[0].text, /read: File hello\.txt \(completed\)/)
    assert.deepEqual(emitted[1], { type: 'command-start', id: 'call_exec_1', command: 'echo hello' })
    assert.equal(emitted[2].id, 'call_exec_1')
    assert.equal(emitted[2].exitCode, 0)
    assert.equal(emitted[2].status, 'completed')
    assert.match(emitted[2].output, /hello/)
    assert.equal(emitted[3].type, 'patch')
    assert.equal(emitted[3].changes[0].kind, 'update')

    const fin = mapper.finish()
    assert.deepEqual(fin.events, [])
    assert.deepEqual(fin.warnings, [])
    assert.equal(fin.text, 'All three steps—reading hello.txt, running `echo hello`, and updating `beta` to `BETA`—are complete.')
  })

  it('drops all updates while replay gate is closed', () => {
    const mapper = new AcpMapper()
    assert.deepEqual(mapper.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old history' } }), [])
    assert.deepEqual(mapper.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'old_1', kind: 'execute', status: 'in_progress', title: 'ls' }), [])
    mapper.endReplay()
    assert.equal(mapper.finish().text, '')
  })

  it('forgets settled payloads while preserving deduplication and late permission paths', () => {
    const mapper = new AcpMapper({ replaying: false })
    const partial = {
      toolCallId: 'move-1',
      kind: 'move',
      rawInput: { Path: '/ws/a.txt', Text: 'unchanged'.repeat(1000) },
      locations: [{ path: '/ws/a.txt' }],
      content: [{ type: 'diff', path: '/ws/a.txt', newPath: '/outside/b.txt', oldText: 'old', newText: 'new' }],
      rawOutput: 'output'.repeat(1000),
    }
    const update = { ...partial, sessionUpdate: 'tool_call_update', status: 'completed' }
    assert.equal(mapper.onUpdate(update)[0].type, 'patch')
    assert.deepEqual(mapper.onUpdate(update), [])
    const late = mapper.mergeToolCall({ toolCallId: partial.toolCallId })
    assert.deepEqual(late.rawInput, { Path: '/ws/a.txt' })
    assert.deepEqual(late.content, [{ type: 'diff', path: '/ws/a.txt', newPath: '/outside/b.txt' }])
    assert.deepEqual(late.locations, partial.locations)
    assert.equal(late.rawOutput, undefined)
    const options = [{ kind: 'allow_once', optionId: 'allow' }, { kind: 'reject_once', optionId: 'deny' }]
    assert.equal(decidePermission('workspace-auto', late, options, '/ws').allowed, false)
  })

  it('merges incremental tool_call_update fields and enforces declined status', () => {
    const mapper = new AcpMapper({ permission: 'read-only', replaying: false })
    assert.deepEqual(
      mapper.onUpdate({
        sessionUpdate: 'tool_call',
        toolCallId: 'c1',
        kind: 'execute',
        status: 'in_progress',
        rawInput: { command: 'rm -rf /' },
      }),
      [{ type: 'command-start', id: 'c1', command: 'rm -rf /' }],
    )
    mapper.markDeclined('c1', 'rm -rf /')
    const out = mapper.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'c1',
      status: 'failed',
      rawOutput: { output: 'denied', exit_code: -1 },
    })
    assert.equal(out.length, 1)
    assert.equal(out[0].status, 'declined')
    assert.equal(out[0].command, 'rm -rf /')

    const fin = mapper.finish()
    assert.equal(fin.warnings.length, 1)
    assert.match(fin.warnings[0], /Declined 1 permission request\(s\) under policy read-only/)
  })

  it('backfills unfinished execute calls on finish and falls back to lastFlushedMessage', () => {
    const mapper = new AcpMapper({ replaying: false })
    mapper.onUpdate({ sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Running command now.' } })
    const started = mapper.onUpdate({ sessionUpdate: 'tool_call', toolCallId: 'c_hang', kind: 'execute', status: 'in_progress', title: 'sleep 99' })
    assert.deepEqual(started, [
      { type: 'message', text: 'Running command now.' },
      { type: 'command-start', id: 'c_hang', command: 'sleep 99' },
    ])
    const fin = mapper.finish()
    assert.deepEqual(fin.events, [
      {
        type: 'command',
        id: 'c_hang',
        command: 'sleep 99',
        output: '(agy ended before this command finished)',
        exitCode: null,
        status: 'failed',
        durationMs: null,
      },
    ])
    assert.equal(fin.text, 'Running command now.')
  })

  it('formats plan updates and detects read-only workspace violations while ignoring brain artifacts', () => {
    const mapper = new AcpMapper({ permission: 'read-only', replaying: false })
    const planEvents = mapper.onUpdate({
      sessionUpdate: 'plan',
      entries: [
        { content: 'Inspect files', status: 'completed' },
        { content: 'Write report', status: 'in_progress' },
        { content: 'Done', status: 'pending' },
      ],
    })
    assert.deepEqual(planEvents, [{ type: 'note', text: 'Plan:\n✓ Inspect files\n→ Write report\n· Done' }])

    // Internal brain plan artifact should NOT trigger read-only violation
    mapper.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'art_1',
      kind: 'edit',
      status: 'completed',
      locations: [{ path: '/Users/u/.gemini/antigravity-cli/brain/abc/implementation_plan.md' }],
      rawInput: { ArtifactMetadata: { Summary: 'plan' }, Path: '/Users/u/.gemini/antigravity-cli/brain/abc/implementation_plan.md' },
      content: [{ type: 'diff', path: '/Users/u/.gemini/antigravity-cli/brain/abc/implementation_plan.md', newText: 'plan' }],
    })
    assert.deepEqual(mapper.finish().warnings, [])

    // Workspace write under read-only DOES trigger violation warning
    mapper.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'ws_1',
      kind: 'delete',
      status: 'completed',
      locations: [{ path: '/ws/file.txt' }],
    })
    assert.deepEqual(mapper.finish().warnings, ['⚠ agy changed files although the run was read-only'])
  })

  it('suppresses duplicate notes for bridge send_message tool calls', () => {
    const mapper = new AcpMapper({ permission: 'workspace-auto', replaying: false })
    assert.deepEqual(
      mapper.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'mcp_1',
        kind: 'other',
        name: 'mcp_cc-bridge_send_message',
        status: 'completed',
      }),
      [],
    )
    assert.deepEqual(mapper.onUpdate({
      sessionUpdate: 'tool_call_update',
      toolCallId: 'mcp_2',
      kind: 'other',
      name: 'mcp_external_send_message',
      status: 'completed',
    }), [{ type: 'note', text: 'mcp_external_send_message (completed)' }])
    assert.deepEqual(
      mapper.onUpdate({
        sessionUpdate: 'tool_call_update',
        toolCallId: 'exec_1',
        kind: 'execute',
        title: 'echo send_message',
        status: 'completed',
        rawOutput: { output: 'send_message\n', exit_code: 0 },
      }),
      [
        {
          type: 'command',
          id: 'exec_1',
          command: 'echo send_message',
          output: 'send_message\n',
          exitCode: 0,
          status: 'completed',
          durationMs: null,
        },
      ],
    )
  })
})
