#!/usr/bin/env node
// Drives `codex app-server` (JSON-RPC over stdio) for the cc-subagent-bridge plugin.
//
// Reads one JSON request on stdin and writes JSONL events on stdout:
//   op "run"    -> ready, thread, turn, (message | command | patch | note | call | question | steered | usage)*, final
//   op "list"   -> threads   (claude-subagent-* threads of a cwd)
//   op "config" -> config    (codex's effective config for a cwd)
//   op "status" -> config and threads over one app-server connection
// While a run is in flight, the unix socket named by `controlSocket` takes
//   POST /steer {text}                     a message from Claude for the running turn
//   POST /tool-result {callId, text, isError}  the answer to a `call` event
//   POST /question-answer {questionId, answer}  the answer to a `question` event
//   POST /interrupt

import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import http from 'node:http'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { setTimeout as delay } from 'node:timers/promises'
import { emit, readStdin, steerWarnings, truncateCommandOutput } from './bridge-io.mjs'
import { createQuestions } from './bridge-questions.mjs'
import { SEND_MESSAGE_TOOL } from './bridge-tools.mjs'

const VERSION = '0.4.0'
const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']
const NOTE_LIMIT = 600
const CANCELLED_QUESTION = Symbol('cancelled question')
// thread/list only shows interactive sources unless told otherwise.
const SOURCE_KINDS = ['cli', 'vscode', 'exec', 'appServer', 'unknown']

// The tool codex gets for reaching Claude; the plugin answers it with Claude's
// own SendMessage, run in the codex agent's loop as a subagent's would be.
const CLAUDE_TOOLS = [{ type: 'function', ...SEND_MESSAGE_TOOL }]

const clip = (text, limit = NOTE_LIMIT) => {
  const flat = String(text ?? '').trim()
  return flat.length > limit ? flat.slice(0, limit) + '…' : flat
}

class AppServer {
  constructor(codexPath, cwd, onRequest) {
    this.nextId = 1
    this.pending = new Map()
    this.listeners = new Set()
    this.onRequest = onRequest ?? answerServerRequest
    this.fatalError = null
    this.child = spawn(codexPath, ['app-server'], { cwd, stdio: ['pipe', 'pipe', 'pipe'] })
    this.stderr = ''
    this.child.stderr.setEncoding('utf8').on('data', d => {
      this.stderr = (this.stderr + d).slice(-4000)
    })
    let disconnect
    let pipeTimer
    this.disconnected = new Promise(resolve => { disconnect = resolve })
    const rejectPending = err => {
      if (this.fatalError) return
      clearTimeout(pipeTimer)
      this.fatalError = err
      disconnect(err)
      for (const { reject } of this.pending.values()) reject(this.fatalError)
      this.pending.clear()
    }
    const pipeError = detail => new Error(`codex app-server ${detail}: ${clip(this.stderr, 400)}`)
    this.failPipe = detail => {
      if (this.fatalError || pipeTimer) return
      // Let normal process close drain stderr, but handle a live child with a lost pipe.
      pipeTimer = setTimeout(() => {
        const status = this.child.signalCode ?? this.child.exitCode
        rejectPending(pipeError(status === null ? detail : `exited (${status})`))
      }, 50).unref()
    }
    this.child.stdin.on('error', err => this.failPipe(`stdin write failed (${err.message})`))
    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        resolve()
        this.failPipe(`exited (${signal ?? code})`)
      })
      this.child.on('error', err => {
        rejectPending(err)
        if (!this.child.pid) resolve()
      })
    })
    this.child.once('close', (code, signal) => rejectPending(pipeError(`exited (${signal ?? code})`)))
    const stdout = createInterface({ input: this.child.stdout })
    stdout.on('line', line => this.onLine(line))
    stdout.once('close', () => this.failPipe('closed stdout unexpectedly'))
  }

  onLine(line) {
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (msg.error) waiter.reject(Object.assign(new Error(msg.error.message ?? JSON.stringify(msg.error)), { rpcError: msg.error }))
      else waiter.resolve(msg.result)
    } else if (msg.method !== undefined && msg.id !== undefined) {
      Promise.resolve(this.onRequest(msg.method, msg.params ?? {}, msg.id))
        .catch(err => ({ error: { code: -32000, message: err.message } }))
        .then(answer => {
          if (answer !== undefined) this.respond(msg.id, answer)
        })
    } else if (msg.method !== undefined) {
      for (const listener of this.listeners) listener(msg.method, msg.params ?? {})
    }
  }

  send(message) {
    if (!this.child.stdin.writable) return this.failPipe('stdin is not writable')
    const line = JSON.stringify(message) + '\n'
    try {
      this.child.stdin.write(line, err => {
        if (err) this.failPipe(`stdin write failed (${err.message})`)
      })
    } catch (err) {
      this.failPipe(`stdin write failed (${err.message})`)
    }
  }

  request(method, params) {
    if (this.fatalError) return Promise.reject(this.fatalError)
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      this.pending.set(id, { resolve, reject })
      try {
        this.send({ id, method, params })
      } catch (err) {
        this.pending.delete(id)
        reject(err)
      }
    })
  }

  respond(id, answer) {
    if (answer.error) this.send({ id, error: answer.error })
    else this.send({ id, result: answer.result })
  }

  async initialize() {
    const result = await this.request('initialize', {
      clientInfo: { name: 'cc-subagent-bridge', title: 'cc-subagent-bridge', version: VERSION },
      capabilities: { experimentalApi: true },
    })
    this.codexHome = result?.codexHome
    this.send({ method: 'initialized' })
  }

  async close() {
    this.child.stdin.end()
    const term = setTimeout(() => this.child.kill('SIGTERM'), 500).unref()
    const kill = setTimeout(() => this.child.kill('SIGKILL'), 1000).unref()
    await this.exited
    clearTimeout(term)
    clearTimeout(kill)
  }
}

