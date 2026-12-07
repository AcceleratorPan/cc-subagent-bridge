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

function bridge(store = new Map<string, unknown>(), rejectHistoryRange = false) {
  const handlers = new Map<string, (...args: any[]) => any>()
  register(((name: string, ...args: any[]) => {
    handlers.set(name, args.at(-1))
    return { catch() {} }
  }) as Parameters<typeof register>[0], {})

  const opened = new Map<string, ReturnType<typeof deferred>>()
  const finish = new Map<string, ReturnType<typeof deferred>>()
  const rows = new Map<string, Row[]>()
  const apiRows = new Map<string, ApiMessage[]>()
  const history: (number | undefined)[] = []
  const historyFailures = new Set<string>()
  const outboundCalls = new Set<string>()
  const toolResults: unknown[] = []
  const sessions = new Map<string, string>()
  const requests: Request[] = []
  const ack = new Map<string, boolean>()
  const steer = new Map<string, (body: { text: string }) => Promise<{ status: number; text?: string }>>()
  const final = new Map<string, Record<string, unknown>>()
  const failBeforeThread = new Set<string>()
  const storeWrites: unknown[] = []
  const storeFailures = { read: false, report: false, metadata: false }
  const steps = new Map<string, number>()
  const questions = new Map<string, { questionId: string; text: string; summary: string; answered: ReturnType<typeof deferred> }>()
  const answers: { questionId: string; answer: unknown }[] = []
  const host = (agent: string) => ({
    plugin: { name: 'cc-subagent-bridge', root: '.' },
    env: { get: async () => undefined },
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
        if (value.report ? storeFailures.report : storeFailures.metadata) throw new Error('Cannot write store')
        storeWrites.push(value)
        store.set(key, value)
      },
    },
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
      spawn({ input }: { input: string }) {
        const request: Request = JSON.parse(input)
        requests.push(request)
        const nameKey = JSON.stringify([request.cwd, request.name])
        const id = request.sessionId ?? (request.reuseName ? sessions.get(nameKey) : undefined) ?? `session-${requests.length}`
        const chunk = (event: object) => ({ stream: 'stdout', text: JSON.stringify(event) + '\n' })
        return (async function* () {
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
          if (outboundCalls.delete(agent)) {
            const message = chunk({ type: 'call', callId: 'backend-call', tool: 'send_message', arguments: { message: 'Progress.' } })
            const files = ['one', 'two'].map(path => ({ path, kind: 'add', diff: 'Edited', movePath: null }))
            yield { ...message, text: message.text + chunk({ type: 'patch', status: 'completed', changes: files }).text }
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
            const { questionId, text, summary, answered } = question
            yield chunk({ type: 'question', questionId, text, summary })
            await answered.promise
          }
          await finish.get(agent)?.promise
          yield chunk({ type: 'final', status: 'completed', text: 'Done', ...final.get(agent) })
        })()
      },
    },
  }) as unknown as $

  const step = async (agent: string, signal = new AbortController().signal) => {
    const next = Object.assign(() => {}, { signal })
    const chunks = []
    for await (const chunk of handlers.get('turn.step')!(host(agent), { agentId: agent, turnId: agent, index: 0 }, next)) chunks.push(chunk)
    return chunks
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
    steer,
    final,
    failBeforeThread,
    sessions,
    answers,
    step,
    ask(agent: string, questionId: string, text: string, summary: string) {
      questions.set(agent, { questionId, text, summary, answered: deferred() })
    },
    toolResult(agent: string, toolUseId: string, isError?: true) {
      rows.set(agent, [
        {
          ...row('assistant', ''),
          toolUses: [{ tool_use_id: toolUseId, tool: 'SendMessage', input: {}, text: 'Delivery result', isError }],
        },
      ])
    },
    async spawn(agent: string, prompt: string, cwd = '/repo') {
      rows.set(agent, [row('user', prompt)])
      await handlers.get('agent.spawn')!(host(agent), {
        subagentType: 'cc-subagent-bridge:agy', description: agent, permissionMode: 'default', cwd,
      }, async () => ({ agentId: agent }))
    },
    hold(agent: string) {
      const ready = deferred()
      const done = deferred()
      opened.set(agent, ready)
      finish.set(agent, done)
      return { ready: ready.promise, finish: done.resolve }
    },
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
    mirroredWrite(agent: string, tool_use_id: string) {
      const next = Object.assign(() => ({ native: true }), { signal: new AbortController().signal })
      return handlers.get('tool.call')!(host(agent), { tool_use_id }, next)
    },
    stop(agent: string) {
      return handlers.get('turn.complete')!(host(agent), { agentId: agent, turnId: agent, isAborted: true }, () => {})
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
  host.outboundCalls.add('a')
  const chunks = await host.step('a')
  const tools = chunks.filter(chunk => chunk.kind === 'tool')
  expect(tools.map(tool => tool.name)).toEqual(['SendMessage', 'Write', 'Write'])
  host.rows.set('a', tools.flatMap(({ id, name }) => [
    { ...row('assistant', ''), toolUses: [{ tool_use_id: id, tool: name, input: {}, text: 'Delivered' }] },
    { ...row('user', ''), toolResults: [{ tool_use_id: id, text: 'Delivered' }] },
  ]))
  expect(await host.turn('a')).toContain('Done')
  expect(host.toolResults).toEqual([{ callId: 'backend-call', text: 'Delivered', isError: false }])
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

test('unchanged continuation metadata and reports are written once and replayed without transcript history', async () => {
  const store = new Map<string, unknown>()
  const first = bridge(store)
  await first.spawn('a', '@agy sandbox=read-only\nSummarize.')
  const report = await first.turn('a')
  expect(first.storeWrites.length).toBe(2)

  const restored = bridge(store)
  await restored.spawn('a', 'Continue.')
  expect(await restored.turn('a')).toBe(report)
  expect(restored.storeWrites.length).toBe(0)
  expect(restored.requests[0]?.sandbox).toBe('read-only')

  const replay = bridge(store)
  await replay.spawn('a', '[handback-request]')
  expect(await replay.turn('a')).toBe(report)
  expect(replay.requests.length).toBe(0)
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

test('a halted turn drops queued instructions without launching another helper', async () => {
  const host = bridge()
  host.final.set('a', { status: 'failed', halt: true, error: 'Rate limited' })
  await host.spawn('a', 'Summarize.')
  const hold = host.hold('a')
  const running = host.turn('a')
  await hold.ready
  await host.send('a', 'A queued follow-up.')
  hold.finish()
  expect(await running).toContain('1 queued message(s)')
  expect(host.requests.length).toBe(1)
})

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

test('a question whose SendMessage fails is declined so the helper can continue', async () => {
  const host = bridge()
  await host.spawn('a', 'Summarize.')
  host.ask('a', 'q2', 'Which version?', 'Choose a version')
  const chunks = await host.step('a')
  host.toolResult('a', chunks.find(chunk => chunk.kind === 'tool').id, true)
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
