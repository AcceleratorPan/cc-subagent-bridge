import { expect, test } from 'claude-code/testing'
import { register } from '../../register'
import type { ApiMessage, Row } from '../../core/step'
import type { $ } from '../../core/types'

declare function setTimeout(callback: () => void, delay: number): void

type Request = {
  sessionId?: string
  name?: string
  reuseName: boolean
  cwd: string
  input: string
  sandbox: string
  permission: string
  controlSocket: string
}

const row = (role: 'user' | 'assistant', text: string) => ({ role, text, toolUses: [] })

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>(done => { resolve = done })
  return { promise, resolve }
}

function bridge(store = new Map<string, unknown>(), rejectHistoryRange = false, files?: Map<string, string>, fileApi: 'full' | 'no-rename' | 'no-remove' = 'full') {
  const handlers = new Map<string, (...args: any[]) => any>()
  register(((name: string, ...args: any[]) => {
    handlers.set(name === 'command.run' ? args[0].command : name, args.at(-1))
    return { catch() {} }
  }) as Parameters<typeof register>[0], {})

  const opened = new Map<string, ReturnType<typeof deferred>>()
  const finish = new Map<string, ReturnType<typeof deferred>>()
  const initializations = new Map<string, { entered: ReturnType<typeof deferred>; finish: ReturnType<typeof deferred> }>()
  const exits = new Map<string, { entered: ReturnType<typeof deferred>; finish: ReturnType<typeof deferred> }>()
  const reportSaves = new Map<string, { entered: ReturnType<typeof deferred>; finish: ReturnType<typeof deferred> }>()
  const rows = new Map<string, Row[]>()
  const apiRows = new Map<string, ApiMessage[]>()
  const history: (number | undefined)[] = []
  const historyFailures = new Set<string>()
  const outboundCalls = new Map<string, 'patch' | 'command'>()
  const toolResults: unknown[] = []
  const sessions = new Map<string, string>()
  const requests: Request[] = []
  const ack = new Map<string, boolean>()
  const steer = new Map<string, (body: { text: string }) => Promise<{ status: number; text?: string }>>()
  const final = new Map<string, Record<string, unknown>>()
  const failBeforeThread = new Set<string>()
  const storeWrites: unknown[] = []
  const storeFailures = { read: false, report: false, metadata: false, full: false }
  const fileFailures = new Map<string, string>()
  const fileReads: string[] = []
  const fileWrites: string[] = []
  const listed = new Map<string, { type: string; id: string; description: string; cwd: string }>()
  const agentList = { calls: 0, entered: deferred(), wait: undefined as Promise<void> | undefined }
  const spawnClock = { calls: 0, entered: deferred(), wait: undefined as Promise<void> | undefined }
  const steps = new Map<string, number>()
  const questions = new Map<string, {
    questionId: string; text: string; summary: string; answered: ReturnType<typeof deferred>; commandRunning: boolean
  }>()
  const answers: { questionId: string; answer: unknown }[] = []
  const host = (agent: string) => ({
    plugin: { name: 'cc-subagent-bridge', root: '.' },
    env: { get: async () => undefined },
    agent: { list: async () => {
      agentList.calls++
      const snapshot = [...listed.values()]
      const wait = agentList.wait
      agentList.entered.resolve()
      await wait
      return snapshot
    } },
    clock: { sleep: async () => {
      spawnClock.calls++
      spawnClock.entered.resolve()
      return spawnClock.wait
    } },
    session: {
      messages: async ({ as, last }: { as?: string; last?: number }) => {
        history.push(last)
        if (historyFailures.has(agent)) throw new Error('History unavailable')
        if (last && rejectHistoryRange) throw new Error('History range unsupported')
        const messages = (as === 'api' ? apiRows : rows).get(agent) ?? []
        if (!last) return messages
        const tail = messages.slice(-last)
        return as === 'api' && tail[0]?.role === 'assistant' ? [messages[0], ...tail] : tail
      },
      append: async ({ message }: { message: { content: { text: string }[] } }) => {
        if (message.content[0]?.text.includes('sessionId ')) opened.get(agent)?.resolve()
      },
    },
    store: {
      get: async (key: string) => {
        if (storeFailures.read) throw new Error('Cannot read store')
        return store.get(key)
      },
      set: async (key: string, value: { report?: string }) => {
        const saving = value.report && reportSaves.get(agent)
        if (saving) {
          reportSaves.delete(agent)
          saving.entered.resolve()
          await saving.finish.promise
        }
        if (storeFailures.full) throw new Error('Store limit exceeded')
        if (value.report ? storeFailures.report : storeFailures.metadata) throw new Error('Cannot write store')
        storeWrites.push(value)
        store.set(key, value)
      },
    },
    ...(files && { fs: {
      read: async (path: string) => {
        fileReads.push(path)
        if (fileFailures.has(path)) throw new Error(fileFailures.get(path))
        if (!files.has(path)) throw new Error(`test: $.fs.read(${path}) failed: ENOENT`)
        return files.get(path)
      },
      write: async (path: string, text: string) => { files.set(path, text) },
      ...(fileApi !== 'no-rename' && { rename: async (from: string, to: string) => {
        if (fileFailures.has(to)) throw new Error(fileFailures.get(to))
        if (!files.has(from)) throw new Error(`test: $.fs.rename(${from}) failed: ENOENT`)
        files.set(to, files.get(from)!)
        files.delete(from)
        fileWrites.push(to)
      } }),
      ...(fileApi === 'full' && { remove: async (path: string) => { files.delete(path) } }),
    } }),
    http: {
      fetch: async (url: string, params: { body: string }) => {
        if (url.endsWith('/session-claim')) {
          ack.set(agent, JSON.parse(params.body).granted)
          return { status: 200 }
        }
        if (url.endsWith('/question-answer')) {
          const { questionId, answer } = JSON.parse(params.body)
          const question = questions.get(agent)
          if (!question || question.questionId !== questionId) return { status: 404 }
          if (answer !== null && answer.choice !== 'existing') {
            return { status: 422, text: JSON.stringify({ reason: 'choice must be existing.' }) }
          }
          answers.push({ questionId, answer })
          question.answered.resolve()
          questions.delete(agent)
          return { status: 200 }
        }
        if (url.endsWith('/tool-result')) {
          toolResults.push(JSON.parse(params.body))
          return { status: 200 }
        }
        return steer.get(agent)?.(JSON.parse(params.body)) ?? { status: 409 }
      },
    },
    process: {
      ...(files && { hookEnv: async () => ({ CLAUDE_PLUGIN_DATA: '/private/plugin-data' }) }),
      spawn({ input }: { input: string }) {
        const request: Request = JSON.parse(input)
        requests.push(request)
        const nameKey = JSON.stringify([request.cwd, request.name])
        const id = request.sessionId ?? (request.reuseName ? sessions.get(nameKey) : undefined) ?? `session-${requests.length}`
        const chunk = (event: object) => ({ stream: 'stdout', text: JSON.stringify(event) + '\n' })
        return (async function* () {
          const starting = initializations.get(agent)
          if (starting) {
            initializations.delete(agent)
            starting.entered.resolve()
            await starting.finish.promise
          }
          yield chunk({ type: 'ready' })
          yield chunk({ type: 'session-claim', threadId: id })
          if (!ack.get(agent)) {
            yield chunk({ type: 'error', message: 'session claim denied' })
            return
          }
          if (failBeforeThread.has(agent)) {
            yield chunk({ type: 'error', message: 'failed to initialize session' })
            return
          }
          if (request.name) sessions.set(nameKey, id)
          const saved = store.get(`agent:${agent}`) as { threadId?: string; sessionName?: string } | undefined
          const name = request.name ?? (saved?.threadId === id ? saved.sessionName : undefined)
          yield chunk({ type: 'thread', threadId: id, name, sandbox: request.sandbox, permission: request.permission })
          const outbound = outboundCalls.get(agent)
          outboundCalls.delete(agent)
          if (outbound) {
            const message = chunk({ type: 'call', callId: 'backend-call', tool: 'send_message', arguments: { message: 'Progress.' } })
            if (outbound === 'command') {
              const command = { id: 'backend-command', command: 'Check settings' }
              yield { ...message, text: message.text + chunk({ type: 'command-start', ...command }).text }
              expect(toolResults).toEqual([{ callId: 'backend-call', text: 'Delivered', isError: false }])
              yield chunk({ type: 'command', ...command, status: 'completed', exitCode: 0, output: 'Answered' })
            } else {
              const files = ['one', 'two'].map(path => ({ path, kind: 'add', diff: 'Edited', movePath: null }))
              yield { ...message, text: message.text + chunk({ type: 'patch', status: 'completed', changes: files }).text }
            }
          }
          const stepCount = steps.get(agent) ?? 0
          steps.delete(agent)
          for (let index = 0; index < stepCount; index++) {
            yield chunk({
              type: 'patch', status: 'completed', changes: [{ path: `file-${index}.txt`, kind: 'add', diff: 'A line', movePath: null }],
            })
            yield chunk({ type: 'note', text: 'Patched' })
          }
          const question = questions.get(agent)
          if (question) {
            const { questionId, text, summary, answered, commandRunning } = question
            const command = { id: 'backend-command', command: 'Check settings' }
            if (commandRunning) yield chunk({ type: 'command-start', ...command })
            yield chunk({ type: 'question', questionId, text, summary })
            await answered.promise
            if (commandRunning) yield chunk({ type: 'command', ...command, status: 'completed', exitCode: 0, output: 'Answered' })
          }
          await finish.get(agent)?.promise
          const result = final.get(agent)
          if (result?.deferredSteers) final.delete(agent)
          yield chunk({ type: 'final', status: 'completed', text: 'Done', ...result })
          const exiting = exits.get(agent)
          if (exiting) {
            exits.delete(agent)
            exiting.entered.resolve()
            await exiting.finish.promise
          }
        })()
      },
    },
  }) as unknown as $

  const step = async (agent: string, signal = new AbortController().signal, fallback?: () => AsyncGenerator<unknown>) => {
    const next = Object.assign(fallback ?? (async function* () {}), { signal })
    const chunks = []
    for await (const chunk of handlers.get('turn.step')!(host(agent), { agentId: agent, turnId: agent, index: 0 }, next)) chunks.push(chunk)
    return chunks
  }

  function pause(pauses: typeof exits, agent: string) {
    const entered = deferred()
    const finish = deferred()
    pauses.set(agent, { entered, finish })
    return { ready: entered.promise, finish: finish.resolve }
  }

  return {
    requests,
    steps,
    rows,
    apiRows,
    history,
    historyFailures,
    outboundCalls,
    toolResults,
    storeWrites,
    storeFailures,
    fileFailures,
    fileReads,
    fileWrites,
    listed,
    agentList,
    spawnClock,
    steer,
    final,
    failBeforeThread,
    sessions,
    answers,
    step,
    ask(agent: string, questionId: string, text: string, summary: string, commandRunning = false) {
      questions.set(agent, { questionId, text, summary, answered: deferred(), commandRunning })
    },
    toolResult(agent: string, toolUseId: string, isError?: true) {
      rows.set(agent, [
        {
          ...row('assistant', ''),
          toolUses: [{ tool_use_id: toolUseId, tool: 'SendMessage', input: {}, text: 'Delivery result', isError }],
        },
      ])
    },
    async spawn(agent: string, prompt: string, cwd = '/repo', permissionMode = 'default', resume?: string, subagentType = 'cc-subagent-bridge:agy', actualType = subagentType) {
      rows.set(agent, [row('user', prompt)])
      await handlers.get('agent.spawn')!(host(agent), {
        subagentType, description: agent, permissionMode, cwd, resume,
      }, async () => {
        listed.set(agent, { type: actualType, id: agent, description: agent, cwd })
        return { agentId: agent }
      })
    },
    hold(agent: string) {
      const ready = deferred()
      const done = deferred()
      opened.set(agent, ready)
      finish.set(agent, done)
      return { ready: ready.promise, finish: done.resolve }
    },
    holdInitialization: (agent: string) => pause(initializations, agent),
    holdExit: (agent: string) => pause(exits, agent),
    holdReportSave: (agent: string) => pause(reportSaves, agent),
    followUp(agent: string, prompt: string) {
      rows.set(agent, [row('assistant', 'Prior result'), row('user', prompt)])
    },
    async turn(agent: string, signal = new AbortController().signal) {
      const chunks = await step(agent, signal)
      return chunks.filter(chunk => chunk.kind === 'text').map(chunk => chunk.text).join('\n')
    },
    send(agent: string, text: string) {
      return handlers.get('session.send')!(host(agent), { to: agent, text }, () => ({ native: true }))
    },
    mirroredWrite(agent: string, tool_use_id: string, agentId?: string) {
      const next = Object.assign(() => ({ native: true }), { signal: new AbortController().signal })
      return handlers.get('tool.call')!(host(agent), { tool_use_id, agentId }, next)
    },
    stop(agentId?: string, turnId = agentId ?? 'main') {
      return handlers.get('turn.complete')!(host(turnId), { agentId, turnId, reason: 'aborted', isAborted: true }, () => {})
    },
    command(name: string, run?: $['process']['run'], args = '') {
      const $ = host('main')
      return handlers.get(name)!({
        ...$,
        env: { get: async () => '/config' },
        settings: { read: async () => ({}) },
        session: { cwd: async () => '/repo' },
        process: { run },
      }, { args })
    },
  }
}

