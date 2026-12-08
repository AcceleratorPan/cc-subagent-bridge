import type { Register, TurnStepChunk, TurnStepResult, TurnUsage } from 'claude-code'
import { commandInput, commandResult, type CommandEvent, type MirroredCall, mirrorCommand, mirrorPatch, type PatchEvent } from './mirror'
import { movedLast, pluginsAfter } from './order'
import { dataDirectory, loadSavedAgent, saveAgent, type SavedAgent } from './persistence'
import { controlSocket, helperArgv, post, Runner } from './runner'
import { type ApiMessage, HANDBACK, handbackActive, lastReport, newInstructions, planStep, type Row, toolResult } from './step'
import type { $, BackendAdapter, FinalInfo, HelperEvent, SpawnFacts, ThreadInfo, TokenUsage } from './types'

type OutboundCall = { callId: string } | { questionId: string }
type SteerResult = 'steered' | 'pending' | 'unconfirmed' | 'stopped'
type ToolUse = { name: string; input: unknown }

// What a bridged agent carries between its steps and turns.
type AgentState = {
  backend: BackendAdapter
  description?: string
  cwd?: string
  turnId?: string
  handback?: boolean
  threadId?: string
  sessionName?: string
  previousSettings?: unknown
  report?: string
  stored?: SavedAgent
  /** From the agent's start to its report: Claude's messages are the backend's to take. */
  live: boolean
  /** Messages taken while no backend turn could take them yet. */
  pending: string[]
  steering?: Promise<SteerResult>
  runner?: Runner
  stopping?: Promise<void>
  /** The report of this run's earlier turns, when late messages ran more. */
  carried?: string
  /** Outbound calls made for the backend, keyed by tool_use_id. */
  calls: Map<string, OutboundCall>
  /** Commands the backend is running, shown as Bash calls that wait for their end: item id -> tool_use_id. */
  started: Map<string, string>
  usage?: TurnUsage
}

type BridgeState = {
  options: Record<string, unknown>
  adapters: readonly BackendAdapter[]
  states: Map<string, AgentState>
  spawns: Map<string, SpawnFacts & { adapter: BackendAdapter }>
  spawnRegistrations: Map<string, Promise<void>>
  spawnWaiters: Map<string, { ready: Promise<void>; resolve: () => void }>
  agentEfforts: Map<string, string>
  otherAgents: Set<string>
  busySessions: Map<string, string>
  mirrored: Map<string, { agentId: string } & ({ answer: MirroredCall['answer'] } | { item: string })>
  dataDir?: Promise<string | undefined>
}

function createBridgeState(options: Record<string, unknown>, adapters: readonly BackendAdapter[]): BridgeState {
  return {
    options,
    adapters,
    states: new Map(),
    spawns: new Map(),
    spawnRegistrations: new Map(),
    spawnWaiters: new Map(),
    agentEfforts: new Map(),
    otherAgents: new Set(),
    busySessions: new Map(),
    mirrored: new Map(),
  }
}

function adapterForType($: $, ctx: BridgeState, type: string | undefined): BackendAdapter | undefined {
  if (!type) return undefined
  const prefix = `${$.plugin.name}:`
  if (!type.startsWith(prefix)) return undefined
  const agentName = type.slice(prefix.length)
  return ctx.adapters.find(a => a.agentName === agentName)
}

function adapterByCallId(ctx: BridgeState, toolUseId: string): BackendAdapter | undefined {
  return ctx.adapters.find(a => toolUseId.startsWith(a.callPrefix))
}

function stateOf(ctx: BridgeState, agentId: string, backend: BackendAdapter): AgentState {
  let state = ctx.states.get(agentId)
  if (!state) {
    state = { backend, live: false, pending: [], calls: new Map(), started: new Map() }
    ctx.states.set(agentId, state)
  }
  return state
}

function hasLiveAgent(ctx: BridgeState): boolean {
  for (const state of ctx.states.values()) if (state.live) return true
  return false
}

function* endWithText(
  e: { turnId: string; index: number },
  index: number,
  text: string,
  usage: TurnUsage | null = null,
): Generator<TurnStepChunk, TurnStepResult> {
  yield { kind: 'text', index, text }
  yield { kind: 'stop', stopReason: 'end_turn', usage }
  return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
}

function* emitTool(index: number, id: string, name: string, input: unknown): Generator<TurnStepChunk> {
  yield { kind: 'tool', index, id, name }
  yield { kind: 'input', index, json: JSON.stringify(input) }
}

function* endWithTools(e: { turnId: string; index: number }, toolUses: ToolUse[], answer = '', usage: TurnUsage | null = null): Generator<TurnStepChunk, TurnStepResult> {
  yield { kind: 'stop', stopReason: 'tool_use', usage }
  return { turnId: e.turnId, index: e.index, answer, toolUses, stopReason: 'tool_use', usage: null }
}

