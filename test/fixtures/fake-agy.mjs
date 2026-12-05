#!/usr/bin/env node
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import { createInterface } from 'node:readline'

const scenario = process.env.FAKE_AGY_SCENARIO || 'multi-tool'
const logFile = process.env.FAKE_AGY_LOG || ''
const noResume = process.env.FAKE_AGY_NO_RESUME === '1'

function record(entry) {
  if (!logFile) return
  fs.appendFileSync(logFile, JSON.stringify({ pid: process.pid, ...entry }) + '\n')
}

record({ event: 'start', argv: process.argv.slice(2) })

if (process.argv[2] === 'usage') {
  process.stdout.write(
    'Gemini Models\tWeekly Limit Remaining\t80%\t2026-12-08T00:00:00Z\n' +
      'Gemini Models\tFive Hour Limit Remaining\t90%\t2026-12-06T05:00:00Z\n',
  )
  process.exit(0)
}

if (process.argv[2] !== 'acp') {
  process.stderr.write(`fake-agy: unexpected subcommand ${process.argv[2]}\n`)
  process.exit(2)
}

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + '\n')
}

function respond(id, result) {
  send({ jsonrpc: '2.0', id, result })
}

function respondError(id, code, message) {
  send({ jsonrpc: '2.0', id, error: { code, message } })
}

function notify(method, params) {
  send({ jsonrpc: '2.0', method, params })
}

let serverReqId = 1000
const serverPending = new Map()
function requestClient(method, params) {
  const id = serverReqId++
  return new Promise(resolve => {
    serverPending.set(id, resolve)
    send({ jsonrpc: '2.0', id, method, params })
  })
}

