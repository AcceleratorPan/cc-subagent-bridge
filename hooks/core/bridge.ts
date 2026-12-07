import type { Register, TurnStepChunk, TurnUsage } from 'claude-code'
import { commandInput, type CommandEvent, type MirroredCall, mirrorCommand, mirrorPatch, type PatchEvent } from './mirror'
import { movedLast, pluginsAfter } from './order'
import { controlSocket, helperArgv, post, Runner } from './runner'
import { type ApiMessage, HANDBACK, handbackActive, lastReport, newInstructions, planStep, type Row } from './step'
import type { $, BackendAdapter, FinalInfo, HelperEvent, SpawnFacts, StepAnswer, ThreadInfo } from './types'

type UsagePayload = {
  inputTokens: number
  cachedInputTokens: number
  outputTokens: number
  reasoningOutputTokens?: number
  cacheWriteInputTokens?: number
}

type OutboundCall = { callId: string } | { questionId: string }
type SteerResult = 'steered' | 'pending' | 'stopped'
type StoredState = {
  backend?: string
  threadId?: string
  sessionName?: string
  report?: string
  previousSettings?: unknown
}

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
  stored?: StoredState | null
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
  byId: Map<string, BackendAdapter>
  states: Map<string, AgentState>
  spawns: Map<string, SpawnFacts>
  spawnWaiters: Map<string, { ready: Promise<void>; resolve: () => void }>
  agentEfforts: Map<string, string>
  otherAgents: Set<string>
  busySessions: Map<string, string>
  mirrored: Map<string, { agentId: string } & ({ answer: MirroredCall['answer'] } | { item: string })>
}