// Requests outside the interactive bridge use the app-server's decline responses.
function answerServerRequest(method) {
  switch (method) {
    case 'item/commandExecution/requestApproval':
    case 'item/fileChange/requestApproval':
      return { result: { decision: 'decline' } }
    case 'applyPatchApproval':
    case 'execCommandApproval':
      return { result: { decision: 'denied' } }
    case 'item/permissions/requestApproval':
      return { result: { permissions: {}, scope: 'turn' } }
    case 'item/tool/requestUserInput':
      return { result: { answers: {} } }
    case 'mcpServer/elicitation/request':
      return { result: { action: 'decline' } }
    default:
      return { error: { code: -32601, message: `cc-subagent-bridge does not handle ${method}` } }
  }
}

function parseUserInput(questions, input) {
  if (input === null) return { result: { answers: {} } }
  if (!input || typeof input !== 'object' || Array.isArray(input)) return { reason: 'Use an object keyed by question ID or null to decline' }
  if (Object.keys(input).length !== questions.length) return { reason: 'Answer each question ID exactly once' }
  const answers = []
  for (const question of questions) {
    const value = Object.hasOwn(input, question.id) ? input[question.id] : undefined
    if (typeof value !== 'string' || !value.trim()) return { reason: `Provide a non-empty string for ${JSON.stringify(question.id)}` }
    const options = question.options ?? []
    const option = options.find(option => option.label === value)
    if (!option && options.length && !question.isOther) return { reason: `Use an exact option label for ${JSON.stringify(question.id)}` }
    answers.push([question.id, { answers: [option ? option.label : `user_note: ${value.trim()}`] }])
  }
  return { result: { answers: Object.fromEntries(answers) } }
}

function describeUserInput(questions) {
  const rows = questions.map(question => {
    const options = question.options ?? []
    return [
      `${question.header} (${JSON.stringify(question.id)})\n${question.question}`,
      ...options.map(option => `- ${JSON.stringify(option.label)} — ${option.description}`),
      ...(!options.length || question.isOther ? ['- Free-text answers are accepted.'] : []),
    ].join('\n')
  })
  const example = Object.fromEntries(questions.map(question => [question.id, question.options?.length ? '<option label>' : '<your answer>']))
  return `${rows.join('\n\n')}\n\nUse a JSON object with one string value per question ID. Replace the sample values below.\n${JSON.stringify(example)}`
}

// `/usr/bin/zsh -lc 'pytest -q'` -> `pytest -q`
function innerCommand(item) {
  const actions = item.commandActions ?? []
  if (actions.length === 1 && actions[0].command) return actions[0].command
  const wrapped = /^\S+ -l?c '([\s\S]*)'$/.exec(item.command ?? '') ?? /^\S+ -l?c "([\s\S]*)"$/.exec(item.command ?? '')
  return wrapped ? wrapped[1] : item.command
}