// The first step of a fresh agent can run before its `agent.spawn` hook has
// heard the agent's id: give that hook a moment.
async function awaitSpawn($: $, ctx: BridgeState, agentId: string) {
  if (ctx.spawns.has(agentId) || ctx.otherAgents.has(agentId)) return
  let waiter = ctx.spawnWaiters.get(agentId)
  if (!waiter) {
    let resolve!: () => void
    const spawned = new Promise<void>(done => { resolve = done })
    const ready = Promise.race([spawned, $.clock.sleep(3000)]).finally(() => {
      if (!ctx.states.has(agentId)) ctx.spawnWaiters.delete(agentId)
    })
    waiter = { ready, resolve }
    ctx.spawnWaiters.set(agentId, waiter)
  }
  await waiter.ready
}

async function resolveAgent($: $, ctx: BridgeState, agentId: string): Promise<{ adapter: BackendAdapter; description: string } | undefined> {
  const registration = ctx.spawnRegistrations.get(agentId)
  if (registration) await registration
  if (ctx.otherAgents.has(agentId)) return undefined
  const spawned = ctx.spawns.get(agentId)
  if (spawned) return spawned
  const state = ctx.states.get(agentId)
  if (state?.description !== undefined) return { adapter: state.backend, description: state.description }
  const info = (await $.agent.list()).find(a => a.id === agentId)
  const registered = ctx.spawnRegistrations.get(agentId)
  if (registered) await registered
  const latest = ctx.spawns.get(agentId)
  if (latest || ctx.otherAgents.has(agentId)) return latest
  if (info) {
    const adapter = adapterForType($, ctx, info.type)
    if (adapter) {
      const known = stateOf(ctx, agentId, adapter)
      known.description = info.description
      known.cwd = info.cwd
      return { adapter, description: info.description }
    }
    ctx.otherAgents.add(agentId)
    return undefined
  }
  await awaitSpawn($, ctx, agentId)
  return ctx.spawns.get(agentId)
}

async function loadState($: $, ctx: BridgeState, agentId: string, adapter: BackendAdapter, rows: readonly Row[]): Promise<AgentState> {
  const state = stateOf(ctx, agentId, adapter)
  if (state.stored === undefined) {
    const nativeReport = lastReport(rows, ...adapter.reportTags)
    const directory = await (ctx.dataDir ??= dataDirectory($).catch(err => { ctx.dataDir = undefined; throw err }))
    const { saved, report } = await loadSavedAgent($, directory, agentId, adapter.id, adapter === ctx.adapters[0], nativeReport,
      () => notice($, agentId, `Could not read the saved ${adapter.label} report for recovery.`))
    state.stored = saved
    state.report = report
    state.sessionName = saved.metadata?.sessionName
    state.threadId = saved.metadata?.threadId ?? adapter.threadIdFromReport(saved.metadataInFile ? nativeReport : report)
    state.previousSettings ??= saved.metadata?.previousSettings
  }
  return state
}

function saveState($: $, agentId: string, state: AgentState, report?: string) {
  const { threadId, sessionName, previousSettings } = state
  return saveAgent($, agentId, state.stored!, { threadId, sessionName, previousSettings, backend: state.backend.id }, report,
    () => notice($, agentId, `Could not save the ${state.backend.label} report for recovery.`))
}

async function notice($: $, agentId: string, text: string) {
  await $.session
    .append({ message: { type: 'system', content: [{ type: 'text', text }] }, agentId })
    .catch(() => undefined)
}

/** Flushes buffered instructions before offering a newly arrived one. */
function steer($: $, state: AgentState, text?: string): Promise<SteerResult> {
  const queue = state.pending
  const owned = () => state.pending === queue && state.live
  const offer = async (runner: Runner, message: string): Promise<SteerResult> => {
    runner.steerInFlight = true
    const { status } = await post($, runner.socket, '/steer', { text: message })
    runner.steerInFlight = false
    if (!owned() || state.runner !== runner) return status === 409 ? 'stopped' : 'unconfirmed'
    if (status === 200 || status === 202) return 'steered'
    if (status !== 409) {
      runner.unconfirmedSteers++
      return 'unconfirmed'
    }
    runner.deferSteers = true
    return 'pending'
  }
  const send = async (): Promise<SteerResult> => {
    if (!owned()) return 'stopped'
    const runner = state.runner
    if (runner?.ready && !runner.ended && !runner.deferSteers) {
      while (queue.length && !runner.deferSteers) {
        const buffered = queue.shift()!
        const outcome = await offer(runner, buffered)
        if (!owned() || state.runner !== runner) return 'stopped'
        if (outcome === 'pending') queue.unshift(buffered)
      }
      if (text !== undefined && !runner.deferSteers) {
        const outcome = await offer(runner, text)
        if (outcome !== 'pending') return outcome
      }
    }
    if (text !== undefined) queue.push(text)
    return 'pending'
  }
  return state.steering = state.steering ? state.steering.then(send) : send()
}