function createBridgeState(options: Record<string, unknown>, adapters: readonly BackendAdapter[]): BridgeState {
  return {
    options,
    adapters,
    byId: new Map(adapters.map(a => [a.id, a])),
    states: new Map(),
    spawns: new Map(),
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

// The first step of a fresh agent can run before its `agent.spawn` hook has
// heard the agent's id: give that hook a moment.
async function awaitSpawn($: $, ctx: BridgeState, agentId: string) {
  if (ctx.spawns.has(agentId)) return
  let waiter = ctx.spawnWaiters.get(agentId)
  if (!waiter) {
    let resolve!: () => void
    const spawned = new Promise<void>(done => { resolve = done })
    const ready = Promise.race([spawned, $.clock.sleep(3000)]).finally(() => ctx.spawnWaiters.delete(agentId))
    waiter = { ready, resolve }
    ctx.spawnWaiters.set(agentId, waiter)
  }
  await waiter.ready
}

async function resolveAgent($: $, ctx: BridgeState, agentId: string): Promise<{ adapter: BackendAdapter; description: string } | undefined> {
  if (ctx.otherAgents.has(agentId)) return undefined
  let spawned = ctx.spawns.get(agentId)
  if (spawned) {
    const adapter = ctx.byId.get(spawned.backend)
    return adapter && { adapter, description: spawned.description }
  }
  const state = ctx.states.get(agentId)
  if (state?.description !== undefined) return { adapter: state.backend, description: state.description }
  const info = (await $.agent.list()).find(a => a.id === agentId)
  if (info) {
    const adapter = adapterForType($, ctx, info.type)
    if (adapter) {
      stateOf(ctx, agentId, adapter).description = info.description
      return { adapter, description: info.description }
    }
    ctx.otherAgents.add(agentId)
    return undefined
  }
  await awaitSpawn($, ctx, agentId)
  spawned = ctx.spawns.get(agentId)
  if (!spawned) return undefined
  const adapter = ctx.byId.get(spawned.backend)
  return adapter && { adapter, description: spawned.description }
}

async function loadState($: $, ctx: BridgeState, agentId: string, adapter: BackendAdapter, rows: readonly Row[]): Promise<AgentState> {
  const state = stateOf(ctx, agentId, adapter)
  if (state.stored === undefined) {
    const stored = (await $.store.get(`agent:${agentId}`)) as StoredState | undefined
    const matchesBackend = stored && (stored.backend === undefined ? adapter === ctx.adapters[0] : stored.backend === adapter.id)
    state.stored = matchesBackend ? stored : null
    state.report = lastReport(rows, adapter.reportTag) ?? (matchesBackend ? stored?.report : undefined)
    state.sessionName = matchesBackend ? stored?.sessionName : undefined
    state.threadId = (matchesBackend ? stored?.threadId : undefined) ?? adapter.threadIdFromReport(state.report)
    state.previousSettings ??= matchesBackend ? stored?.previousSettings : undefined
  }
  return state
}

async function saveState($: $, agentId: string, state: AgentState, report = state.stored?.report) {
  const { threadId, sessionName, previousSettings } = state
  const stored = state.stored
  const sameMetadata = stored?.backend === state.backend.id && stored.threadId === threadId && stored.sessionName === sessionName &&
    JSON.stringify(stored.previousSettings) === JSON.stringify(previousSettings)
  if (sameMetadata && stored.report === report) return
  const updated = { threadId, sessionName, report, previousSettings, backend: state.backend.id }
  try {
    await $.store.set(`agent:${agentId}`, updated)
    state.stored = updated
  } catch (err) {
    if (!sameMetadata) throw err
    await notice($, agentId, `Could not save the ${state.backend.label} report for recovery.`)
  }
}

async function notice($: $, agentId: string, text: string) {
  await $.session
    .append({ message: { type: 'system', content: [{ type: 'text', text }] }, agentId })
    .catch(() => undefined)
}

/** Hands Claude's message to the running backend turn, or keeps it for the next. */
function steer($: $, state: AgentState, text: string): Promise<SteerResult> {
  const queue = state.pending
  const send = async (): Promise<SteerResult> => {
    if (state.pending !== queue) return 'stopped'
    const runner = state.runner
    if (runner?.ready && !runner.ended && !runner.deferSteers) {
      const { status, text: body } = await post($, runner.socket, '/steer', { text })
      if (state.pending !== queue) return 'stopped'
      if (status === 200 || status === 202) return 'steered'
      if (status === 409 && jsonField(body, 'deferToNextTurn') === true) runner.deferSteers = true
    }
    queue.push(text)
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
  const facts = ctx.spawns.get(agentId) ?? { backend: adapter.id, description }
  const cwd = facts.cwd ?? (await $.session.cwd())
  const socket = await controlSocket($)
  if (signal.aborted || state.pending !== queue) throw new Error('aborted')

  const intent = adapter.parseIntent(input)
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
    if (state.runner !== runner) return
    for (const text of queue.splice(0)) void steer($, state, text)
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

function stopRun(ctx: BridgeState, agentId: string, state: AgentState) {
  const runner = state.runner
  state.runner = undefined
  state.live = false
  state.pending = []
  state.steering = undefined
  state.carried = undefined
  state.calls.clear()
  state.usage = undefined
  for (const [id, call] of ctx.mirrored) if (call.agentId === agentId) ctx.mirrored.delete(id)
  state.started.clear()
  if (runner) {
    state.stopping = runner.stop().then(() => {
      releaseSessions(ctx, agentId)
      state.stopping = undefined
    })
  } else if (!state.stopping) {
    releaseSessions(ctx, agentId)
  }
}

function addUsage(state: AgentState, last: UsagePayload) {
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
): StepAnswer {
  const adapter = state.backend
  let index = 0
  let started = false
  const toolUses: { name: string; input: unknown }[] = []
  let text = ''
  const yieldTool = function* (name: string, input: unknown, id = callId(adapter)): Generator<TurnStepChunk, string> {
    yield { kind: 'tool', index, id, name }
    yield { kind: 'input', index, json: JSON.stringify(input) }
    index++
    toolUses.push({ name, input })
    return id
  }

  for (;;) {
    const runner = state.runner
    if (!runner || signal.aborted) throw new Error('aborted')
    const events = await runner.take(signal)
    let final: FinalInfo | undefined
    let failure: string | undefined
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
      if (event.type === 'command-start' && started) {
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
          const summary = String(event.summary || question.split('\n')[0]!.slice(0, 80))
          const id = yield* yieldTool('SendMessage', { to: 'main', message, summary })
          state.calls.set(id, { questionId })
          break
        }
        case 'call': {
          const args = (event.arguments ?? {}) as Record<string, unknown>
          const tool = adapter.outboundTools[String(event.tool)]
          if (!tool) {
            await post($, runner.socket, '/tool-result', { callId: event.callId, text: `Unknown tool ${event.tool}`, isError: true })
            break
          }
          const message = String(args.message ?? '')
          const input =
            tool === 'SendMessage'
              ? { to: String(args.to || 'main'), message, summary: String(args.summary || message.split('\n')[0]!.slice(0, 80)) }
              : {}
          const id = yield* yieldTool(tool, input)
          state.calls.set(id, { callId: String(event.callId) })
          break
        }
        case 'steered':
          await notice($, agentId, `Claude → ${adapter.label}: ${String(event.text ?? '')}`)
          break
        case 'usage':
          addUsage(state, event.last as UsagePayload)
          break
        case 'final':
          final = event as unknown as FinalInfo
          break
        case 'error':
          failure = String(event.message)
          break
      }
      if (final || failure) {
        runner.putBack(events.slice(i + 1))
        break
      }
    }

    if (state.runner !== runner || signal.aborted) throw new Error('aborted')
    const ended = final !== undefined || failure !== undefined || (runner.ended && events.length === 0)
    if (toolUses.length > 0) {
      // The report waits until the engine has run these calls.
      if (final) runner.putBack([final as unknown as HelperEvent])
      if (failure) runner.putBack([{ type: 'error', message: failure }])
      yield { kind: 'stop', stopReason: 'tool_use', usage: takeUsage(state) }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses, stopReason: 'tool_use', usage: null }
    }
    if (!ended) continue

    // Resolve instructions already sent to the helper before deciding whether
    // this report needs a follow-up. Later instructions go straight to its queue.
    if (final && !final.halt && state.steering) {
      runner.deferSteers = true
      await state.steering
      if (state.runner !== runner || signal.aborted) throw new Error('aborted')
    }
    runner.stop()
    state.runner = undefined
    state.calls.clear()
    const thread = runner.thread
    let report = final
      ? adapter.formatReport(final, thread)
      : `⚠ ${$.plugin.name} could not run ${adapter.label}: ${failure ?? 'the helper ended without a result'}` +
        (runner.stderr.trim() ? `\n\n${runner.stderr.trim()}` : '')
    if (state.carried) report = `${state.carried}\n\n---\n\n${report}`

    if (final?.halt) {
      const dropped = state.pending.length
      state.pending = []
      state.steering = undefined
      if (dropped > 0) report += `\n\n(${dropped} queued message(s) from Claude were not run because ${adapter.label} stopped.)`
    }

    // Messages that came as the turn ended run one more turn, in this same step.
    if (final && !final.halt && state.pending.length > 0 && state.threadId) {
      state.carried = report
      const input = state.pending.splice(0).join('\n\n')
      await startRun($, ctx, adapter, agentId, '', input, state, signal)
      continue
    }

    state.carried = undefined
    state.report = report
    state.live = false
    releaseSessions(ctx, agentId)
    await saveState($, agentId, state, report)
    const usage = takeUsage(state)
    if (viaHandback) {
      const input = { message: report }
      yield* yieldTool(HANDBACK, input)
      yield { kind: 'stop', stopReason: 'tool_use', usage }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses, stopReason: 'tool_use', usage: null }
    }
    yield { kind: 'text', index, text: report }
    yield { kind: 'stop', stopReason: 'end_turn', usage }
    return { turnId: e.turnId, index: e.index, answer: report, toolUses: [], stopReason: 'end_turn', usage: null }
  }
}