test('queued and restored follow-ups retain the read-only ceiling, while a new session uses current settings', async () => {
  const store = new Map<string, unknown>()
  const first = bridge(store)
  await first.spawn('a', '@agy sandbox=read-only\nSummarize.')
  const hold = first.hold('a')
  const running = first.turn('a')
  await hold.ready
  expect(await first.send('a', '@agy sandbox=workspace-write\nAdd a sentence.')).toEqual({ isDelivered: true })
  hold.finish()
  await running
  expect(first.requests.map(request => [request.sandbox, request.permission])).toEqual([
    ['read-only', 'read-only'],
    ['read-only', 'read-only'],
  ])

  const restored = bridge(store)
  await restored.spawn('a', 'Continue.')
  await restored.turn('a')
  expect(restored.requests[0]).toMatchObject({ sessionId: 'session-1', sandbox: 'read-only', permission: 'read-only' })
  restored.followUp('a', '@agy new\nStart another task.')
  await restored.turn('a')
  expect(restored.requests[1]?.sessionId).toBeUndefined()
  expect(restored.requests[1]?.sandbox).toBe('workspace-write')
})

test('a named continuation owns the session until it finishes, and another cwd can use the same name', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  await host.turn('a')
  await host.spawn('b', '@agy name=shared\nContinue.')
  const hold = host.hold('b')
  const running = host.turn('b')
  await hold.ready
  try {
    host.followUp('a', 'Add a sentence.')
    expect(await host.turn('a')).toContain('is busy with agent b')
    expect(host.requests.length).toBe(2)

    await host.spawn('c', '@agy name=shared\nSummarize.', '/another-worktree')
    await host.turn('c')
    expect(host.requests[2]?.reuseName).toBe(true)
  } finally {
    hold.finish()
    await running
  }
  host.followUp('a', 'Continue now.')
  await host.turn('a')
  expect(host.requests[3]?.sessionId).toBe('session-1')
})