function jsonField(text: string, key: string): unknown {
  try {
    return JSON.parse(text)?.[key]
  } catch {
    return undefined
  }
}

async function answerQuestion($: $, runner: Runner | undefined, text: string) {
  if (!runner?.ready || runner.ended) return { isDelivered: false, reason: 'That subagent no longer has an active question.' } as const
  const match = /^@bridge-answer[ \t]+(\S+)[ \t]*\r?\n([\s\S]+)$/.exec(text)
  let answer: unknown
  try {
    if (match) answer = JSON.parse(match[2]!)
  } catch {
    // Report the expected reply format below.
  }
  if (!match || (answer !== null && (typeof answer !== 'object' || Array.isArray(answer)))) {
    return { isDelivered: false, reason: 'Use @bridge-answer <questionId> on the first line, then a JSON object or null.' } as const
  }
  const { status, text: body } = await post($, runner.socket, '/question-answer', { questionId: match[1], answer })
  if (status === 200) return { isDelivered: true } as const
  const detail = status === 422 ? jsonField(body, 'reason') : undefined
  if (typeof detail === 'string' && detail.trim()) return { isDelivered: false, reason: detail.trim().slice(0, 500) } as const
  const reason = status === 400 || status === 422
    ? 'The answer did not match the requested fields. Check the question and resend it.'
    : status === 404
      ? 'That question is no longer pending for this subagent.'
      : 'The subagent could not receive the answer. Check whether it is still running.'
  return { isDelivered: false, reason } as const
}

const nameKey = (adapter: BackendAdapter, cwd: string | undefined, name: string) => JSON.stringify([adapter.id, 'name', cwd, name])
const threadKey = (adapter: BackendAdapter, id: string) => JSON.stringify([adapter.id, 'id', id])

function claimThread(ctx: BridgeState, adapter: BackendAdapter, threadId: string, agentId: string): string | undefined {
  const key = threadKey(adapter, threadId)
  const holder = ctx.busySessions.get(key)
  if (holder && holder !== agentId) return holder
  ctx.busySessions.set(key, agentId)
}

/** Starts the helper for one turn of the agent. */
async function startRun(
  $: $,
  ctx: BridgeState,
  adapter: BackendAdapter,
  agentId: string,
  description: string,
  input: string,
  state: AgentState,
  signal: AbortSignal,
) {
  const queue = state.pending
  await state.stopping
  await awaitSpawn($, ctx, agentId)
  const facts: SpawnFacts = ctx.spawns.get(agentId) ?? { description }
  const cwd = facts.cwd ?? state.cwd ?? (await $.session.cwd())
  const socket = await controlSocket($)
  if (signal.aborted || state.pending !== queue) throw new Error('aborted')

  const intent = adapter.parseIntent(input)
  if (intent.fresh) releaseSessions(ctx, agentId)
  const threadId = intent.fresh ? undefined : state.threadId
  const continuing = Boolean(threadId)
  if (threadId) {
    const holder = claimThread(ctx, adapter, threadId, agentId)
    if (holder) throw new Error(`${adapter.label} session ${state.sessionName ?? threadId} is busy with agent ${holder}`)
  }

  const name = continuing ? state.sessionName : !intent.fresh ? intent.requestedName : undefined
  const key = name ? nameKey(adapter, cwd, name) : undefined
  const holder = key ? ctx.busySessions.get(key) : undefined
  const forceFresh = !continuing && holder !== undefined && holder !== agentId
  if (forceFresh) {
    await notice($, agentId, `${adapter.label} session ${name} is busy with agent ${holder}: starting a new one`)
    if (signal.aborted || state.pending !== queue) throw new Error('aborted')
  } else if (key && !holder) {
    ctx.busySessions.set(key, agentId)
  }

  const request = adapter.buildRunRequest({
    agentId,
    options: ctx.options,
    intent,
    rawInput: input,
    facts,
    description,
    cwd,
    socket,
    continuing,
    threadId,
    previousSettings: intent.fresh ? undefined : state.previousSettings,
    forceFresh,
    agentEffort: continuing ? undefined : facts.effort,
  })
  const stream = $.process.spawn({ argv: helperArgv($, adapter), input: JSON.stringify(request), cwd })
  const runner: Runner = new Runner(stream, socket, () => {
    // Messages that came while the helper started: the turn takes them first.
    if (state.runner === runner && queue.length) void steer($, state)
  })
  runner.settings = adapter.continuationSettings?.(request)
  if (continuing || !state.threadId) state.previousSettings = runner.settings
  state.cwd = cwd
  state.runner = runner
  state.started.clear()
}

function releaseSessions(ctx: BridgeState, agentId: string) {
  for (const [key, holder] of ctx.busySessions) if (holder === agentId) ctx.busySessions.delete(key)
}

