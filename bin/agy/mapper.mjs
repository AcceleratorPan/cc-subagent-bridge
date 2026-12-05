import { buildPatchChanges } from './diff.mjs'
import { isBridgeSendMessage } from './permission.mjs'

const OUTPUT_LIMIT = 30_000
const SUMMARY_LIMIT = 200

function clip(text, limit) {
  const flat = String(text ?? '').replace(/\s+/g, ' ').trim()
  return flat.length > limit ? flat.slice(0, limit - 1) + '…' : flat
}

function truncateOutput(text) {
  const s = String(text ?? '')
  return s.length > OUTPUT_LIMIT ? s.slice(0, OUTPUT_LIMIT) + '\n… (output truncated)' : s
}

function extractCommand(entry) {
  const raw = entry.rawInput ?? {}
  const cmd = raw.CommandLine ?? raw.command
  if (typeof cmd === 'string' && cmd.trim()) return cmd
  if (Array.isArray(cmd) && cmd.length) return cmd.map(String).join(' ')
  return String(entry.title || entry.name || 'command')
}

function extractExecuteOutput(entry) {
  const texts = []
  for (const item of entry.content ?? []) {
    if (item?.type === 'content' && item.content?.type === 'text' && typeof item.content.text === 'string') {
      texts.push(item.content.text)
    } else if (item?.type === 'text' && typeof item.text === 'string') {
      texts.push(item.text)
    }
  }
  if (texts.length > 0) return truncateOutput(texts.join('\n'))
  if (typeof entry.rawOutput === 'string') return truncateOutput(entry.rawOutput)
  if (entry.rawOutput && typeof entry.rawOutput.output === 'string') return truncateOutput(entry.rawOutput.output)
  return ''
}

function isInternalPlanArtifact(entry) {
  if (!entry.rawInput?.ArtifactMetadata) return false
  const p = String(entry.locations?.[0]?.path ?? entry.rawInput?.Path ?? '')
  return p.includes('/.gemini/') && p.includes('/brain/')
}

export class AcpMapper {
  constructor({ permission = 'workspace-auto', replaying = true } = {}) {
    this.permission = permission
    this.replaying = replaying
    this.calls = new Map()
    this.textBuffer = ''
    this.lastFlushedMessage = ''
    this.declinedRecords = []
    this.readOnlyViolated = false
  }

  endReplay() {
    this.replaying = false
  }

  mergeToolCall(partial) {
    const id = partial?.toolCallId
    if (!id) return undefined
    const prev = this.calls.get(id) ?? {
      toolCallId: id,
      kind: undefined,
      title: undefined,
      name: undefined,
      status: undefined,
      rawInput: undefined,
      rawOutput: undefined,
      content: [],
      locations: [],
      startEmitted: false,
      done: false,
      declined: false,
    }
    if (partial.kind !== undefined) prev.kind = partial.kind
    if (partial.title !== undefined) prev.title = partial.title
    if (partial.name !== undefined) prev.name = partial.name
    if (partial.status !== undefined) prev.status = partial.status
    if (partial.rawInput !== undefined) {
      prev.rawInput =
        partial.rawInput && typeof partial.rawInput === 'object' && !Array.isArray(partial.rawInput)
          ? { ...(prev.rawInput ?? {}), ...partial.rawInput }
          : partial.rawInput
    }
    if (partial.rawOutput !== undefined) prev.rawOutput = partial.rawOutput
    if (Array.isArray(partial.content) && partial.content.length > 0) prev.content = partial.content
    if (Array.isArray(partial.locations) && partial.locations.length > 0) prev.locations = partial.locations
    this.calls.set(id, prev)
    return prev
  }

  getToolCall(toolCallId) {
    return this.calls.get(toolCallId)
  }

  markDeclined(toolCallId, fallbackLabel) {
    const entry = toolCallId ? this.calls.get(toolCallId) : undefined
    if (entry) entry.declined = true
    const label = fallbackLabel || entry?.title || entry?.kind || toolCallId || 'unknown'
    this.declinedRecords.push(label)
  }

  flushText(events) {
    const text = this.textBuffer.trim()
    this.textBuffer = ''
    if (!text) return
    this.lastFlushedMessage = text
    events.push({ type: 'message', text })
  }