test('a report can be delivered before exit while follow-ups wait for the same helper to exit', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  const exiting = host.holdExit('a')
  const report = await host.turn('a')
  expect(report).toContain('Done')
  await exiting.ready
  try {
    host.followUp('a', 'Resume the conversation.')
    const follow = host.turn('a')
    await host.spawn('b', 'Different session.')
    await host.turn('b')
    expect(host.requests.map(({ input }) => input)).toEqual(['Summarize.', 'Different session.'])
    exiting.finish()
    expect(await follow).toContain('Done')
    expect(host.requests[2]).toMatchObject({ sessionId: 'session-1', input: 'Resume the conversation.' })
  } finally {
    exiting.finish()
  }
})

test('TaskStop during an exit wait discards queued work and eventually releases the session', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  const active = host.hold('a')
  const exiting = host.holdExit('a')
  const running = host.turn('a')
  await active.ready
  expect(await host.send('a', 'Queued instruction.')).toEqual({ isDelivered: true })
  active.finish()
  await exiting.ready
  try {
    expect(host.requests.length).toBe(1)
    await host.stop('a')
    await host.spawn('b', '@agy name=shared\nWork while the old helper exits.')
    await host.turn('b')
    expect(host.requests[1]?.reuseName).toBe(false)
  } finally {
    exiting.finish()
    expect(await running).toBe('')
  }
  host.followUp('a', 'Resume without queued work.')
  await host.turn('a')
  expect(host.requests[2]).toMatchObject({ sessionId: 'session-1', input: 'Resume without queued work.' })
})

test('a queued fresh session releases the previous session once its helper exits', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  const previous = host.hold('a')
  const exiting = host.holdExit('a')
  const running = host.turn('a')
  await previous.ready
  expect(await host.send('a', '@agy new\nStart a different task.')).toEqual({ isDelivered: true })
  previous.finish()
  await exiting.ready
  const next = host.hold('a')
  exiting.finish()
  await next.ready
  try {
    await host.spawn('b', '@agy name=shared\nResume the old session.')
    await host.turn('b')
    expect(host.requests[2]?.reuseName).toBe(true)
  } finally {
    next.finish()
    await running
  }
})