function detachRunner(ctx: BridgeState, agentId: string, state: AgentState, closing: Promise<void>, retain?: string[]) {
  state.runner = undefined
  state.stopping = closing.then(() => {
    if (state.pending !== retain) releaseSessions(ctx, agentId)
    state.stopping = undefined
  })
}

function stopRun(ctx: BridgeState, agentId: string, state: AgentState) {
  const runner = state.runner
  state.live = false
  state.pending = []
  state.steering = undefined
  state.carried = undefined
  state.calls.clear()
  state.usage = undefined
  for (const [id, call] of ctx.mirrored) if (call.agentId === agentId) ctx.mirrored.delete(id)
  state.started.clear()
  if (runner) {
    detachRunner(ctx, agentId, state, runner.stop())
  } else if (!state.stopping) {
    releaseSessions(ctx, agentId)
  }
}

function addUsage(state: AgentState, last: TokenUsage) {
  const into = state.usage ?? { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0, model: '' }
  into.input_tokens += Math.max(0, last.inputTokens - last.cachedInputTokens)
  into.cache_read_input_tokens += last.cachedInputTokens
  into.cache_creation_input_tokens += last.cacheWriteInputTokens ?? 0
  into.output_tokens += last.outputTokens
  into.model = state.runner?.thread?.model ?? into.model
  state.usage = into
}

function takeUsage(state: AgentState): TurnUsage | null {
  const usage = state.usage ?? null
  state.usage = undefined
  return usage
}

const callId = (adapter: BackendAdapter) =>
  `${adapter.callPrefix}${Date.now().toString(36)}${Math.random().toString(36).slice(2, 10)}`

const messageSummary = (summary: unknown, text: string) => String(summary || text.slice(0, 80).split('\n', 1)[0])

/**
 * Streams the running backend turn into this step: messages as text,
 * commands and edits as mirrored tool calls, outbound calls as real
 * ones. The step ends at the first tool calls, or with the report.
 */