// The events a finished item becomes: what Claude's transcript shows of it.
function describeItem(item) {
  switch (item.type) {
    case 'commandExecution': {
      return {
        type: 'command',
        id: item.id,
        command: innerCommand(item),
        output: truncateCommandOutput(String(item.aggregatedOutput ?? '')),
        exitCode: item.exitCode ?? null,
        status: item.status,
        durationMs: item.durationMs ?? null,
      }
    }
    case 'fileChange':
      return {
        type: 'patch',
        id: item.id,
        status: item.status,
        changes: (item.changes ?? []).map(c => ({ path: c.path, kind: c.kind?.type ?? 'update', movePath: c.kind?.move_path ?? null, diff: c.diff ?? '' })),
      }
    case 'mcpToolCall':
      return { type: 'note', text: `Called MCP tool ${item.server}.${item.tool} (${item.status}).` }
    case 'webSearch':
      return { type: 'note', text: `Searched the web: ${clip(item.query, 200)}` }
    case 'collabAgentToolCall':
      return { type: 'note', text: `Codex subagent ${item.tool}${item.prompt ? `: ${clip(item.prompt, 300)}` : ''}` }
    case 'imageView':
      return { type: 'note', text: `Viewed image ${item.path}` }
    case 'contextCompaction':
      return { type: 'note', text: '(codex compacted its context)' }
    default:
      return undefined
  }
}