test('existing agents wait at most once and newly spawned agents retain late host facts', async () => {
  const host = bridge(new Map([['agent:a', { backend: 'agy', threadId: 'restored', previousSettings: { sandbox: 'read-only' } }]]))
  const info = { type: 'cc-subagent-bridge:agy', id: 'a', description: 'Restore', cwd: '/restored' }
  host.listed.set(info.id, info)
  host.rows.set(info.id, [row('user', 'Continue.')])
  await host.turn(info.id)
  host.followUp(info.id, 'Continue again.')
  await host.turn(info.id)
  expect(host.spawnClock.calls).toBe(1)
  expect(host.requests[1]).toMatchObject({ sessionId: 'restored', cwd: '/restored', sandbox: 'read-only' })

  const fresh = bridge()
  fresh.listed.set('a', { ...info, cwd: '/untimely-list-cwd' })
  fresh.rows.set('a', [row('user', 'Inspect.')])
  fresh.spawnClock.wait = deferred().promise
  const running = fresh.turn('a')
  await fresh.spawnClock.entered.promise
  await fresh.spawn('a', 'Inspect.', '/actual-worktree', 'plan')
  expect(await running).toContain('Done')
  expect(fresh.requests[0]).toMatchObject({ cwd: '/actual-worktree', sandbox: 'read-only', permission: 'read-only' })
})

test('a tightened ceiling survives a helper failure before the next thread event', async () => {
  const store = new Map<string, unknown>()
  const first = bridge(store)
  await first.spawn('a', 'Summarize.')
  await first.turn('a')
  first.failBeforeThread.add('a')
  first.followUp('a', '@agy sandbox=read-only\nCheck the summary.')
  expect(await first.turn('a')).toContain('failed to initialize session')

  const restored = bridge(store)
  await restored.spawn('a', 'Continue.')
  await restored.turn('a')
  expect(restored.requests[0]).toMatchObject({ sessionId: 'session-1', sandbox: 'read-only', permission: 'read-only' })
})

test('a persistence failure during terminal failure reports the original failure and discarded work', async () => {
  const files = new Map<string, string>()
  const host = bridge(undefined, false, files)
  await host.spawn('a', 'Summarize.')
  await host.turn('a')
  host.followUp('a', '@agy sandbox=read-only\nCheck the summary.')
  host.failBeforeThread.add('a')
  const starting = host.holdInitialization('a')
  host.fileFailures.set('/private/plugin-data/agents/agy-a.json', 'Cannot write restrictive settings')
  const running = host.turn('a')
  await starting.ready
  const steering = deferred()
  host.steer.set('a', async () => { await steering.promise; return { status: 0 } })
  expect(await host.send('a', 'In-flight startup message.')).toEqual({ isDelivered: true })
  expect(await host.send('a', 'First unsubmitted message.')).toEqual({ isDelivered: true })
  expect(await host.send('a', 'Second unsubmitted message.')).toEqual({ isDelivered: true })
  starting.finish()
  const report = await running
  steering.resolve()
  expect(report).toContain('Cannot write restrictive settings')
  expect(report).toContain('failed to initialize session')
  expect(report).toContain('1 message(s) from Claude have unconfirmed delivery')
  expect(report).toContain('2 queued message(s)')
  expect(host.requests.length).toBe(2)
})

test('a helper must claim the resolved ID even when a name uses another cwd spelling', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  const hold = host.hold('a')
  const running = host.turn('a')
  await hold.ready
  try {
    host.sessions.set(JSON.stringify(['/aliased-repo', 'claude-subagent-shared']), 'session-1')
    await host.spawn('b', '@agy name=shared\nContinue.', '/aliased-repo')
    expect(await host.turn('b')).toContain('session claim denied')
  } finally {
    hold.finish()
    await running
  }
})

for (const rejectHistoryRange of [false, true]) {
  const historyMode = rejectHistoryRange ? 'with the full history fallback' : 'with bounded history'
  test(`explicit defer preserves delivery order ${historyMode}`, async () => {
    const host = bridge(undefined, rejectHistoryRange)
    const agent = 'a'
    await host.spawn(agent, 'Summarize.')
    host.steps.set(agent, 3)
    const attempt: string[] = []
    host.steer.set(agent, async ({ text }) => {
      attempt.push(text)
      return { status: 409, text: JSON.stringify({ deferToNextTurn: true }) }
    })
    const first = await host.step(agent)
    expect(first.find(chunk => chunk.kind === 'tool')?.name).toBe('Write')
    expect(await host.send(agent, 'First.')).toEqual({ isDelivered: true })
    expect(await host.send(agent, 'Second.')).toEqual({ isDelivered: true })

    const earlier = Array.from({ length: 13 }, () => row('assistant', 'Earlier response'))
    const reminder = (text: string) => ({
      role: 'user' as const,
      content: [{ type: 'text', text: `<system-reminder>The coordinator sent a message while you were working:\n${text}\n\nAddress this before completing your current task.</system-reminder>` }],
    })
    const apiEarlier = [reminder('Old instruction.'), ...earlier.map(({ role }) => ({ role, content: [] }))]
    host.rows.set(agent, [row('user', 'Old instruction.'), ...earlier])
    host.apiRows.set(agent, [...apiEarlier, reminder('New native reminder.')])
    await host.step(agent)
    host.apiRows.set(agent, apiEarlier)
    await host.step(agent)
    await host.turn(agent)

    expect(attempt).toEqual(['First.'])
    expect(host.requests.map(request => request.input)).toEqual(['Summarize.', 'First.\n\nSecond.\n\nNew native reminder.'])
    expect(host.requests[0]?.controlSocket).not.toBe(host.requests[1]?.controlSocket)
    expect(host.history.filter(last => last === 4).length).toBe(6)
    expect(host.history.filter(last => last === undefined).length).toBe(rejectHistoryRange ? 8 : 2)
  })
}