const MODELS = {
  availableModels: [
    { modelId: 'gemini-4-neon-high', name: 'Gemini 4 Neon (High)' },
    { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon (Low)' },
  ],
  currentModelId: 'gemini-4-neon-high',
}

const CONFIG_OPTIONS = [
  {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-neon',
    options: [
      { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
    ],
  },
  {
    id: 'thought_level',
    name: 'Thinking Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  },
  {
    id: 'mode',
    name: 'Mode',
    category: 'mode',
    type: 'select',
    currentValue: 'default',
    options: [
      { value: 'default', name: 'Default' },
      { value: 'plan', name: 'Plan' },
    ],
  },
]

let currentConfigOptions = CONFIG_OPTIONS.map(o => ({ ...o }))

function updateConfigOption(configId, value) {
  currentConfigOptions = currentConfigOptions.map(o => (o.id === configId ? { ...o, currentValue: value } : o))
  return currentConfigOptions
}

function respondConfig(method, id, params) {
  if (method === 'session/set_config_option' && params?.configId) {
    respond(id, { configOptions: updateConfigOption(params.configId, params.value) })
    return
  }
  if (method === 'session/set_mode' && params?.modeId) {
    respond(id, { configOptions: updateConfigOption('mode', params.modeId) })
    return
  }
  respond(id, { configOptions: currentConfigOptions })
}

let activePromptId = null
let activeSessionId = 'sess-fake-1'
let promptCount = 0
let storedMcpServers = []

const rl = createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
rl.on('line', async line => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }

  if (msg.id !== undefined && msg.method === undefined) {
    const resolve = serverPending.get(msg.id)
    if (resolve) {
      serverPending.delete(msg.id)
      resolve(msg.result ?? msg.error)
    }
    return
  }

  const { id, method, params = {} } = msg
  record({ event: 'rpc', method, params })

  if (method === 'session/cancel') {
    if (activePromptId !== null) {
      const pid = activePromptId
      activePromptId = null
      respond(pid, { stopReason: 'cancelled', usage: { inputTokens: 10, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 2, thoughtTokens: 0 } })
    }
    return
  }

  if (id === undefined) return

  switch (method) {
    case 'initialize':
      respond(id, {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          sessionCapabilities: noResume ? { load: {} } : { resume: {}, load: {} },
        },
        authMethods: [{ id: 'oauth-personal', name: 'Log in with Google' }],
      })
      break

    case 'session/new': {
      if (scenario === 'auth-error') {
        respondError(id, -32000, 'Authentication required')
        break
      }
      if (scenario === 'steer-test') {
        await new Promise(r => setTimeout(r, 350))
      }
      activeSessionId = process.env.FAKE_AGY_SESSION_ID || 'sess-fake-1'
      storedMcpServers = Array.isArray(params?.mcpServers) ? params.mcpServers : []
      respond(id, {
        sessionId: activeSessionId,
        models: MODELS,
        configOptions: CONFIG_OPTIONS,
      })
      break
    }

    case 'session/resume': {
      if (scenario === 'load-not-found') {
        respondError(id, -32002, `Session not found: ${params.sessionId}`)
        break
      }
      activeSessionId = params.sessionId
      respond(id, {
        sessionId: activeSessionId,
        models: MODELS,
        configOptions: CONFIG_OPTIONS,
      })
      break
    }

    case 'session/load': {
      if (scenario === 'load-not-found') {
        respondError(id, -32002, `Session not found: ${params.sessionId}`)
        break
      }
      activeSessionId = params.sessionId
      // Replay history BEFORE returning session/load response
      notify('session/update', {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'user_message_chunk', content: { type: 'text', text: 'old user message' } },
      })
      notify('session/update', {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'tool_call', toolCallId: 'old_exec', kind: 'execute', status: 'in_progress', title: 'echo old' },
      })
      notify('session/update', {
        sessionId: activeSessionId,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'old_exec',
          kind: 'execute',
          status: 'completed',
          title: 'echo old',
          rawOutput: { output: 'old\n', exit_code: 0 },
        },
      })
      notify('session/update', {
        sessionId: activeSessionId,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'old assistant reply' } },
      })
      respond(id, {
        sessionId: activeSessionId,
        models: MODELS,
        configOptions: CONFIG_OPTIONS,
      })
      break
    }

    case 'session/set_config_option':
    case 'session/set_model':
    case 'session/set_mode':
      respondConfig(method, id, params)
      break

    case 'session/prompt': {
      promptCount++
      record({ event: 'prompt', promptCount, prompt: params.prompt })
      activePromptId = id
      const sid = params.sessionId || activeSessionId

      if (scenario === 'quota-429') {
        activePromptId = null
        respondError(id, 429, 'RESOURCE_EXHAUSTED: quota exceeded')
        break
      }
      if (scenario === 'crash-exit') {
        process.stderr.write('fatal crash in agy\n')
        process.exit(1)
      }
      if (scenario === 'cancel-sigterm') {
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'exec_slow',
            kind: 'execute',
            status: 'in_progress',
            rawInput: { CommandLine: 'sleep 20' },
            title: 'sleep 20',
          },
        })
        break
      }
      if (scenario === 'plan-deny') {
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call',
            toolCallId: 'edit_deny',
            kind: 'edit',
            status: 'in_progress',
            title: 'File a.txt',
            locations: [{ path: `${params.cwd || process.cwd()}/a.txt` }],
          },
        })
        const permAnswer = await requestClient('session/request_permission', {
          sessionId: sid,
          toolCall: {
            toolCallId: 'edit_deny',
            kind: 'edit',
            title: 'File a.txt',
            locations: [{ path: '/tmp/a.txt' }],
          },
          options: [
            { optionId: 'allow', name: 'Allow', kind: 'allow_once' },
            { optionId: 'deny', name: 'Deny', kind: 'reject_once' },
          ],
        })
        record({ event: 'perm_answer', permAnswer })
        notify('session/update', {
          sessionId: sid,
          update: {
            sessionUpdate: 'tool_call_update',
            toolCallId: 'edit_deny',
            kind: 'edit',
            status: 'failed',
            title: 'File a.txt',
          },
        })
        notify('session/update', {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Edit was declined.' } },
        })
        activePromptId = null
        respond(id, { stopReason: 'end_turn', usage: { inputTokens: 100, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 10, thoughtTokens: 0 } })
        break
      }
      if (scenario === 'steer-test') {
        await new Promise(r => setTimeout(r, 400))
        notify('session/update', {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Steer prompt received.' } },
        })
        activePromptId = null
        respond(id, { stopReason: 'end_turn', usage: { inputTokens: 50, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 5, thoughtTokens: 0 } })
        break
      }
      if (scenario === 'steer-preempt') {
        if (promptCount === 1) {
          notify('session/update', {
            sessionId: sid,
            update: {
              sessionUpdate: 'tool_call',
              toolCallId: 'exec_slow_preempt',
              kind: 'execute',
              status: 'in_progress',
              rawInput: { CommandLine: 'sleep 20' },
              title: 'sleep 20',
            },
          })
          break
        }
        notify('session/update', {
          sessionId: sid,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'Redirected cleanly.' } },
        })
        activePromptId = null
        respond(id, { stopReason: 'end_turn', usage: { inputTokens: 70, cachedReadTokens: 10, cachedWriteTokens: 0, outputTokens: 12, thoughtTokens: 0 } })
        break
      }
      if (scenario === 'mcp-send-message') {
        const srv = storedMcpServers[0]
        if (!srv?.command) {
          respondError(id, -32000, 'missing mcpServers entry')
          break
        }
        const mcpChild = spawn(srv.command, srv.args ?? [], { stdio: ['pipe', 'pipe', 'pipe'] })
        const mcpRl = createInterface({ input: mcpChild.stdout })
        let mcpSeq = 1
        const mcpPending = new Map()
        const mcpRpc = (m, p) =>
          new Promise((resolve, reject) => {
            const rid = mcpSeq++
            mcpPending.set(rid, { resolve, reject })
            mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: rid, method: m, params: p }) + '\n')
          })
        mcpRl.on('line', l => {
          if (!l.trim()) return
          const res = JSON.parse(l)
          const p = mcpPending.get(res.id)
          if (p) {
            mcpPending.delete(res.id)
            p.resolve(res)
          }
        })
        try {
          const disc = await mcpRpc('server/discover', {})
          record({ event: 'mcp_discover', disc })
          const initRes = await mcpRpc('initialize', { protocolVersion: '2025-11-25', capabilities: {} })
          mcpChild.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized', params: {} }) + '\n')
          const listRes = await mcpRpc('tools/list', {})
          record({ event: 'mcp_list', initRes, listRes })
          const callRes = await mcpRpc('tools/call', {
            name: 'send_message',
            arguments: { to: 'main', message: 'Checkpointing', summary: 'Progress ping' },
          })
          record({ event: 'mcp_call', callRes })
          notify('session/update', {
            sessionId: sid,
            update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'MCP call finished.' } },
          })
          activePromptId = null
          respond(id, { stopReason: 'end_turn', usage: { inputTokens: 80, cachedReadTokens: 0, cachedWriteTokens: 0, outputTokens: 15, thoughtTokens: 0 } })
        } finally {
          mcpChild.stdin.end()
          mcpChild.kill('SIGTERM')
        }
        break
      }

      // Default multi-tool / load-replay / load-not-found / resume-prefer
      notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'tool_call', toolCallId: 'r1', kind: 'read', status: 'completed', title: 'File README.md' },
      })
      notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'tool_call', toolCallId: 'e1', kind: 'execute', status: 'in_progress', rawInput: { CommandLine: 'echo hi' }, title: 'echo hi' },
      })
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'e1',
          kind: 'execute',
          status: 'completed',
          rawOutput: { output: 'hi\n', exit_code: 0 },
        },
      })
      notify('session/update', {
        sessionId: sid,
        update: {
          sessionUpdate: 'tool_call_update',
          toolCallId: 'p1',
          kind: 'edit',
          status: 'completed',
          locations: [{ path: '/ws/file.txt' }],
          content: [{ type: 'diff', path: '/ws/file.txt', oldText: 'a\nb\n', newText: 'a\nB\n' }],
        },
      })
      notify('session/update', {
        sessionId: sid,
        update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `Done (${scenario}).` } },
      })
      activePromptId = null
      respond(id, {
        stopReason: 'end_turn',
        usage: { inputTokens: 1000, cachedReadTokens: 200, cachedWriteTokens: 50, outputTokens: 100, thoughtTokens: 20 },
      })
      break
    }

    default:
      respondError(id, -32601, `Method not found: ${method}`)
  }
})

process.stdin.on('end', () => process.exit(0))