async function* streamRun(
  $: $,
  ctx: BridgeState,
  e: { turnId: string; index: number },
  signal: AbortSignal,
  agentId: string,
  state: AgentState,
  viaHandback: boolean,
): AsyncGenerator<TurnStepChunk, TurnStepResult> {
  const adapter = state.backend
  let index = 0
  let started = false
  let outbound = false
  const toolUses: ToolUse[] = []
  let text = ''
  const yieldTool = function* (name: string, input: unknown): Generator<TurnStepChunk, string> {
    const id = callId(adapter)
    yield* emitTool(index++, id, name, input)
    toolUses.push({ name, input })
    return id
  }

  for (;;) {
    const runner = state.runner
    if (!runner || signal.aborted) throw new Error('aborted')
    const events = await runner.take(signal)
    let terminal: HelperEvent | undefined
    for (let i = 0; i < events.length; i++) {
      if (state.runner !== runner || signal.aborted) throw new Error('aborted')
      const event = events[i]!
      // Text after a tool call waits for the next step, as a model's would.
      if ((event.type === 'message' || event.type === 'note') && toolUses.length > 0) {
        runner.putBack(events.slice(i))
        break
      }
      if (started && (event.type === 'question' || event.type === 'call')) {
        runner.putBack(events.slice(i))
        break
      }
      // A live Bash mirror can wait for a result that the next step must send.
      if (event.type === 'command-start' && (started || outbound)) {
        runner.putBack(events.slice(i))
        break
      }
      switch (event.type) {
        case 'session-claim': {
          const threadId = String(event.threadId)
          const granted = !claimThread(ctx, adapter, threadId, agentId)
          const { status } = await post($, runner.socket, '/session-claim', { threadId, granted })
          if (status !== 200) throw new Error(`could not confirm ${adapter.label} session ownership`)
          break
        }
        case 'thread': {
          const thread = event as unknown as ThreadInfo
          const holder = claimThread(ctx, adapter, thread.threadId, agentId)
          if (holder) throw new Error(`${adapter.label} session ${thread.name ?? thread.threadId} is busy with agent ${holder}`)
          runner.thread = thread
          state.sessionName = thread.name ?? (state.threadId === thread.threadId ? state.sessionName : undefined)
          state.threadId = thread.threadId
          state.previousSettings = runner.settings
          if (state.sessionName) {
            const key = nameKey(adapter, state.cwd, state.sessionName)
            if (!ctx.busySessions.has(key)) ctx.busySessions.set(key, agentId)
          }
          await saveState($, agentId, state)
          await notice($, agentId, adapter.threadNotice(thread, state.sessionName))
          break
        }
        case 'message':
        case 'note': {
          const block = String(event.text ?? '').trim()
          if (!block) break
          yield { kind: 'text', index, text: block }
          text += (text ? '\n\n' : '') + block
          index++
          break
        }
        case 'command-start': {
          const id = yield* yieldTool('Bash', commandInput(String(event.command)))
          const item = String(event.id)
          state.started.set(item, id)
          ctx.mirrored.set(id, { agentId, item })
          started = true
          break
        }
        case 'command': {
          const call = mirrorCommand(event as unknown as CommandEvent, adapter.label)
          const item = String(event.id)
          const startedId = state.started.get(item)
          if (startedId) {
            ctx.mirrored.set(startedId, { agentId, answer: call.answer })
            state.started.delete(item)
            break
          }
          const id = yield* yieldTool(call.name, call.input)
          ctx.mirrored.set(id, { agentId, answer: call.answer })
          break
        }
        case 'patch':
          for (const call of mirrorPatch(event as unknown as PatchEvent, adapter.label)) {
            const id = yield* yieldTool(call.name, call.input)
            ctx.mirrored.set(id, { agentId, answer: call.answer })
          }
          break
        case 'question': {
          const questionId = String(event.questionId)
          const question = String(event.text)
          const message =
            `${question}\n\nIf the task context answers this question, reply directly. Ask the user only for decisions or information you cannot determine.\n` +
            `Reply to subagent ${agentId} with SendMessage. Start the message with @bridge-answer ${questionId} on its own line, ` +
            'followed by the JSON answer object described above, or null to decline.'
          const summary = messageSummary(event.summary, question)
          const id = yield* yieldTool('SendMessage', { to: 'main', message, summary })
          state.calls.set(id, { questionId })
          outbound = true
          break
        }
        case 'call': {
          const args = (event.arguments ?? {}) as Record<string, unknown>
          const tool = adapter.outboundTools[String(event.tool)]
          if (tool !== 'SendMessage') {
            await post($, runner.socket, '/tool-result', { callId: event.callId, text: `Unknown tool ${event.tool}`, isError: true })
            break
          }
          const message = String(args.message ?? '')
          const input = { to: String(args.to || 'main'), message, summary: messageSummary(args.summary, message) }
          const id = yield* yieldTool(tool, input)
          state.calls.set(id, { callId: String(event.callId) })
          outbound = true
          break
        }
        case 'steered':
          await notice($, agentId, `Claude → ${adapter.label}: ${String(event.text ?? '')}`)
          break
        case 'usage':
          addUsage(state, event.last as TokenUsage)
          break
        case 'final':
        case 'error':
          terminal = event
          break
      }
      if (terminal) {
        runner.putBack(events.slice(i + 1))
        break
      }
    }

    if (state.runner !== runner || signal.aborted) throw new Error('aborted')
    if (toolUses.length > 0) {
      // The report waits until the engine has run these calls.
      if (terminal) runner.putBack([terminal])
      return yield* endWithTools(e, toolUses, text, takeUsage(state))
    }
    if (!terminal && (!runner.ended || events.length > 0)) continue

    // Resolve instructions already sent to the helper before deciding whether
    // this report needs a follow-up. Later instructions go straight to its queue.
    const final = terminal?.type === 'final' ? terminal as unknown as FinalInfo : undefined
    const completed = final?.status === 'completed' && !final.halt
    if (completed) {
      let steering: AgentState['steering']
      runner.deferSteers = true
      while ((steering = state.steering)) {
        await steering
        if (state.runner !== runner || signal.aborted) throw new Error('aborted')
        if (steering === state.steering) break
      }
    }
    state.steering = undefined
    state.calls.clear()
    const thread = runner.thread
    let report = adapter.formatReport(final ?? {
      status: 'failed',
      text: '',
      error: [terminal ? String(terminal.message) : 'the helper ended without a result', runner.stderr.trim()].filter(Boolean).join('\n\n'),
    }, thread)
    if (state.carried) report = `${state.carried}\n\n---\n\n${report}`
    const unconfirmed = runner.unconfirmedSteers + Number(runner.steerInFlight)
    if (unconfirmed) report += `\n\n(${unconfirmed} message(s) from Claude have unconfirmed delivery.)`

    const queue = state.pending
    if (final?.deferredSteers?.length) queue.unshift(...final.deferredSteers)
    const followUp = completed && queue.length > 0 && !!state.threadId
    if (!followUp && queue.length) {
      const reason = completed ? 'no session ID was available' : `${adapter.label} stopped`
      report += `\n\n(${queue.length} queued message(s) from Claude were not run because ${reason}.)`
      queue.length = 0
    }

    // Messages that came as the turn ended run one more turn, in this same step.
    detachRunner(ctx, agentId, state, runner.finish(), followUp ? queue : undefined)
    if (followUp) {
      state.carried = report
      const input = queue.splice(0).join('\n\n')
      await startRun($, ctx, adapter, agentId, '', input, state, signal)
      continue
    }

    state.carried = undefined
    state.report = report
    state.live = false
    try {
      await saveState($, agentId, state, report)
    } catch (err) {
      throw new Error(`${err instanceof Error ? err.message : String(err)}\n\n${report}`)
    }
    if (state.pending !== queue || signal.aborted) throw new Error('aborted')
    state.pending = []
    const usage = takeUsage(state)
    if (viaHandback) {
      yield* yieldTool(HANDBACK, { message: report })
      return yield* endWithTools(e, toolUses, text, usage)
    }
    return yield* endWithText(e, index, report, usage)
  }
}