test('returns an outbound result followed by multiple other tools in the transcript', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.outboundCalls.set('a', 'patch')
  const chunks = await host.step('a')
  const tools = chunks.filter(chunk => chunk.kind === 'tool')
  expect(tools.map(tool => tool.name)).toEqual(['SendMessage', 'Write', 'Write'])
  const messageInput = chunks.find(chunk => chunk.kind === 'input')
  expect(JSON.parse(messageInput.json)).toMatchObject({ to: 'main', summary: 'Progress.' })
  host.rows.set('a', tools.flatMap(({ id, name }) => [
    { ...row('assistant', ''), toolUses: [{ tool_use_id: id, tool: name, input: {}, text: 'Delivered' }] },
    { ...row('user', ''), toolResults: [{ tool_use_id: id, text: 'Separate result', isError: true }] },
  ]))
  expect(await host.turn('a')).toContain('Done')
  expect(host.toolResults).toEqual([{ callId: 'backend-call', text: 'Delivered', isError: false }])
})

test('posts the outbound result before exposing a command start from the same chunk', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.outboundCalls.set('a', 'command')
  const tools = (await host.step('a')).filter(chunk => chunk.kind === 'tool')
  expect(tools.map(tool => tool.name)).toEqual(['SendMessage'])
  const id = tools[0].id
  host.rows.set('a', [
    { ...row('assistant', ''), toolUses: [{ tool_use_id: id, tool: 'SendMessage', input: {} }] },
    { ...row('user', ''), toolResults: [{ tool_use_id: id, text: 'Delivered' }] },
  ])
  const command = (await host.step('a')).find(chunk => chunk.kind === 'tool')
  expect(command?.name).toBe('Bash')
  expect(await host.mirroredWrite('a', command.id)).toMatchObject({ result: { stdout: 'Answered' } })
  expect(await host.turn('a')).toContain('Done')
})

test('reports failed helper queries separately from empty session lists', async () => {
  const host = bridge()
  const complete = { isStdoutTruncated: false, isStderrTruncated: false }
  const failed = async () => ({ ...complete, exitCode: 7, stdout: '', stderr: 'Startup failed' })
  expect(await host.command('codex', failed)).toEqual({ text: 'codex: status helper exited with code 7\nStartup failed', exitCode: 1 })
  expect(await host.command('codex', async () => ({ ...complete, exitCode: 0, stdout: 'bad JSON', stderr: '' })))
    .toEqual({ text: 'codex: status helper returned invalid JSONL', exitCode: 1 })
  expect(await host.command('codex', async () => ({ ...complete, exitCode: 1, stdout: '{"type":"error","message":"Backend failed"}', stderr: '' })))
    .toEqual({ text: 'codex: Backend failed', exitCode: 1 })
  const agy = await host.command('agy', async (_argv, options) => JSON.parse(options!.stdin!).op === 'list'
    ? failed()
    : { ...complete, exitCode: 0, stdout: '{"type":"usage","text":"Quota available"}', stderr: '' })
  expect(agy.text).toContain('sessions unavailable')
  expect(agy.text).toContain('Quota available')
})

test('reports order errors without replacing missing or malformed settings', async () => {
  const files = new Map<string, string>()
  const host = bridge(undefined, false, files)
  expect(await host.command('codex', undefined, 'order')).toMatchObject({
    text: expect.stringContaining('ENOENT'), exitCode: 1,
  })
  files.set('/config/settings.json', '{')
  expect(await host.command('agy', undefined, 'order')).toMatchObject({
    text: expect.stringContaining('agy: '), exitCode: 1,
  })
  expect(files.get('/config/settings.json')).toBe('{')
  expect(host.fileWrites).toEqual([])
})

test('an active helper releases the named session after a history read fails', async () => {
  const host = bridge()
  await host.spawn('a', '@agy name=shared\nSummarize.')
  host.steps.set('a', 1)
  await host.step('a')
  host.historyFailures.add('a')
  expect(await host.turn('a')).toContain('History unavailable')
  await host.spawn('b', '@agy name=shared\nContinue.')
  expect(await host.turn('b')).toContain('Done')
  expect(host.requests[1]?.reuseName).toBe(true)
})

test('a steer still awaiting its response when the helper ends is carried to the continuation', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  const hold = host.hold('a')
  const running = host.turn('a')
  await hold.ready

  const request = deferred()
  const reply = deferred()
  host.steer.set('a', async () => {
    request.resolve()
    await reply.promise
    return { status: 409, text: JSON.stringify({ deferToNextTurn: true }) }
  })
  const late = host.send('a', 'Add a detail.')
  await request.promise
  hold.finish()
  await new Promise<void>(resolve => setTimeout(resolve, 0))
  reply.resolve()

  expect(await late).toEqual({ isDelivered: true })
  expect(await running).toContain('Done')
  expect(host.requests.map(({ input }) => input)).toEqual(['Summarize.', 'Add a detail.'])
})

for (const duringSave of [true, false]) {
  test(`a late steer acknowledgement stays unconfirmed when a failed report is ${duringSave ? 'saving' : 'saved'}`, async () => {
    const host = bridge()
    await host.spawn('a', 'Summarize.')
    const hold = host.hold('a')
    const save = host.holdReportSave('a')
    const running = host.turn('a')
    await hold.ready
    const request = deferred()
    const reply = deferred()
    host.steer.set('a', async () => {
      request.resolve()
      await reply.promise
      return { status: 202 }
    })
    const late = host.send('a', 'Add a detail.')
    await request.promise
    host.final.set('a', { status: 'failed', halt: true, error: 'Rate limited' })
    hold.finish()
    await save.ready
    try {
      if (!duringSave) {
        save.finish()
        await running
      }
      reply.resolve()
      expect(await late).toMatchObject({ isDelivered: false, reason: expect.stringContaining('may have received') })
    } finally {
      save.finish()
    }
    expect(await running).toContain('1 message(s) from Claude have unconfirmed delivery')
    expect(host.requests.length).toBe(1)
  })
}

