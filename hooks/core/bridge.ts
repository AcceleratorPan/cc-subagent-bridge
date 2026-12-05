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

// What a bridged agent carries between its steps and turns.
type AgentState = {
  backend: BackendAdapter
  threadId?: string
  sessionName?: string
  report?: string
  /** From the agent's start to its report: Claude's messages are the backend's to take. */
  live: boolean
  /** Messages taken while no backend turn could take them yet. */
  pending: string[]
  runner?: Runner
  /** The report of this run's earlier turns, when late messages ran more. */
  carried?: string
  /** Outbound calls made for the backend: tool_use_id -> helper callId. */
  calls: Map<string, string>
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
  spawnWaiters: Map<string, () => void>
  agentEfforts: Map<string, string | undefined>
  otherAgents: Set<string>
  busyNames: Map<string, string>
  mirrored: Map<string, MirroredCall['answer']>
  liveCalls: Map<string, { agentId: string; item: string }>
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
    busyNames: new Map(),
    mirrored: new Map(),
    liveCalls: new Map(),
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
  await Promise.race([new Promise<void>(r => ctx.spawnWaiters.set(agentId, r)), $.clock.sleep(3000)])
  ctx.spawnWaiters.delete(agentId)
}

async function resolveAgent($: $, ctx: BridgeState, agentId: string): Promise<{ adapter: BackendAdapter; description: string } | undefined> {
  if (ctx.otherAgents.has(agentId)) return undefined
  let spawned = ctx.spawns.get(agentId)
  if (spawned) {
    const adapter = ctx.byId.get(spawned.backend)
    return adapter && { adapter, description: spawned.description }
  }
  const info = (await $.agent.list()).find(a => a.id === agentId)
  if (info) {
    const adapter = adapterForType($, ctx, info.type)
    if (adapter) return { adapter, description: info.description }
    ctx.otherAgents.add(agentId)
    return undefined
  }
  await awaitSpawn($, ctx, agentId)
  spawned = ctx.spawns.get(agentId)
  if (!spawned) return undefined
  const adapter = ctx.byId.get(spawned.backend)
  return adapter && { adapter, description: spawned.description }
}

async function spawnFacts($: $, ctx: BridgeState, adapter: BackendAdapter, agentId: string, description: string): Promise<SpawnFacts> {
  await awaitSpawn($, ctx, agentId)
  return ctx.spawns.get(agentId) ?? { backend: adapter.id, description }
}

async function loadState($: $, ctx: BridgeState, agentId: string, adapter: BackendAdapter, rows: readonly Row[]): Promise<AgentState> {
  const state = stateOf(ctx, agentId, adapter)
  if (state.threadId === undefined && state.report === undefined) {
    const stored = (await $.store.get(`agent:${agentId}`)) as (Partial<AgentState> & { backend?: string }) | undefined
    const matchesBackend = stored && (stored.backend === undefined ? adapter === ctx.adapters[0] : stored.backend === adapter.id)
    state.report = (matchesBackend ? stored?.report : undefined) ?? lastReport(rows, adapter.reportTag)
    state.sessionName = matchesBackend ? stored?.sessionName : undefined
    state.threadId = (matchesBackend ? stored?.threadId : undefined) ?? adapter.threadIdFromReport(state.report)
  }
  return state
}

async function saveState($: $, agentId: string, state: AgentState) {
  const { threadId, sessionName: name, report } = state
  await $.store.set(`agent:${agentId}`, { threadId, sessionName: name, report, backend: state.backend.id })
}

async function notice($: $, agentId: string, text: string) {
  await $.session
    .append({ message: { type: 'system', content: [{ type: 'text', text }] }, agentId })
    .catch(() => undefined)
}

/** Hands Claude's message to the running backend turn, or keeps it for the next. */
async function steer($: $, state: AgentState, text: string): Promise<'steered' | 'pending'> {
  const runner = state.runner
  if (runner?.ready && !runner.ended) {
    const status = await post($, runner.socket, '/steer', { text })
    if (status === 200 || status === 202) return 'steered'
  }
  state.pending.push(text)
  return 'pending'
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
) {
  const facts = await spawnFacts($, ctx, adapter, agentId, description)
  const intent = adapter.parseIntent(input)
  const continuing = Boolean(state.threadId) && !intent.fresh
  // Two agents of this session never drive one backend session at once: claim
  // the name before the next await.
  const claim = continuing ? state.sessionName : intent.requestedName && !intent.fresh ? intent.requestedName : undefined
  const key = claim ? `${adapter.id}:${claim}` : undefined
  const holder = key ? ctx.busyNames.get(key) : undefined
  let forceFresh = false
  if (key && holder !== undefined && holder !== agentId && !continuing) {
    forceFresh = true
    await notice($, agentId, `${adapter.label} session ${claim} is busy with agent ${holder}: starting a new one`)
  } else if (key) {
    ctx.busyNames.set(key, agentId)
  }
  const cwd = facts.cwd ?? (await $.session.cwd())
  const socket = await controlSocket($, agentId)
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
    threadId: continuing ? state.threadId : undefined,
    forceFresh,
    agentEffort: continuing ? undefined : facts.effort,
  })
  const stream = $.process.spawn({ argv: helperArgv($, adapter), input: JSON.stringify(request), cwd })
  const runner: Runner = new Runner(stream, socket, () => {
    // Messages that came while the helper started: the turn takes them first.
    for (const text of state.pending.splice(0)) void steer($, state, text)
  })
  state.runner = runner
  state.started.clear()
}