/** Backend's outcome for a mirrored call. Nothing else runs these tools in a bridged agent's loop. */
async function answerMirrored($: $, ctx: BridgeState, e: { tool_use_id: string; agentId?: string }, signal: AbortSignal, run: () => Promise<unknown>) {
  const call = ctx.mirrored.get(e.tool_use_id)
  if (call) {
    ctx.mirrored.delete(e.tool_use_id)
    if ('answer' in call) return call.answer
    const state = ctx.states.get(call.agentId)!
    state.started.delete(call.item)
    try {
      const found = await state.runner?.takeCommand(call.item, signal)
      if (found === 'waiting-for-message') {
        // Leave the question for the next native step. Its answer may be needed before Bash can finish.
        return commandResult('The backend command is still running. Its result will follow.')
      }
      return found
        ? mirrorCommand(found as unknown as CommandEvent, state.backend.label).answer
        : { deny: `${state.backend.label} stopped before this command finished` }
    } catch (err) {
      if (signal.aborted) return { deny: 'Interrupted' }
      throw err
    }
  }
  const lost = lostCall($, ctx, e.tool_use_id)
  if (lost) return lost
  if (e.agentId) {
    const agent = await resolveAgent($, ctx, e.agentId)
    if (agent) return { deny: `${$.plugin.name}: a ${agent.adapter.label} agent runs no Claude tool of its own.` }
  }
  return run()
}

/** Gives the backend what the outbound tool calls made for it answered last step. */
async function answerCalls($: $, state: AgentState, rows: readonly Row[]) {
  const runner = state.runner
  if (state.calls.size === 0 || !runner) return
  for (let index = rows.length - 1; index >= 0; index--) {
    const row = rows[index]!
    for (const use of row.toolUses) {
      const call = state.calls.get(use.tool_use_id)
      if (call === undefined) continue
      const result = toolResult(use, rows, index)
      if (!result) continue
      state.calls.delete(use.tool_use_id)
      if ('questionId' in call) {
        if (result.isError) await post($, runner.socket, '/question-answer', { questionId: call.questionId, answer: null })
      } else {
        await post($, runner.socket, '/tool-result', { callId: call.callId, text: result.text, isError: result.isError === true })
      }
      if (state.runner !== runner || state.calls.size === 0) return
    }
  }
}

function lostCall($: $, ctx: BridgeState, toolUseId: string) {
  const adapter = adapterByCallId(ctx, toolUseId)
  if (adapter) return { deny: `${$.plugin.name} lost the result of this ${adapter.label} call` }
}