test('helper deferred instructions precede Core deferred instructions, and unknown delivery stays out of both queues', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  const hold = host.hold('a')
  const running = host.turn('a')
  await hold.ready
  host.steer.set('a', async () => ({ status: 0 }))
  expect(await host.send('a', 'Maybe accepted.')).toMatchObject({ isDelivered: false, reason: expect.stringContaining('may have received') })
  host.steer.delete('a')
  expect(await host.send('a', 'Core deferred.')).toEqual({ isDelivered: true })
  host.final.set('a', { deferredSteers: ['Helper deferred.'] })
  hold.finish()
  expect(await running).toContain('1 message(s) from Claude have unconfirmed delivery')
  expect(host.requests.map(({ input }) => input)).toEqual(['Summarize.', 'Helper deferred.\n\nCore deferred.'])
})

for (const missing of ['hookEnv', 'no-rename', 'no-remove'] as const) {
  test(`legacy store saves and restores session metadata and reports when file APIs are incomplete (${missing})`, async () => {
    const store = new Map<string, unknown>()
    const files = missing === 'hookEnv' ? undefined : new Map<string, string>()
    const boot = () => bridge(store, false, files, missing === 'hookEnv' ? 'full' : missing)
    const first = boot()
    await first.spawn('a', '@agy sandbox=read-only\nSummarize.')
    const report = await first.turn('a')
    expect(report).toContain('Done')
    expect(first.storeWrites.length).toBe(2)

    const restored = boot()
    await restored.spawn('a', 'Continue.')
    expect(await restored.turn('a')).toBe(report)
    expect(restored.requests[0]).toMatchObject({ sessionId: 'session-1', sandbox: 'read-only', permission: 'read-only' })
    expect(restored.storeWrites.length).toBe(0)

    const replay = boot()
    await replay.spawn('a', '[handback-request]')
    expect(await replay.turn('a')).toBe(report)
    expect(replay.requests.length).toBe(0)
    expect(files?.size ?? 0).toBe(0)
  })
}

test('a full legacy store leaves new file-backed agents usable and old reports remain available after partial migration', async () => {
  const oldReport = 'Old copy.\n\n[cc-subagent-bridge] agy session claude-subagent-a · sessionId expired'
  const store = new Map([['agent:a', { backend: 'agy', threadId: 'expired', report: oldReport, previousSettings: { sandbox: 'workspace-write' } }]])
  const files = new Map<string, string>()
  const fresh = bridge(store, false, files)
  fresh.storeFailures.full = true
  await fresh.spawn('b', '@agy sandbox=read-only\nSummarize.')
  expect(await fresh.turn('b')).toContain('Done')
  expect(fresh.storeWrites.length).toBe(0)
  expect(fresh.fileWrites).toEqual(['/private/plugin-data/agents/agy-b.json', '/private/plugin-data/agents/agy-b.report'])

  const meta = '/private/plugin-data/agents/agy-a.json'
  const report = '/private/plugin-data/agents/agy-a.report'
  files.set(meta, JSON.stringify({ backend: 'agy', threadId: 'current', previousSettings: { sandbox: 'read-only', permission: 'read-only' } }))
  const replay = bridge(store, false, files)
  replay.fileFailures.set(report, 'Cannot read the new report')
  await replay.spawn('a', '[handback-request]')
  expect(await replay.turn('a')).toBe(oldReport)
  replay.followUp('a', 'Continue the correct session.')
  expect(await replay.turn('a')).toContain('Done')
  expect(replay.requests[0]).toMatchObject({ sessionId: 'current', sandbox: 'read-only', permission: 'read-only' })
  expect(files.has(report)).toBe(false)
  expect([...files.keys()].some(path => path.endsWith('.tmp'))).toBe(false)

  const native = bridge(store, false, files)
  await native.spawn('a', '[handback-request]')
  const nativeReport = oldReport.replace('Old copy.', 'Native report.')
  native.rows.set('a', [row('assistant', nativeReport), row('user', '[handback-request]')])
  expect(await native.turn('a')).toBe(nativeReport)
  expect(native.fileReads).toEqual([meta])

  const broken = bridge(store, false, files)
  broken.fileFailures.set(meta, 'Cannot read the new metadata')
  await broken.spawn('a', 'Continue.')
  expect(await broken.turn('a')).toContain('Cannot read the new metadata')
  expect(broken.requests.length).toBe(0)
})

test('a native handback remains active when the same turn ranges beyond the opening reminder', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.steps.set('a', 1)
  host.apiRows.set('a', [{ role: 'user', content: [{ type: 'text', text: 'Finish via SubagentHandback(message)' }] }])
  await host.step('a')
  host.rows.set('a', [row('assistant', ''), row('user', '[handback-request]')])
  host.apiRows.set('a', [{ role: 'user', content: [] }, { role: 'assistant', content: [] }])
  const report = await host.step('a')
  expect(report.find(chunk => chunk.kind === 'tool')?.name).toBe('SubagentHandback')
  expect(JSON.parse(report.find(chunk => chunk.kind === 'input').json).message).toContain('Done')
})

test('TaskStop clears unconsumed mirrored results while keeping late tools from running natively', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.steps.set('a', 1)
  const first = await host.step('a')
  const id = first.find(chunk => chunk.kind === 'tool')?.id
  await host.stop('a')
  expect(await host.mirroredWrite('a', id)).toMatchObject({ deny: expect.stringContaining('lost the result') })
})

test('SendMessage to main uses native routing without looking up any agent', async () => {
  const host = bridge()
  expect(await host.send('main', 'A question for the coordinator.')).toEqual({ native: true })
})

test('an abort before the first model step returns subsequent messages to native routing', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  expect(await host.send('a', 'Queued before the abort.')).toEqual({ isDelivered: true })
  await host.stop('a')
  expect(await host.send('a', 'Resume through Claude.')).toEqual({ native: true })
  expect(host.requests).toEqual([])
})