  onUpdate(update) {
    if (this.replaying || !update) return []
    const events = []
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        if (update.content?.type === 'text' && typeof update.content.text === 'string') {
          this.textBuffer += update.content.text
        } else if (typeof update.content === 'string') {
          this.textBuffer += update.content
        }
        return events
      }
      case 'agent_thought_chunk':
      case 'user_message_chunk':
      case 'usage_update':
      case 'available_commands_update':
      case 'current_mode_update':
      case 'config_option_update':
      case 'session_info_update':
        return events
      case 'plan': {
        const items = update.entries ?? update.plan ?? []
        if (Array.isArray(items) && items.length > 0) {
          this.flushText(events)
          const mark = { completed: '✓', in_progress: '→', inProgress: '→', pending: '·' }
          const lines = items.map(s => `${mark[s.status] ?? '·'} ${s.content ?? s.step ?? ''}`)
          events.push({ type: 'note', text: `Plan:\n${lines.join('\n')}` })
        }
        return events
      }
      case 'tool_call':
      case 'tool_call_update': {
        const entry = this.mergeToolCall(update)
        if (!entry) return events
        const terminal = entry.status === 'completed' || entry.status === 'failed' || entry.status === 'cancelled'
        if (entry.kind === 'execute' && !entry.startEmitted && !entry.done && !terminal) {
          this.flushText(events)
          entry.startEmitted = true
          events.push({ type: 'command-start', id: entry.toolCallId, command: extractCommand(entry) })
          return events
        }
        if (terminal && !entry.done) {
          this.flushText(events)
          entry.done = true
          this.emitTerminalTool(entry, events)
        }
        return events
      }
      default:
        return events
    }
  }

  emitTerminalTool(entry, events) {
    const status = entry.declined ? 'declined' : entry.status === 'completed' ? 'completed' : 'failed'
    switch (entry.kind) {
      case 'execute': {
        const exitCode = entry.rawOutput?.exit_code ?? entry.rawOutput?.exitCode ?? null
        events.push({
          type: 'command',
          id: entry.toolCallId,
          command: extractCommand(entry),
          output: extractExecuteOutput(entry),
          exitCode: typeof exitCode === 'number' ? exitCode : null,
          status,
          durationMs: null,
        })
        break
      }
      case 'edit':
      case 'delete':
      case 'move': {
        const changes = buildPatchChanges(entry)
        if (changes.length > 0) {
          events.push({ type: 'patch', id: entry.toolCallId, status, changes })
          if (this.permission === 'read-only' && status === 'completed' && !isInternalPlanArtifact(entry)) {
            this.readOnlyViolated = true
          }
        } else {
          const target = entry.locations?.[0]?.path ?? entry.rawInput?.Path ?? entry.rawInput?.path ?? entry.title ?? 'file'
          const verb = entry.kind === 'delete' ? 'Deleted' : entry.kind === 'move' ? 'Moved' : 'Edited'
          events.push({ type: 'note', text: `${verb} ${target} (${status})` })
        }
        break
      }
      case 'read':
      case 'search':
      case 'fetch': {
        const detail = entry.title || entry.locations?.[0]?.path || entry.name || 'done'
        events.push({ type: 'note', text: clip(`${entry.kind}: ${detail} (${status})`, SUMMARY_LIMIT) })
        break
      }
      case 'think':
      case 'switch_mode':
        break
      default: {
        if (isBridgeSendMessage(entry)) break
        const detail = entry.title || entry.name || entry.kind || 'tool'
        events.push({ type: 'note', text: clip(`${detail} (${status})`, SUMMARY_LIMIT) })
        break
      }
    }
  }

  flushInterruptedTools() {
    const events = []
    this.flushText(events)
    for (const entry of this.calls.values()) {
      if (entry.kind === 'execute' && entry.startEmitted && !entry.done) {
        entry.done = true
        events.push({
          type: 'command',
          id: entry.toolCallId,
          command: extractCommand(entry),
          output: '(interrupted by mid-turn steer)',
          exitCode: null,
          status: 'failed',
          durationMs: null,
        })
      }
    }
    return events
  }

  finish() {
    const events = []
    const warnings = []
    for (const entry of this.calls.values()) {
      if (entry.kind === 'execute' && entry.startEmitted && !entry.done) {
        entry.done = true
        events.push({
          type: 'command',
          id: entry.toolCallId,
          command: extractCommand(entry),
          output: '(agy ended before this command finished)',
          exitCode: null,
          status: 'failed',
          durationMs: null,
        })
      }
    }
    if (this.declinedRecords.length > 0) {
      const msg = `Declined ${this.declinedRecords.length} permission request(s) under policy ${this.permission}: ${this.declinedRecords.join(', ')}`
      events.push({ type: 'note', text: msg })
      warnings.push(msg)
    }
    if (this.readOnlyViolated) {
      warnings.push('⚠ agy changed files although the run was read-only')
    }
    const text = this.textBuffer.trim() || this.lastFlushedMessage
    return { events, text, warnings }
  }
}