/** Backend's outcome for a mirrored call. Nothing else runs these tools in a bridged agent's loop. */
async function answerMirrored($: $, ctx: BridgeState, e: { tool_use_id: string; agentId?: string }, signal: AbortSignal, run: () => Promise<unknown>) {
  const call = ctx.mirrored.get(e.tool_use_id)
  if (call) {
    ctx.mirrored.delete(e.tool_use_id)
    if ('answer' in call) return call.answer
    const state = ctx.states.get(call.agentId)
    state?.started.delete(call.item)
    try {
      const found = await state?.runner?.takeCommand(call.item, signal)
      if (found === 'waiting-for-message') {
        // Leave the question for the next native step. Its answer may be needed before Bash can finish.
        return { result: { stdout: 'The backend command is still running. Its result will follow.', stderr: '', interrupted: false } }
      }
      return found
        ? mirrorCommand(found as unknown as CommandEvent, state!.backend.label).answer
        : { deny: `${state?.backend.label ?? 'bridge'} stopped before this command finished` }
    } catch (err) {
      if (signal.aborted) return { deny: 'Interrupted' }
      throw err
    }
  }
  const adapter = adapterByCallId(ctx, e.tool_use_id)
  if (adapter) return { deny: `${$.plugin.name} lost the result of this ${adapter.label} call` }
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
  for (const row of rows) {
    for (const use of row.toolUses) {
      const call = state.calls.get(use.tool_use_id)
      if (call === undefined || use.text === undefined) continue
      state.calls.delete(use.tool_use_id)
      if ('questionId' in call) {
        if (use.isError) await post($, runner.socket, '/question-answer', { questionId: call.questionId, answer: null })
      } else {
        await post($, runner.socket, '/tool-result', { callId: call.callId, text: use.text, isError: use.isError === true })
      }
      if (state.runner !== runner || state.calls.size === 0) return
    }
  }
}