test('an agent resumed after a completed turn can stop before its next model step', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  await host.turn('a')
  await host.spawn('a', 'Continue.', '/repo', 'default', 'a')
  await host.stop('a', 'next-turn')
  expect(await host.send('a', 'Resume through Claude.')).toEqual({ native: true })
  expect(host.requests.length).toBe(1)
})

test('a report write failure still delivers a completed turn after its restrictive settings were saved', async () => {
  const store = new Map<string, unknown>()
  const host = bridge(store)
  await host.spawn('a', '@agy sandbox=read-only\nSummarize.')
  const oldReport = await host.turn('a')
  expect(oldReport).toContain('Done')
  host.storeFailures.report = true
  host.followUp('a', 'Continue.')
  host.final.set('a', { text: 'Updated result' })
  const latestReport = await host.turn('a')
  expect(latestReport).toContain('Updated result')
  expect(host.storeWrites.length).toBe(2)
  expect(host.requests[1]?.sandbox).toBe('read-only')

  const restored = bridge(store)
  await restored.spawn('a', '[handback-request]')
  restored.rows.set('a', [row('assistant', latestReport), row('user', '[handback-request]')])
  expect(await restored.turn('a')).toBe(latestReport)
  expect(restored.requests.length).toBe(0)
})

test('storage failures that prevent restoring or recording the permission ceiling still surface', async () => {
  const restored = bridge()
  restored.storeFailures.read = true
  await restored.spawn('a', 'Continue.')
  expect(await restored.turn('a')).toContain('Cannot read store')
  expect(restored.requests.length).toBe(0)

  const first = bridge()
  first.storeFailures.metadata = true
  await first.spawn('a', '@agy sandbox=read-only\nSummarize.')
  expect(await first.turn('a')).toContain('Cannot write store')
})

test('TaskStop drops queued instructions and ignores late responses from the stopped runner', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  const hold = host.hold('a')
  const abort = new AbortController()
  const running = host.turn('a', abort.signal)
  await hold.ready
  await host.send('a', 'Discard this queued instruction.')
  const response = deferred()
  host.steer.set('a', async () => {
    await response.promise
    return { status: 409 }
  })
  const late = host.send('a', 'Discard this in-flight instruction.')
  await host.stop('a')
  abort.abort()
  hold.finish()
  await running
  response.resolve()
  expect(await late).toMatchObject({ isDelivered: false })
  host.followUp('a', 'New instruction.')
  await host.turn('a')
  expect(host.requests[1]?.input).toBe('New instruction.')
})

test('aborting the main turn leaves a background subagent running', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  const hold = host.hold('a')
  const running = host.turn('a')
  await hold.ready
  try {
    await host.stop()
  } finally {
    hold.finish()
  }
  expect(await running).toContain('Done')
  expect(host.requests.length).toBe(1)
})

for (const halt of [true, false]) {
  test(`a terminal failure reports queued instructions before resuming (halt=${halt})`, async () => {
    const host = bridge()
    const error = halt ? 'Rate limited' : 'Network retries exhausted'
    host.final.set('a', { status: 'failed', halt, error })
    await host.spawn('a', 'Summarize.')
    const hold = host.hold('a')
    const running = host.turn('a')
    await hold.ready
    await host.send('a', 'A queued follow-up.')
    hold.finish()
    const report = await running
    expect(report).toContain(error)
    expect(report).toContain('1 queued message(s)')
    expect(host.requests.length).toBe(1)
    host.final.delete('a')
    host.followUp('a', 'Resume the work.')
    expect(await host.turn('a')).toContain('Done')
    expect(host.requests[1]).toMatchObject({ sessionId: 'session-1', input: 'Resume the work.' })
  })
}

test('a backend question is sent to main with its summary and receives a matching answer in the same run', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.ask('a', 'q1', 'Which version? Answer with a choice field.', 'Choose a version')
  const chunks = await host.step('a')
  const tool = chunks.find(chunk => chunk.kind === 'tool')
  const input = JSON.parse(chunks.find(chunk => chunk.kind === 'input').json)
  expect(tool?.name).toBe('SendMessage')
  expect(input).toMatchObject({ to: 'main', summary: 'Choose a version' })
  expect(input.message).toContain('Reply to subagent a with SendMessage')
  expect(input.message).toContain('@bridge-answer q1')
  const sent = await host.send('a', '@bridge-answer q1\ninvalid JSON')
  expect(sent).toMatchObject({ isDelivered: false })
  expect(await host.send('a', '@bridge-answer other-id\n{"choice":"existing"}')).toMatchObject({ isDelivered: false })
  expect(await host.send('a', '@bridge-answer q1\n{"choice":"missing"}')).toEqual({
    isDelivered: false,
    reason: 'choice must be existing.',
  })
  let normalMessages = 0
  host.steer.set('a', async () => {
    normalMessages++
    return { status: 200 }
  })
  expect(await host.send('a', 'Keep the summary short.')).toEqual({ isDelivered: true })
  expect(normalMessages).toBe(1)
  expect(await host.send('a', '@bridge-answer q1\n{"choice":"existing"}')).toEqual({ isDelivered: true })
  expect(await host.send('a', '@bridge-answer q1\nnull')).toMatchObject({ isDelivered: false })
  host.toolResult('a', tool.id)
  expect(await host.turn('a')).toContain('Done')
  expect(host.answers).toEqual([{ questionId: 'q1', answer: { choice: 'existing' } }])
  expect(host.requests.length).toBe(1)
  expect(await host.send('a', '@bridge-answer q1\nnull')).toMatchObject({ isDelivered: false })
})