export const registerBridge = (
  on: Parameters<Register>[0],
  rawOptions: Record<string, unknown>,
  adapters: readonly BackendAdapter[],
): void => {
  const ctx = createBridgeState(rawOptions, adapters)

  on('session.start', async ($, e, next) => {
    for (const adapter of ctx.adapters) {
      await $.agent.register({
        name: adapter.agentName,
        description: adapter.describeAgent(ctx.options),
        prompt: adapter.fallbackPrompt(),
        tools: [...adapter.agentTools],
        model: 'haiku',
      })
      await $.command.register(adapter.command)
    }
    return next(e)
  })

  if (ctx.options.orchestrator === 'on' || ctx.options.orchestrator === 'research') {
    const files = ctx.options.orchestrator === 'research'
      ? ['ORCHESTRATOR.md', 'ORCHESTRATOR-RESEARCH.md']
      : ['ORCHESTRATOR.md']
    let protocol: Promise<string[]> | undefined
    on('prompt.compose', async ($, e, next) => {
      // Only prompts that can delegate get the protocol: the main conversation, not Explore and the other subagents that lack the Agent tool.
      if (!e.tools.includes('Agent')) return next(e)
      const result = await next(e)
      protocol ??= Promise.all(files.map((file) => $.fs.read(`${$.plugin.root}/${file}`)))
      const text = (await protocol).join('\n\n')
      return { sections: [...result.sections, { id: 'cc-subagent-bridge:orchestrator', text, scope: 'session' }] }
    })
  }

  // The Agent call's own `effort` ("lower" and "higher" included), which the
  // subagent's loop only knows resolved for a Claude model.
  on('tool.call', { tool: 'Agent' }, async ($, e, next) => {
    const { effort } = e as { effort?: string }
    if (effort === undefined) return next(e)
    ctx.agentEfforts.set(e.tool_use_id, effort)
    try {
      return await next(e)
    } finally {
      ctx.agentEfforts.delete(e.tool_use_id)
    }
  }).catch(($, e, next) => next(e))

  // A mirrored call already ran inside the backend: answer it with its outcome.
  on('tool.call', { tool: ['Bash', 'Edit', 'Write'] }, ($, e, next) => answerMirrored($, ctx, e, next.signal, () => next(e)) as never)
    .catch(($, e, next) => (lostCall($, ctx, e.tool_use_id) ?? next(e)) as never)

  // A SendMessage the bridge makes for a backend was the backend's own decision,
  // which no request of Claude's model carries for auto mode's classifier to judge.
  on('tool.check', { tool: 'SendMessage' }, ($, e, next) => {
    const state = e.agentId ? ctx.states.get(e.agentId) : undefined
    if (e.tool_use_id && state?.calls.has(e.tool_use_id)) {
      return { decision: 'allow', reason: `${$.plugin.name}: a message from the ${state.backend.label} agent` }
    }
    return next(e)
  }).catch(($, e, next) => next(e))

  on('agent.spawn', async ($, e, next) => {
    const effort = ctx.agentEfforts.get(e.tool_use_id)
    ctx.agentEfforts.delete(e.tool_use_id)
    const result = await next(e)
    const agentId = result?.agentId
    if (!agentId) return result
    const registration = (async () => {
      if (ctx.otherAgents.has(agentId)) return
      // Inner hooks can rewrite subagentType, and next() only returns the ID and model.
      const info = ctx.spawns.has(agentId) ? undefined
        : (await $.agent.list().catch(() => [])).find(agent => agent.id === agentId)
      const adapter = ctx.states.get(agentId)?.backend ?? adapterForType($, ctx, info?.type ?? e.subagentType)
      if (adapter && !ctx.otherAgents.has(agentId)) {
        const known = ctx.spawns.get(agentId)
        ctx.spawns.set(agentId, {
          adapter,
          description: info?.description || e.description || known?.description || '',
          permissionMode: e.permissionMode ?? known?.permissionMode,
          cwd: info?.cwd ?? e.cwd ?? known?.cwd,
          effort: e.resume ? known?.effort : effort,
        })
        const state = stateOf(ctx, agentId, adapter)
        if (!state.live) state.turnId = undefined
        state.live = true
      } else if (info) {
        ctx.otherAgents.add(agentId)
      }
    })()
    ctx.spawnRegistrations.set(agentId, registration)
    try {
      await registration
    } finally {
      ctx.spawnRegistrations.delete(agentId)
      ctx.spawnWaiters.get(agentId)?.resolve()
      ctx.spawnWaiters.delete(agentId)
    }
    return result
  }).catch(($, e, next) => next(e))

  // SendMessage to a bridged agent from its start to its report goes to the
  // backend: straight into the running turn, or into the next one when none runs yet.
  on('session.send', async ($, e, next) => {
    if (e.to === 'main') return next(e)
    const text = e.text.trimStart()
    const isAnswer = /^@bridge-answer(?:\s|$)/.test(text)
    if (!isAnswer && !ctx.spawnRegistrations.size && !hasLiveAgent(ctx)) return next(e)
    let agentId = ctx.states.has(e.to) || ctx.spawnRegistrations.has(e.to) ? e.to : undefined
    if (!agentId) {
      const named = (await $.agent.list()).find(a => (a.name === e.to || a.id === e.to) && adapterForType($, ctx, a.type) !== undefined)
      agentId = named?.id
    }
    const registration = agentId && ctx.spawnRegistrations.get(agentId)
    if (registration) await registration
    const state = agentId ? ctx.states.get(agentId) : undefined
    if (agentId && isAnswer) return answerQuestion($, state?.runner, text)
    if (!state?.live) return next(e)
    const outcome = await steer($, state, e.text)
    if (outcome === 'stopped') return { isDelivered: false, reason: 'The bridged run stopped before delivery.' }
    if (outcome === 'unconfirmed') return { isDelivered: false, reason: 'Delivery could not be confirmed. The subagent may have received the message.' }
    return { isDelivered: true }
  }).catch(($, e, next) => next(e))

  // A bridged agent's model steps never reach a model: the backend answers them.
  on('turn.step', async function* ($, e, next) {
    const agentId = e.agentId
    if (!agentId) return yield* next(e)
    const agent = await resolveAgent($, ctx, agentId)
    if (!agent) return yield* next(e)

    let state = ctx.states.get(agentId)
    let queue = state?.pending
    try {
      const known = state
      const sameTurn = !!known?.runner && known.turnId === e.turnId
      const readHistory = async (as?: 'api') => {
        const query = { agentId, as }
        if (sameTurn && (as === 'api' || !known.calls.size)) {
          const tail = await $.session.messages({ ...query, last: 4 }).catch(() => undefined)
          if (Array.isArray(tail) && tail.some(row => row.role === 'assistant')) return tail
        }
        const full = await $.session.messages(query)
        return Array.isArray(full) ? full : []
      }
      const [rawRows, api] = await Promise.all([readHistory(), readHistory('api')])
      const rows = rawRows as readonly Row[]
      const messages = api as readonly ApiMessage[]
      const viaHandback = (sameTurn && !!known.handback) || handbackActive(messages)
      const wasLoaded = state?.stored !== undefined
      state = await loadState($, ctx, agentId, agent.adapter, rows)
      queue ??= state.pending
      if (next.signal.aborted || state.pending !== queue) throw new Error('aborted')
      state.turnId = e.turnId
      state.handback = viaHandback

      if (state.runner) {
        const runner = state.runner
        await answerCalls($, state, rows)
        if (state.runner !== runner || next.signal.aborted) throw new Error('aborted')
        for (const text of newInstructions(rows, messages)) {
          await steer($, state, text)
          if (state.runner !== runner || next.signal.aborted) throw new Error('aborted')
        }
        return yield* streamRun($, ctx, e, next.signal, agentId, state, viaHandback)
      }

      // loadState already searched the transcript when it first loaded this agent.
      const plan = planStep(rows, messages, state.report ?? (wasLoaded ? undefined : ''), ...agent.adapter.reportTags)
      if (plan.kind === 'run') {
        state.live = true
        const input = [plan.input, ...state.pending.splice(0)].join('\n\n')
        await startRun($, ctx, agent.adapter, agentId, agent.description, input, state, next.signal)
        return yield* streamRun($, ctx, e, next.signal, agentId, state, viaHandback)
      }
      state.live = false
      if (plan.kind === 'deliver' && viaHandback) {
        const input = { message: plan.report }
        yield* emitTool(0, callId(agent.adapter), HANDBACK, input)
        return yield* endWithTools(e, [{ name: HANDBACK, input }])
      }
      const text = (plan.kind === 'deliver' ? plan.report : plan.text) || 'Report delivered.'
      return yield* endWithText(e, 0, text)
    } catch (err) {
      const stopped = state && state.pending !== queue
      if (state && !stopped) stopRun(ctx, agentId, state)
      if (stopped || next.signal.aborted) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      const text = `⚠ ${$.plugin.name} failed: ${err instanceof Error ? err.message : String(err)}`
      return yield* endWithText(e, 0, text)
    }
  })

  // An agent stopped between its steps leaves no step to end its backend turn.
  on('turn.complete', async ($, e, next) => {
    if (!e.agentId || !e.isAborted) return next(e)
    const registration = ctx.spawnRegistrations.get(e.agentId)
    if (registration) await registration
    const state = ctx.states.get(e.agentId)
    const { turnId } = e as { turnId?: string }
    if (state?.live && (turnId === undefined || state.turnId === undefined || turnId === state.turnId)) stopRun(ctx, e.agentId, state)
    return next(e)
  })

  for (const adapter of ctx.adapters) {
    on('command.run', { command: adapter.command.name }, async ($, e) => {
      try {
        if (e.args.trim() === 'order') {
          const settingsFile = `${(await $.env.get('CLAUDE_CONFIG_DIR')) || `${await $.env.get('HOME')}/.claude`}/settings.json`
          const moved = movedLast(String(await $.fs.read(settingsFile)), $.plugin.name)
          if (!moved) return { text: `${$.plugin.name} already comes last in ${settingsFile}.` }
          await $.fs.write(settingsFile, moved)
          return { text: `Moved ${$.plugin.name} last in enabledPlugins of ${settingsFile}. Restart Claude Code to apply.` }
        }
        const userSettings = (await $.settings.read({ source: 'user' })) as { enabledPlugins?: Record<string, unknown> }
        const after = pluginsAfter(userSettings?.enabledPlugins ?? {}, $.plugin.name)
        const cwd = await $.session.cwd()
        const runHelper = async (op: string, payload: Record<string, unknown>, timeoutMs: number): Promise<HelperEvent[]> => {
          const ran = await $.process.run(helperArgv($, adapter), {
            stdin: JSON.stringify({ op, ...payload }),
            timeoutMs,
          })
          let events: HelperEvent[]
          try {
            events = ran.stdout.split('\n').filter(line => line.trim()).map(line => {
              const event = JSON.parse(line)
              if (typeof event?.type !== 'string') throw new Error('Missing event type')
              return event
            })
          } catch {
            if (ran.exitCode === 0) throw new Error(`${op} helper returned invalid JSONL`)
            events = []
          }
          const failed = events.find(event => event.type === 'error')
          if (failed) throw new Error(String(failed.message))
          if (ran.exitCode !== 0) {
            const stderr = ran.stderr.trim().slice(-500)
            throw new Error(`${op} helper exited with code ${ran.exitCode}${stderr ? `\n${stderr}` : ''}`)
          }
          return events
        }
        return await adapter.runCommand({ options: ctx.options, cwd, runHelper, pluginsAfter: after })
      } catch (err) {
        return { text: `${adapter.label}: ${err instanceof Error ? err.message : String(err)}`, exitCode: 1 }
      }
    })
  }
}