// The shell commands a code-mode `exec` script runs, where it spells them out.
function scriptCommands(script) {
  const commands = []
  for (const match of String(script).matchAll(/exec_command\(\s*\{[^}]*?(?:"cmd"|'cmd'|\bcmd)\s*:\s*("(?:[^"\\]|\\.)*"|'(?:[^'\\]|\\.)*'|`(?:[^`\\]|\\.)*`)/g)) {
    const literal = match[1]
    try {
      commands.push(literal.startsWith('"') ? JSON.parse(literal) : literal.slice(1, -1).replace(/\\(.)/g, '$1'))
    } catch {}
  }
  return commands
}

// The JSON objects a script printed back to back (`text(JSON.stringify(r))`).
function printedObjects(text) {
  const objects = []
  let depth = 0
  let start = -1
  let quoted = false
  for (let i = 0; i < text.length; i++) {
    const c = text[i]
    if (quoted) {
      if (c === '\\') i++
      else if (c === '"') quoted = false
    } else if (c === '"') quoted = depth > 0
    else if (c === '{' && depth++ === 0) start = i
    else if (c === '}' && depth > 0 && --depth === 0) {
      try {
        objects.push(JSON.parse(text.slice(start, i + 1)))
      } catch {}
    }
  }
  return objects
}

/**
 * Reads what codex appends to the thread's rollout file. Code mode runs shell
 * commands inside an `exec` script, and the app server reports some of them
 * as no item (a command the sandbox refused, say); the rollout has the script.
 */
class RolloutTail {
  constructor(file) {
    this.file = file
    this.rest = Buffer.alloc(0)
    try {
      this.offset = fs.statSync(file).size
    } catch {
      this.offset = 0
    }
  }

  read() {
    let fd
    let size
    try {
      size = fs.statSync(this.file).size
      if (size <= this.offset) return []
      fd = fs.openSync(this.file, 'r')
    } catch {
      return []
    }
    try {
      const chunk = Buffer.allocUnsafe(size - this.offset)
      const read = fs.readSync(fd, chunk, 0, chunk.length, this.offset)
      if (read === 0) return []
      this.offset += read
      const contents = chunk.subarray(0, read)
      const bytes = this.rest.length ? Buffer.concat([this.rest, contents]) : contents
      const end = bytes.lastIndexOf(0x0a)
      if (end < 0) {
        this.rest = Buffer.from(bytes)
        return []
      }
      this.rest = Buffer.from(bytes.subarray(end + 1))
      return bytes
        .subarray(0, end)
        .toString('utf8')
        .split('\n')
        .flatMap(line => {
          try {
            return [JSON.parse(line)]
          } catch {
            return []
          }
        })
    } finally {
      fs.closeSync(fd)
    }
  }
}

function describePlan(plan) {
  const mark = { completed: '✓', inProgress: '→', pending: '·' }
  return 'Plan:\n' + plan.map(s => `${mark[s.status] ?? '·'} ${s.step}`).join('\n')
}

function shiftEffort(effort, step) {
  const at = EFFORTS.indexOf(effort ?? 'medium')
  if (at < 0) return effort
  return EFFORTS[Math.min(EFFORTS.length - 1, Math.max(0, at + step))]
}

async function findThreadByName(server, cwd, name) {
  let cursor
  do {
    const listed = await server.request('thread/list', { cwd, searchTerm: name, limit: 50, sourceKinds: SOURCE_KINDS, cursor })
    const exact = (listed.data ?? []).find(t => t.name === name)
    if (exact) return exact
    cursor = listed.nextCursor
  } while (cursor)
}

// Helpers started side by side would pick the same free name: one at a time.
async function withNameLock(task) {
  const lock = path.join(os.tmpdir(), `cc-subagent-bridge-names-${os.userInfo().uid}.lock`)
  for (;;) {
    try {
      fs.mkdirSync(lock)
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      try {
        if (Date.now() - fs.statSync(lock).mtimeMs > 30_000) fs.rmSync(lock, { recursive: true, force: true })
      } catch {}
      await new Promise(resolve => setTimeout(resolve, 50 + Math.random() * 100))
    }
  }
  try {
    return await task()
  } finally {
    fs.rmSync(lock, { recursive: true, force: true })
  }
}

// thread/list leaves out threads that have no turn on disk yet, such as one
// a helper beside this one named a moment ago; codex's name index has them.
function indexedNames(codexHome) {
  const names = new Map()
  try {
    const index = fs.readFileSync(path.join(codexHome, 'session_index.jsonl'), 'utf8')
    for (const line of index.split('\n')) {
      try {
        const { id, thread_name: name } = JSON.parse(line)
        names.set(id ?? name, name)
      } catch {}
    }
  } catch {}
  return names.values()
}

async function nameThread(server, cwd, threadId, base) {
  return withNameLock(async () => {
    const listed = await server.request('thread/list', { cwd, searchTerm: base, limit: 100, sourceKinds: SOURCE_KINDS })
    const taken = new Set([...(listed.data ?? []).map(t => t.name), ...(server.codexHome ? indexedNames(server.codexHome) : [])])
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`
    await server.request('thread/name/set', { threadId, name })
    return name
  })
}

// `model` is the caller's own choice; `defaultModel` applies to a new thread only.
function threadOverrides(req, isNew) {
  const overrides = {}
  if (req.controlSocket) overrides.config = { 'features.default_mode_request_user_input': true }
  const model = req.model ?? (isNew ? req.defaultModel : undefined)
  if (model) overrides.model = model
  if (req.serviceTier) overrides.serviceTier = req.serviceTier
  if (req.sandbox) overrides.sandbox = req.sandbox
  if (req.approvalPolicy) overrides.approvalPolicy = req.approvalPolicy
  if (req.approvalsReviewer) overrides.approvalsReviewer = req.approvalsReviewer
  return overrides
}

async function openThread(server, req) {
  let thread = req.threadId ? { id: req.threadId } : undefined
  if (!thread && req.name && req.reuseName) thread = await findThreadByName(server, req.cwd, req.name)
  if (thread) {
    const resumed = await server.request('thread/resume', {
      threadId: thread.id,
      cwd: req.cwd,
      excludeTurns: true,
      ...threadOverrides(req, false),
    })
    return { resumed: true, response: resumed, name: resumed.thread?.name ?? req.name }
  }
  const started = await server.request('thread/start', {
    cwd: req.cwd,
    developerInstructions: req.developerInstructions || null,
    dynamicTools: req.claudeTools ? CLAUDE_TOOLS : null,
    ...threadOverrides(req, true),
  })
  const name = req.name ? await nameThread(server, req.cwd, started.thread.id, req.name) : undefined
  return { resumed: false, response: started, name }
}

async function run(req) {
  let threadId
  let turnId
  let startingTurn = false
  let finished = false
  let interrupting = false
  let usage
  let lastMessage = ''
  let pendingMessage
  let resolveDone
  const done = new Promise(resolve => (resolveDone = resolve))
  // Messages Claude sent before the turn could take them.
  const early = []
  let earlyIndex = 0
  let openingSteers = 0
  let unknownSteers = 0
  let drainingEarly = true
  let steerClosed = false
  // `call` events waiting for Claude's answer, by codex's call id.
  const calls = new Map()
  const questions = createQuestions(emit)
  const questionRequests = new Map()
  const cancelQuestion = id => {
    questionRequests.get(id)?.abort()
    questionRequests.delete(id)
  }
  // Commands the app server reported this turn, from their start (a script may
  // return while one still runs), and code-mode scripts seen in the rollout.
  const reported = new Map()
  const startedItems = new Map()
  const scripts = new Map()
  const fallback = new Map()
  let tail

  const recordNative = (command, startedAt) => {
    const pending = reported.get(command) ?? []
    pending.push(startedAt)
    reported.set(command, pending)
  }
  const emitFallback = (event, matchNative, timing) => {
    if (matchNative) {
      const pending = fallback.get(event.command) ?? []
      pending.push({ output: event.output.trimEnd(), exitCode: event.exitCode, ...timing })
      fallback.set(event.command, pending)
    }
    emit(event)
  }
  // Rollout and RPC IDs differ. Match native commands only within the script's lifetime when timestamps are available.
  const couldMatch = ({ openedAt, finishedAt }, startedAt) => !Number.isFinite(startedAt) ||
    ((!Number.isFinite(openedAt) || openedAt <= startedAt) && (!Number.isFinite(finishedAt) || startedAt <= finishedAt))
  const matchesFallback = (event, startedAt) => {
    const pending = fallback.get(event.command)
    const exitCode = event.exitCode ?? 0
    if (!pending || event.status === 'declined' || (event.status === 'failed' && exitCode === 0)) return false
    const output = event.output.trimEnd()
    const index = pending.findIndex(result => couldMatch(result, startedAt) && result.output === output
      && (result.exitCode ?? 0) === exitCode)
    if (index < 0) return false
    pending.splice(index, 1)
    if (!pending.length) fallback.delete(event.command)
    return true
  }

  // Report Code Mode results during the turn, even when its script has no native item.
  const readRollout = () => {
    for (const line of tail.read()) {
      const payload = line.type === 'response_item' ? line.payload : undefined
      if (payload?.type === 'custom_tool_call' && payload.name === 'exec') {
        scripts.set(payload.call_id, { script: String(payload.input ?? ''), openedAt: Date.parse(line.timestamp) })
        continue
      }
      if (payload?.type !== 'custom_tool_call_output' || !scripts.has(payload.call_id)) continue
      const { script, openedAt } = scripts.get(payload.call_id)
      scripts.delete(payload.call_id)
      if (!/exec_command\(/.test(script)) continue
      const commands = scriptCommands(script)
      const timing = { openedAt, finishedAt: Date.parse(line.timestamp) }
      const missing = []
      for (const [index, command] of commands.entries()) {
        const pending = reported.get(command)
        const at = pending?.findIndex(startedAt => couldMatch(timing, startedAt)) ?? -1
        if (at < 0) missing.push({ index, command })
        else if (pending.length === 1) reported.delete(command)
        else pending.splice(at, 1)
      }
      if (commands.length && !missing.length) continue
      const parts = Array.isArray(payload.output) ? payload.output.map(part => String(part?.text ?? '')) : [String(payload.output ?? '')]
      const header = /^Script (\w+)\b/.exec(parts[0] ?? '')?.[1]
      if (header) parts.shift()
      const output = parts.join('')
      // Where the script printed each command's result, each shows on its own.
      const outputs = printedObjects(output).filter(result => typeof result?.output === 'string')
      const byCommand = new Map()
      for (const result of outputs) {
        const matching = byCommand.get(result.command) ?? []
        matching.push(result)
        byCommand.set(result.command, matching)
      }
      const aligned = outputs.length === commands.length ? commands.map(command => byCommand.get(command)?.shift()) : null
      const results = missing.map(({ index, command }, i) => aligned
        ? aligned[index] ?? outputs[index]
        : byCommand.get(command)?.shift() ?? (outputs.length === missing.length ? outputs[i] : undefined))
      if (missing.length > 0 && results.every(Boolean)) {
        missing.forEach(({ command }, i) =>
          emitFallback({
            type: 'command',
            id: `${payload.call_id}-${i}`,
            command,
            output: truncateCommandOutput(results[i].output),
            exitCode: typeof results[i].exit_code === 'number' ? results[i].exit_code : null,
            status: 'completed',
            durationMs: null,
          }, true, timing),
        )
        continue
      }
      emitFallback({
        type: 'command',
        id: payload.call_id,
        command: missing.length > 0 ? missing.map(({ command }) => command).join('\n') : script,
        output: truncateCommandOutput(output),
        exitCode: null,
        status: /^(?:failed|terminated|cancelled|canceled)$/.test(header ?? '') ? 'failed' : 'completed',
        durationMs: null,
      }, missing.length === 1, timing)
    }
  }

  const server = new AppServer(req.codexPath || 'codex', req.cwd, async (method, params, id) => {
    if (method === 'item/tool/requestUserInput' && req.controlSocket && !finished && !interrupting) {
      const items = params.questions
      if (!Array.isArray(items) || !items.length) return answerServerRequest(method)
      if (items.some(question => question.isSecret)) {
        emit({ type: 'note', text: 'Codex requested secret input. The bridge cannot collect secrets through Claude messages.' })
        return answerServerRequest(method)
      }
      const pending = new AbortController()
      questionRequests.set(id, pending)
      try {
        const result = await questions.ask({
          text: describeUserInput(items),
          summary: 'Codex needs your input',
          parse: answer => parseUserInput(items, answer),
          cancelled: CANCELLED_QUESTION,
        }, pending.signal)
        if (!pending.signal.aborted && result !== CANCELLED_QUESTION) return { result }
      } finally {
        if (questionRequests.get(id) === pending) questionRequests.delete(id)
      }
      return
    }
    if (method !== 'item/tool/call') return answerServerRequest(method)
    return new Promise(resolve => {
      calls.set(params.callId, resolve)
      emit({ type: 'call', callId: params.callId, tool: params.tool, arguments: params.arguments ?? {} })
    })
  })

  const flushMessage = () => {
    if (pendingMessage) emit({ type: 'message', text: pendingMessage })
    pendingMessage = undefined
  }

  server.listeners.add((method, params) => {
    if (params.threadId && threadId && params.threadId !== threadId) return
    switch (method) {
      case 'serverRequest/resolved':
        cancelQuestion(params.requestId)
        break
      case 'item/started':
        if (params.item?.type !== 'agentMessage' && params.item?.type !== 'reasoning') flushMessage()
        if (params.item?.type === 'commandExecution') {
          const command = innerCommand(params.item)
          const startedAt = params.startedAtMs
          const mirrored = !fallback.get(command)?.some(result => couldMatch(result, startedAt))
          startedItems.set(params.item.id, { startedAt, mirrored })
          if (mirrored) {
            recordNative(command, startedAt)
            emit({ type: 'command-start', id: params.item.id, command })
          }
        }
        break
      case 'item/completed': {
        const item = params.item
        if (item?.type === 'agentMessage') {
          flushMessage()
          lastMessage = item.text ?? ''
          if (item.phase === 'commentary') emit({ type: 'message', text: lastMessage })
          else pendingMessage = lastMessage
          break
        }
        const event = item && describeItem(item)
        if (event?.type === 'command') {
          const start = startedItems.get(event.id)
          startedItems.delete(event.id)
          if (!start?.mirrored) {
            const startedAt = start?.startedAt ?? params.completedAtMs
            if (matchesFallback(event, startedAt)) break
            recordNative(event.command, startedAt)
          }
        }
        if (event) emit(event)
        break
      }
      case 'turn/plan/updated':
        if (params.plan?.length) emit({ type: 'note', text: describePlan(params.plan) })
        break
      case 'turn/started':
        if (startingTurn && !turnId) turnId = params.turn?.id
        break
      case 'thread/tokenUsage/updated':
        if (!turnId || (params.turnId && params.turnId !== turnId)) break
        usage = params.tokenUsage
        if (usage?.last) emit({ type: 'usage', last: usage.last })
        break
      case 'error':
        if (params.turnId && turnId && params.turnId !== turnId) break
        emit({ type: 'note', text: `⚠ ${params.willRetry ? 'Codex is reconnecting. ' : ''}${clip(params.error?.message ?? JSON.stringify(params))}` })
        break
      case 'turn/completed':
        if ((!startingTurn && !turnId) || (turnId && params.turn?.id !== turnId)) break
        finished = true
        questions.cancelAll()
        resolveDone(params.turn)
        break
    }
  })

  const steer = async text => {
    try {
      await server.request('turn/steer', { threadId, expectedTurnId: turnId, input: [{ type: 'text', text, text_elements: [] }] })
      return true
    } catch (err) {
      if (/^no active turn to steer$|^expected active turn id .+ but found /i.test(err.rpcError?.message ?? '')) {
        steerClosed = true
        return false
      }
      throw err
    }
  }

  const interrupt = async () => {
    interrupting = true
    questions.cancelAll()
    if (!threadId || !turnId || finished) return
    await server.request('turn/interrupt', { threadId, turnId }).catch(() => {})
  }

  let control
  let closing
  const close = () => closing ??= (async () => {
    questions.cancelAll()
    try {
      control?.close()
      if (req.controlSocket) fs.rmSync(req.controlSocket, { force: true })
    } finally {
      await server.close()
    }
  })()
  let stopping = false
  const stop = async () => {
    if (stopping) return
    stopping = true
    const interrupted = interrupt()
    if (turnId && !finished) {
      let timer
      await Promise.race([interrupted.then(() => done), server.disconnected, new Promise(resolve => { timer = setTimeout(resolve, 4000).unref() })])
      clearTimeout(timer)
    }
    try {
      await close()
    } finally {
      process.exit(130)
    }
  }
  for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(signal, stop)
  process.stdout.on('error', stop)

  if (req.controlSocket) {
    fs.mkdirSync(path.dirname(req.controlSocket), { recursive: true, mode: 0o700 })
    fs.rmSync(req.controlSocket, { force: true })
    control = http.createServer(async (request, response) => {
      const reply = (status, payload) => {
        if (response.destroyed) return
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      try {
        request.setEncoding('utf8')
        let body = ''
        for await (const chunk of request) body += chunk
        if (response.destroyed) return
        const data = JSON.parse(body || '{}')
        if (request.url === '/steer') {
          if (finished || interrupting || steerClosed) return reply(409, { ok: false, reason: 'the codex turn has ended' })
          if (drainingEarly) {
            early.push(data.text)
            return reply(202, { ok: true, queued: true })
          }
          if (!await steer(data.text)) return reply(409, { ok: false, reason: 'the codex turn has ended' })
          emit({ type: 'steered', text: data.text })
          return reply(200, { ok: true })
        }
        if (request.url === '/tool-result') {
          const answer = calls.get(data.callId)
          if (!answer) return reply(404, { ok: false })
          calls.delete(data.callId)
          answer({ result: { contentItems: [{ type: 'inputText', text: String(data.text ?? '') }], success: !data.isError } })
          return reply(200, { ok: true })
        }
        if (request.url === '/question-answer') {
          const { status, reason } = questions.answer(data.questionId, data.answer)
          return reply(status, { ok: status === 200, reason })
        }
        if (request.url === '/interrupt') {
          await interrupt()
          return reply(200, { ok: true })
        }
        reply(404, { ok: false })
      } catch (err) {
        reply(500, { ok: false, reason: err.message })
      }
    })
    await new Promise(resolve => control.listen(req.controlSocket, resolve))
  }
  emit({ type: 'ready' })

  try {
    await server.initialize()
    const opened = await openThread(server, req)
    const { response } = opened
    threadId = response.thread.id
    if (response.thread.path) tail = new RolloutTail(response.thread.path)
    const effort =
      req.effort ??
      (req.effortStep ? shiftEffort(req.defaultEffort ?? response.reasoningEffort, req.effortStep) : undefined) ??
      (opened.resumed ? undefined : req.defaultEffort)
    emit({
      type: 'thread',
      threadId,
      name: opened.name ?? response.thread.name ?? null,
      resumed: opened.resumed,
      path: response.thread.path ?? null,
      model: response.model,
      effort: effort ?? response.reasoningEffort ?? null,
      serviceTier: response.serviceTier ?? null,
      sandbox: response.sandbox?.type ?? null,
      approvalPolicy: response.approvalPolicy ?? null,
      approvalsReviewer: response.approvalsReviewer ?? null,
    })

    const opening = [req.input, ...early.splice(0)]
    openingSteers = opening.length - 1
    for (const text of opening.slice(1)) emit({ type: 'steered', text })
    startingTurn = true
    const started = await Promise.race([server.request('turn/start', {
      threadId,
      input: opening.map(text => ({ type: 'text', text, text_elements: [] })),
      ...(effort ? { effort } : {}),
    }), done.then(turn => ({ turn }))])
    openingSteers = 0
    turnId = started.turn.id
    startingTurn = false
    emit({ type: 'turn', turnId })
    let steerCutoff
    for (; earlyIndex < early.length && !finished && !interrupting; earlyIndex++) {
      const text = early[earlyIndex]
      try {
        // Keep the finished turn even if the last steer never gets a reply.
        steerCutoff ??= done.then(() => delay(50, undefined, { ref: false }))
        const submitted = await Promise.race([steer(text), steerCutoff])
        if (submitted === false) break
        if (submitted === true) emit({ type: 'steered', text })
        else unknownSteers++
      } catch (err) {
        unknownSteers++
        if (server.fatalError && !finished) {
          earlyIndex++
          throw err
        }
      }
    }
    drainingEarly = false

    const tailing = tail && setInterval(readRollout, 300)
    const turn = await Promise.race([
      done,
      server.disconnected.then(err => { throw err }),
    ]).finally(() => clearInterval(tailing))
    if (tail) {
      // The rollout's last lines can land just after the turn's end.
      await new Promise(resolve => setTimeout(resolve, 200))
      readRollout()
    }
    const final = pendingMessage ?? lastMessage
    pendingMessage = undefined
    const deferredSteers = early.slice(earlyIndex)
    const completed = turn.status === 'completed' && !interrupting
    const warnings = interrupting ? [] : steerWarnings(completed ? 0 : deferredSteers.length, unknownSteers)
    const warningsInBody = completed || turn.status === 'interrupted'
    emit({
      type: 'final',
      status: turn.status,
      text: warningsInBody && warnings.length ? [final, ...warnings].filter(Boolean).join('\n\n') : final,
      error: warningsInBody || !warnings.length ? turn.error?.message ?? null : [turn.error?.message ?? turn.status, ...warnings].join('\n'),
      ...(completed && deferredSteers.length ? { deferredSteers } : {}),
      usage: usage?.total ?? null,
      lastUsage: usage?.last ?? null,
    })
  } catch (err) {
    if (!stopping) {
      const rejectedOpening = startingTurn && err.rpcError ? openingSteers : 0
      const warnings = interrupting ? [] : steerWarnings(early.length - earlyIndex + rejectedOpening, openingSteers - rejectedOpening + unknownSteers)
      emit({ type: 'error', message: [err.message, ...warnings].join('\n') })
      process.exitCode = 1
    }
  } finally {
    await close()
  }
}

async function list(server, req) {
  const prefix = req.prefix ?? 'claude-subagent-'
  const listed = await server.request('thread/list', {
    cwd: req.cwd,
    searchTerm: prefix,
    limit: req.limit ?? 50,
    sourceKinds: SOURCE_KINDS,
  })
  return {
    type: 'threads',
    data: (listed.data ?? [])
      .filter(t => t.name?.startsWith(prefix))
      .map(t => ({ id: t.id, name: t.name, model: t.model, updatedAt: t.updatedAt, path: t.path })),
  }
}

async function config(server, req) {
  const read = await server.request('config/read', { cwd: req.cwd })
  const c = read.config ?? {}
  return {
    type: 'config',
    config: {
      model: c.model ?? null,
      effort: c.model_reasoning_effort ?? null,
      serviceTier: c.service_tier ?? null,
      sandbox: c.sandbox_mode ?? null,
      approvalPolicy: c.approval_policy ?? null,
      approvalsReviewer: c.approvals_reviewer ?? null,
    },
  }
}

async function query(req) {
  const server = new AppServer(req.codexPath || 'codex', req.cwd)
  try {
    await server.initialize()
    const reads = []
    if (req.op !== 'list') reads.push(config(server, req))
    if (req.op !== 'config') reads.push(list(server, req))
    for (const event of await Promise.all(reads)) emit(event)
  } catch (err) {
    emit({ type: 'error', message: err.message })
    process.exitCode = 1
  } finally {
    await server.close()
  }
}

const req = JSON.parse(await readStdin())
const ops = { run, list: query, config: query, status: query }
if (!ops[req.op]) {
  emit({ type: 'error', message: `unknown op ${req.op}` })
  process.exit(2)
}
await ops[req.op](req)