test('a running command yields to a question it needs answered before it can finish', async () => {
  const host = bridge()
  await host.spawn('a', 'Check settings.')
  host.ask('a', 'q1', 'Which settings?', 'Choose settings', true)

  const started = (await host.step('a')).find(chunk => chunk.kind === 'tool')
  expect(started?.name).toBe('Bash')
  expect(await host.mirroredWrite('a', started.id)).toMatchObject({ result: { stdout: expect.stringContaining('still running') } })

  const question = await host.step('a')
  expect(question.find(chunk => chunk.kind === 'tool')?.name).toBe('SendMessage')
  expect(JSON.parse(question.find(chunk => chunk.kind === 'input').json).summary).toBe('Choose settings')
  expect(await host.send('a', '@bridge-answer q1\n{"choice":"existing"}')).toEqual({ isDelivered: true })
  const completed = (await host.step('a')).find(chunk => chunk.kind === 'tool')
  expect(completed?.name).toBe('Bash')
  expect(await host.mirroredWrite('a', completed.id)).toMatchObject({ result: { stdout: 'Answered' } })
  expect(await host.turn('a')).toContain('Done')
})

test('a question whose SendMessage fails is declined so the helper can continue', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.ask('a', 'q2', 'Which version?', 'Choose a version')
  const chunks = await host.step('a')
  const id = chunks.find(chunk => chunk.kind === 'tool').id
  host.rows.set('a', [
    { ...row('assistant', ''), toolUses: [{ tool_use_id: id, tool: 'SendMessage', input: {} }] },
    { ...row('user', ''), toolResults: [{ tool_use_id: id, text: 'Could not deliver', isError: true }] },
  ])
  expect(await host.turn('a')).toContain('Done')
  expect(host.answers).toEqual([{ questionId: 'q2', answer: null }])
})

test('TaskStop makes a question answer stale without delivering it as a follow-up', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.ask('a', 'q3', 'Which version?', 'Choose a version')
  await host.step('a')
  await host.stop('a')
  expect(await host.send('a', '@bridge-answer q3\n{"choice":"existing"}')).toMatchObject({ isDelivered: false })
  expect(host.answers).toEqual([])
})

test('a native spawn uses one agent lookup and wakes steps already waiting for it', async () => {
  const host = bridge()
  await host.spawn('explore-1', 'Find files.', '/repo', 'default', undefined, 'Explore')
  const stepChunks = await host.step('explore-1', undefined, async function* () {
    yield { kind: 'text', index: 0, text: 'native-step' }
  })
  expect(stepChunks).toEqual([{ kind: 'text', index: 0, text: 'native-step' }])
  expect(await host.mirroredWrite('explore-1', 'toolu_native_1', 'explore-1')).toEqual({ native: true })
  expect(host.agentList.calls).toBe(1)
  expect(host.spawnClock.calls).toBe(0)

  const racing = bridge()
  racing.spawnClock.wait = deferred().promise
  const waitingStep = racing.step('explore-2', undefined, async function* () {
    yield { kind: 'text', index: 0, text: 'raced-native-step' }
  })
  await racing.spawnClock.entered.promise
  await racing.spawn('explore-2', 'Inspect.', '/repo', 'default', undefined, 'Plan')
  expect(await waitingStep).toEqual([{ kind: 'text', index: 0, text: 'raced-native-step' }])
  expect(racing.agentList.calls).toBe(2)
  expect(racing.spawnClock.calls).toBe(1)
})

test('a native spawn can settle while the first step is reading a stale agent list', async () => {
  const host = bridge()
  const listing = deferred()
  host.agentList.wait = listing.promise
  const step = host.step('explore', undefined, async function* () {
    yield { kind: 'text', index: 0, text: 'Native step' }
  })
  await host.agentList.entered.promise
  host.agentList.wait = undefined
  await host.spawn('explore', 'Inspect.', '/repo', 'default', undefined, 'Explore')
  listing.resolve()
  expect(await step).toMatchObject([{ text: 'Native step' }])
  expect(host.spawnClock.calls).toBe(0)
})

test('spawn routing uses the registered agent type after another hook rewrites it', async () => {
  const host = bridge()
  const listing = deferred()
  host.agentList.wait = listing.promise
  const spawning = host.spawn('a', 'Inspect.', '/repo', 'plan', undefined, 'Explore', 'cc-subagent-bridge:agy')
  await host.agentList.entered.promise
  const sent = host.send('a', 'Check docs too.')
  listing.resolve()
  await spawning
  expect(await sent).toEqual({ isDelivered: true })
  expect(await host.turn('a')).toContain('Done')
  expect(host.requests[0]).toMatchObject({ input: 'Inspect.\n\nCheck docs too.', sandbox: 'read-only' })

  await host.spawn('explore', 'Inspect.', '/repo', 'default', undefined, 'cc-subagent-bridge:agy', 'Explore')
  expect(await host.step('explore', undefined, async function* () {
    yield { kind: 'text', index: 0, text: 'Native step' }
  })).toMatchObject([{ text: 'Native step' }])
  expect(host.requests.length).toBe(1)
})

test('TaskStop during spawn registration leaves no active bridge queue', async () => {
  const host = bridge()
  const listing = deferred()
  host.agentList.wait = listing.promise
  const spawning = host.spawn('a', 'Inspect.')
  await host.agentList.entered.promise
  const stopping = host.stop('a')
  listing.resolve()
  await Promise.all([spawning, stopping])
  expect(await host.send('a', 'Resume through Claude.')).toEqual({ native: true })
  expect(host.requests).toEqual([])
})

test('session.send skips agent.list when no bridged agent is live while still handling @bridge-answer', async () => {
  const host = bridge()
  expect(await host.send('explore-1', 'Normal subagent message')).toEqual({ native: true })
  expect(host.agentList.calls).toBe(0)

  await host.spawn('a', 'Summarize.')
  await host.turn('a')
  const priorLookups = host.agentList.calls
  expect(await host.send('a', 'Follow-up after completion')).toEqual({ native: true })
  expect(host.agentList.calls).toBe(priorLookups)
  expect(await host.send('a', '@bridge-answer q1\n{}')).toMatchObject({ isDelivered: false })
})