function dropLiveCalls(ctx: BridgeState, agentId: string, state: AgentState) {
  for (const [id, call] of ctx.liveCalls) if (call.agentId === agentId) ctx.liveCalls.delete(id)
  state.started.clear()
}

function releaseName(ctx: BridgeState, agentId: string, state: AgentState) {
  const ownKey = state.sessionName ? `${state.backend.id}:${state.sessionName}` : undefined
  if (ownKey && ctx.busyNames.get(ownKey) === agentId) ctx.busyNames.delete(ownKey)
  for (const [key, holder] of ctx.busyNames) if (holder === agentId) ctx.busyNames.delete(key)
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
    const runner = state.runner!
    const events = await runner.take(signal)
    let final: FinalInfo | undefined
    let failure: string | undefined
    for (let i = 0; i < events.length; i++) {
      const event = events[i]!
      // Text after a tool call waits for the next step, as a model's would.
      if ((event.type === 'message' || event.type === 'note') && toolUses.length > 0) {
        runner.putBack(events.slice(i))
        break
      }
      if (event.type === 'command-start' && started) {
        runner.putBack(events.slice(i))
        break
      }
      switch (event.type) {
        case 'thread': {
          const thread = event as unknown as ThreadInfo
          runner.thread = thread
          state.threadId = thread.threadId
          state.sessionName = thread.name ?? state.sessionName
          if (state.sessionName) ctx.busyNames.set(`${adapter.id}:${state.sessionName}`, agentId)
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
          ctx.liveCalls.set(id, { agentId, item })
          started = true
          break
        }
        case 'command': {
          const call = mirrorCommand(event as unknown as CommandEvent, adapter.label)
          const item = String(event.id)
          const startedId = state.started.get(item)
          if (startedId) {
            ctx.mirrored.set(startedId, call.answer)
            state.started.delete(item)
            ctx.liveCalls.delete(startedId)
            break
          }
          const id = yield* yieldTool(call.name, call.input)
          ctx.mirrored.set(id, call.answer)
          break
        }
        case 'patch':
          for (const call of mirrorPatch(event as unknown as PatchEvent, adapter.label)) {
            const id = yield* yieldTool(call.name, call.input)
            ctx.mirrored.set(id, call.answer)
          }
          break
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
          state.calls.set(id, String(event.callId))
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

    const ended = final !== undefined || failure !== undefined || (runner.ended && events.length === 0)
    if (toolUses.length > 0) {
      // The report waits until the engine has run these calls.
      if (final) runner.putBack([final as unknown as HelperEvent])
      if (failure) runner.putBack([{ type: 'error', message: failure }])
      yield { kind: 'stop', stopReason: 'tool_use', usage: takeUsage(state) }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses, stopReason: 'tool_use', usage: null }
    }
    if (!ended) continue

    runner.stop()
    state.runner = undefined
    const thread = runner.thread
    let report = final
      ? adapter.formatReport(final, thread)
      : `⚠ ${$.plugin.name} could not run ${adapter.label}: ${failure ?? 'the helper ended without a result'}` +
        (runner.stderr.trim() ? `\n\n${runner.stderr.trim()}` : '')
    if (state.carried) report = `${state.carried}\n\n---\n\n${report}`

    if (final?.halt && state.pending.length > 0) {
      const dropped = state.pending.splice(0).length
      report += `\n\n(${dropped} queued message(s) from Claude were not run because ${adapter.label} stopped.)`
    }

    // Messages that came as the turn ended run one more turn, in this same step.
    if (final && !final.halt && state.pending.length > 0 && state.threadId) {
      state.carried = report
      const input = state.pending.splice(0).join('\n\n')
      await startRun($, ctx, adapter, agentId, '', input, state)
      continue
    }

    state.carried = undefined
    state.report = report
    state.live = false
    releaseName(ctx, agentId, state)
    await saveState($, agentId, state)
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
  const answer = ctx.mirrored.get(e.tool_use_id)
  if (answer) {
    ctx.mirrored.delete(e.tool_use_id)
    return answer
  }
  const live = ctx.liveCalls.get(e.tool_use_id)
  if (live) {
    ctx.liveCalls.delete(e.tool_use_id)
    const state = ctx.states.get(live.agentId)
    state?.started.delete(live.item)
    try {
      const found = await state?.runner?.takeMatching(event => event.type === 'command' && event.id === live.item, signal)
      return found
        ? mirrorCommand(found as unknown as CommandEvent, state!.backend.label).answer
        : { deny: `${state?.backend.label ?? 'bridge'} stopped before this command finished` }
    } catch (err) {
      if (signal.aborted) return { deny: 'Interrupted' }
      throw err
    }
  }
  if (e.agentId) {
    const agent = await resolveAgent($, ctx, e.agentId)
    if (agent) return { deny: `${$.plugin.name}: a ${agent.adapter.label} agent runs no Claude tool of its own.` }
  }
  return run()
}

/** Gives the backend what the outbound tool calls made for it answered last step. */
async function answerCalls($: $, state: AgentState, rows: readonly Row[]) {
  if (state.calls.size === 0 || !state.runner) return
  for (const row of rows.slice(-4)) {
    for (const use of row.toolUses) {
      const call = state.calls.get(use.tool_use_id)
      if (call === undefined || use.text === undefined) continue
      state.calls.delete(use.tool_use_id)
      await post($, state.runner.socket, '/tool-result', { callId: call, text: use.text, isError: use.isError === true })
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
    ctx.agentEfforts.set(e.tool_use_id, (e as { effort?: string }).effort)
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
        effort: e.resume ? known?.effort : ctx.agentEfforts.get(e.tool_use_id),
      })
      ctx.agentEfforts.delete(e.tool_use_id)
      stateOf(ctx, agentId, adapter).live = true
      ctx.spawnWaiters.get(agentId)?.()
    }
    return result
  }).catch(($, e, next) => next(e))

  // SendMessage to a bridged agent from its start to its report goes to the
  // backend: straight into the running turn, or into the next one when none runs yet.
  on('session.send', async ($, e, next) => {
    let agentId = ctx.states.has(e.to) ? e.to : undefined
    if (!agentId) {
      const named = (await $.agent.list()).find(a => (a.name === e.to || a.id === e.to) && adapterForType($, ctx, a.type) !== undefined)
      agentId = named?.id
    }
    const state = agentId ? ctx.states.get(agentId) : undefined
    if (!state?.live) return next(e)
    if ((await steer($, state, e.text)) === 'pending' && !state.live) {
      // The report went out meanwhile: deliver as to any finished agent.
      state.pending = state.pending.filter(text => text !== e.text)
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

    let state: AgentState | undefined
    let viaHandback = false
    try {
      const rows = (await $.session.messages({ agentId })) as readonly Row[]
      const api = await $.session.messages({ agentId, as: 'api' })
      const messages = Array.isArray(api) ? (api as readonly ApiMessage[]) : []
      viaHandback = handbackActive(messages)
      state = await loadState($, ctx, agentId, agent.adapter, rows)

      if (state.runner) {
        await answerCalls($, state, rows)
        const waiting = [...newInstructions(rows, messages), ...(state.runner.ready ? state.pending.splice(0) : [])]
        for (const text of waiting) await steer($, state, text)
        return yield* streamRun($, ctx, e, next.signal, agentId, state, viaHandback)
      }

      const plan = planStep(rows, messages, state.report, agent.adapter.reportTag)
      if (plan.kind === 'run') {
        state.live = true
        const input = [plan.input, ...state.pending.splice(0)].join('\n\n')
        await startRun($, ctx, agent.adapter, agentId, agent.description, input, state)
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
      if (state?.runner) {
        state.runner.stop()
        state.runner = undefined
      }
      if (state) {
        dropLiveCalls(ctx, agentId, state)
        state.live = false
        releaseName(ctx, agentId, state)
      }
      if (next.signal.aborted) return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], stopReason: null, usage: null }
      const text = `⚠ ${$.plugin.name} failed: ${err instanceof Error ? err.message : String(err)}`
      yield { kind: 'text', index: 0, text }
      yield { kind: 'stop', stopReason: 'end_turn', usage: null }
      return { turnId: e.turnId, index: e.index, answer: text, toolUses: [], stopReason: 'end_turn', usage: null }
    }
  })

  // An agent stopped between its steps leaves no step to end its backend turn.
  on('turn.complete', async ($, e, next) => {
    const state = e.agentId ? ctx.states.get(e.agentId) : undefined
    if (state?.runner && e.isAborted) {
      state.runner.stop()
      state.runner = undefined
      dropLiveCalls(ctx, e.agentId!, state)
      state.live = false
      releaseName(ctx, e.agentId!, state)
    }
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