function catchLost($: $, ctx: BridgeState, e: { tool_use_id: string }, next: (e: unknown) => unknown) {
  const adapter = adapterByCallId(ctx, e.tool_use_id)
  return adapter ? { deny: `${$.plugin.name} lost the result of this ${adapter.label} call` } : next(e)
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

  // The Agent call's own `effort` ("lower" and "higher" included), which the
  // subagent's loop only knows resolved for a Claude model.
  on('tool.call', { tool: 'Agent' }, ($, e, next) => {
    const { effort } = e as { effort?: string }
    if (effort !== undefined) ctx.agentEfforts.set(e.tool_use_id, effort)
    return next(e)
  }).catch(($, e, next) => next(e))

  // A mirrored call already ran inside the backend: answer it with its outcome.
  on('tool.call', { tool: 'Bash' }, ($, e, next) => answerMirrored($, ctx, e, next.signal, () => next(e)) as never)
    .catch(($, e, next) => catchLost($, ctx, e, next as (e: unknown) => unknown) as never)
  on('tool.call', { tool: 'Edit' }, ($, e, next) => answerMirrored($, ctx, e, next.signal, () => next(e)) as never)
    .catch(($, e, next) => catchLost($, ctx, e, next as (e: unknown) => unknown) as never)
  on('tool.call', { tool: 'Write' }, ($, e, next) => answerMirrored($, ctx, e, next.signal, () => next(e)) as never)
    .catch(($, e, next) => catchLost($, ctx, e, next as (e: unknown) => unknown) as never)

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
    const adapter = adapterForType($, ctx, e.subagentType)
    const effort = ctx.agentEfforts.get(e.tool_use_id)
    ctx.agentEfforts.delete(e.tool_use_id)
    if (!adapter) return next(e)
    const result = await next(e)
    const agentId = result.agentId
    if (agentId) {
      const known = ctx.spawns.get(agentId)
      ctx.spawns.set(agentId, {
        backend: adapter.id,
        description: e.description || known?.description || '',
        permissionMode: e.permissionMode ?? known?.permissionMode,
        cwd: e.cwd ?? known?.cwd,
        effort: e.resume ? known?.effort : effort,
      })
      stateOf(ctx, agentId, adapter).live = true
      ctx.spawnWaiters.get(agentId)?.resolve()
    }
    return result
  }).catch(($, e, next) => next(e))

  // SendMessage to a bridged agent from its start to its report goes to the
  // backend: straight into the running turn, or into the next one when none runs yet.
  on('session.send', async ($, e, next) => {
    if (e.to === 'main') return next(e)
    let agentId = ctx.states.has(e.to) ? e.to : undefined
    if (!agentId) {
      const named = (await $.agent.list()).find(a => (a.name === e.to || a.id === e.to) && adapterForType($, ctx, a.type) !== undefined)
      agentId = named?.id
    }
    const state = agentId ? ctx.states.get(agentId) : undefined
    const text = e.text.trimStart()
    if (agentId && /^@bridge-answer(?:\s|$)/.test(text)) return answerQuestion($, state?.runner, text)
    if (!state?.live) return next(e)
    const outcome = await steer($, state, e.text)
    if (outcome === 'stopped') return { isDelivered: false, reason: 'The bridged run stopped before delivery.' }
    if (outcome === 'pending' && !state.live) {
      // The report went out meanwhile: deliver as to any finished agent.
      const index = state.pending.lastIndexOf(e.text)
      if (index >= 0) state.pending.splice(index, 1)
      return next(e)
    }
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
    let viaHandback = false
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
      viaHandback = (sameTurn && !!known.handback) || handbackActive(messages)
      state = await loadState($, ctx, agentId, agent.adapter, rows)
      queue ??= state.pending
      if (next.signal.aborted || state.pending !== queue) throw new Error('aborted')
      state.turnId = e.turnId
      state.handback = viaHandback

      if (state.runner) {
        const runner = state.runner
        await answerCalls($, state, rows)
        if (state.runner !== runner || next.signal.aborted) throw new Error('aborted')
        const retry = runner.ready && !runner.deferSteers ? state.pending.splice(0) : []
        const waiting = [...retry, ...newInstructions(rows, messages)]
        for (const text of waiting) {
          await steer($, state, text)
          if (state.runner !== runner || next.signal.aborted) throw new Error('aborted')
        }
        return yield* streamRun($, ctx, e, next.signal, agentId, state, viaHandback)
      }

      const plan = planStep(rows, messages, state.report, agent.adapter.reportTag)
      if (plan.kind === 'run') {
        state.live = true
        const input = [plan.input, ...state.pending.splice(0)].join('\n\n')
        await startRun($, ctx, agent.adapter, agentId, agent.description, input, state, next.signal)
        return yield* streamRun($, ctx, e, next.signal, agentId, state, viaHandback)
      }
      state.live = false
      if (plan.kind === 'deliver' && viaHandback) {
        const input = { message: plan.report }
        yield { kind: 'tool', index: 0, id: callId(agent.adapter), name: HANDBACK }
        yield { kind: 'input', index: 0, json: JSON.stringify(input) }
        yield { kind: 'stop', stopReason: 'tool_use', usage: null }
        return { turnId: e.turnId, index: e.index, answer: '', toolUses: [{ name: HANDBACK, input }], stopReason: 'tool_use', usage: null }
      }
      const text = (plan.kind === 'deliver' ? plan.report : plan.text) || 'Report delivered.'
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    } catch (err) {
      const stopped = state && state.pending !== queue
      if (state && !stopped) stopRun(ctx, agentId, state)
      if (stopped || next.signal.aborted) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      const text = `⚠ ${$.plugin.name} failed: ${err instanceof Error ? err.message : String(err)}`
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    }
  })

  // An agent stopped between its steps leaves no step to end its backend turn.
  on('turn.complete', async ($, e, next) => {
    const state = e.agentId ? ctx.states.get(e.agentId) : undefined
    const { turnId } = e as { turnId?: string }
    if (state?.live && e.isAborted && (turnId === undefined || turnId === state.turnId)) stopRun(ctx, e.agentId!, state)
    return next(e)
  })

  for (const adapter of ctx.adapters) {
    on('command.run', { command: adapter.command.name }, async ($, e) => {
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
      const runHelper = async (op: string, payload: Record<string, unknown>, timeoutMs = 60_000): Promise<HelperEvent[]> => {
        const ran = await $.process.run(helperArgv($, adapter), {
          stdin: JSON.stringify({ op, ...payload }),
          timeoutMs,
        })
        const events = ran.stdout
          .split('\n')
          .filter(Boolean)
          .map(line => JSON.parse(line) as HelperEvent)
        const failed = events.find(event => event.type === 'error')
        if (failed) throw new Error(String(failed.message))
        return events
      }
      return adapter.runCommand({ options: ctx.options, args: e.args, cwd, runHelper, pluginsAfter: after })
    })
  }
}
