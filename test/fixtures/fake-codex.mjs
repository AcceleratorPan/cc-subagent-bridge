#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

if (!process.argv.includes('app-server')) {
  process.stderr.write('fake-codex: expected app-server subcommand\n')
  process.exit(2)
}

const STATE_FILE = process.env.FAKE_CODEX_STATE || path.join(os.tmpdir(), 'cc-subagent-bridge-fake-codex.json')
const startupSteer = process.env.FAKE_CODEX_STARTUP_STEER

function normCwd(cwd) {
  try {
    return fs.realpathSync(cwd)
  } catch {
    return cwd
  }
}

function loadState() {
  try {
    return JSON.parse(fs.readFileSync(STATE_FILE, 'utf8'))
  } catch {
    return { seq: 0, threads: [] }
  }
}

function saveState(state) {
  fs.mkdirSync(path.dirname(STATE_FILE), { recursive: true })
  const tmp = `${STATE_FILE}.${process.pid}.tmp`
  fs.writeFileSync(tmp, JSON.stringify(state, null, 2))
  fs.renameSync(tmp, STATE_FILE)
}

function send(obj) {
  process.stdout.write(JSON.stringify(obj) + '\n')
}

function respond(id, result) {
  send({ id, result })
}

function notify(method, params) {
  send({ method, params })
}

let activeTurn = null
let turnSeq = 0

function clearActiveTurn() {
  if (!activeTurn) return
  for (const t of activeTurn.timers) clearTimeout(t)
  activeTurn = null
}

function startTurn(params) {
  clearActiveTurn()
  const threadId = params.threadId
  const turnId = `turn_${++turnSeq}`
  const text = (params.input ?? []).map(p => p.text ?? '').join('\n')
  const firstLine = text.split('\n').find(Boolean)?.slice(0, 80) ?? ''
  const state = loadState()
  const thread = state.threads.find(t => t.id === threadId)
  const cwd = thread?.cwd ?? process.cwd()
  if (thread) {
    thread.updatedAt = Math.floor(Date.now() / 1000)
    saveState(state)
  }

  const turn = { threadId, turnId, steered: [], timers: [], interrupted: false, finishSlow: null }
  activeTurn = turn
  if (startupSteer) return { turn: { id: turnId } }

  const finishTurn = (cmdId, cmdLine, cmdOut, exitCode, cmdStatus, durationMs) => {
    if (turn.interrupted) return
    notify('item/completed', {
      threadId,
      item: {
        type: 'commandExecution',
        id: cmdId,
        command: cmdLine,
        aggregatedOutput: cmdOut,
        exitCode,
        status: cmdStatus,
        durationMs,
      },
    })
    const t1 = setTimeout(() => {
      if (turn.interrupted) return
      notify('item/completed', {
        threadId,
        item: {
          type: 'fileChange',
          id: `patch_${turnSeq}`,
          status: 'completed',
          changes: [
            {
              path: path.join(cwd, 'fake-demo.txt'),
              kind: { type: 'update' },
              diff: '@@ -1,3 +1,3 @@\n line1\n-old\n+new\n line3\n',
            },
          ],
        },
      })
    }, 30)
    const t2 = setTimeout(() => {
      if (turn.interrupted) return
      notify('thread/tokenUsage/updated', {
        threadId,
        turnId,
        tokenUsage: {
          total: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 80, reasoningOutputTokens: 10 },
          last: { inputTokens: 1200, cachedInputTokens: 200, outputTokens: 80, reasoningOutputTokens: 10 },
        },
      })
      const steeredSuffix = turn.steered.length ? ` Steered: ${turn.steered.join(' | ')}` : ''
      notify('item/completed', {
        threadId,
        item: {
          type: 'agentMessage',
          id: `msg_${turnSeq}`,
          text: `Fake codex completed turn.${steeredSuffix} Input: ${firstLine}`,
        },
      })
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', error: null } })
      activeTurn = null
    }, 60)
    turn.timers.push(t1, t2)
  }

  const questionsScenario = process.env.FAKE_CODEX_QUESTIONS
  if (questionsScenario && questionsScenario !== 'off') {
    const liveCommand = process.env.FAKE_CODEX_LIVE_QUESTION &&
      { type: 'commandExecution', id: 'waiting-command', command: 'echo awaiting-answer' }
    if (liveCommand) {
      turn.timers.push(setTimeout(() => notify('item/started', { threadId, startedAtMs: Date.now(), item: liveCommand }), 5))
    }
    const ask = (id, questions) => send({
      id,
      method: 'item/tool/requestUserInput',
      params: { threadId, turnId, itemId: id, isBlocking: true, questions },
    })
    const question = { id: 'detail', header: 'Detail', question: 'What should the report mention?' }
    const replies = new Map()
    turn.onQuestionReply = (id, result) => {
      replies.set(id, result)
      if (!replies.has('q-1') || (questionsScenario === 'answers' && !replies.has('q-2'))) return
      if (liveCommand) notify('item/completed', { threadId, item: { ...liveCommand, status: 'completed', exitCode: 0, aggregatedOutput: 'Answered' } })
      notify('item/completed', {
        threadId,
        item: { type: 'agentMessage', id: `msg_${turnId}`, text: JSON.stringify(Object.fromEntries(replies)) },
      })
      notify('turn/completed', { threadId, turn: { id: turnId, status: 'completed', error: null } })
      clearActiveTurn()
    }
    turn.timers.push(setTimeout(() => {
      if (questionsScenario === 'resolve') {
        ask('q-expired', [question])
        notify('serverRequest/resolved', { threadId, requestId: 'q-expired' })
        ask('q-1', [{ ...question, question: 'Can you continue?' }])
      } else if (questionsScenario === 'secret') {
        ask('q-1', [{ ...question, isSecret: true }])
      } else {
        ask('q-1', [
          {
            id: 'format', header: 'Format', question: 'Which report format?',
            options: [{ label: 'Markdown', description: 'A Markdown report' }, { label: 'Text', description: 'A plain text report' }],
          },
          question,
        ])
        ask('q-2', [{
          id: 'sections', header: 'Sections', question: 'Which sections should it include?', isOther: true,
          options: [{ label: 'Results', description: 'Only findings' }],
        }])
      }
    }, 20))
  } else if (thread?.path) {
    const startCommand = (id, command, startedAtMs = Date.now()) => notify('item/started', {
      threadId, startedAtMs, item: { type: 'commandExecution', id, command },
    })
    const endCommand = (id, command, aggregatedOutput) => notify('item/completed', {
      threadId, item: { type: 'commandExecution', id, command, aggregatedOutput, exitCode: 0, status: 'completed' },
    })
    turn.timers.push(setTimeout(() => {
      const startedAtMs = Date.now()
      const repeat = 'echo repeat'
      const commands = ['echo live', repeat, repeat, 'echo missing']
      const results = ['live', 'first', 'second', 'missing']
      startCommand('native-prior', commands[3], startedAtMs - 10)
      endCommand('native-prior', commands[3], 'before the script\n')
      const write = (payload, at) => fs.appendFileSync(thread.path, JSON.stringify({ timestamp: new Date(at).toISOString(), type: 'response_item', payload }) + '\n')
      write({
        type: 'custom_tool_call', call_id: 'script', name: 'exec',
        input: commands.map(cmd => `await exec_command(${JSON.stringify({ cmd })})`).join('\n'),
      }, startedAtMs)
      startCommand('native-early', commands[0], startedAtMs)
      endCommand('native-early', commands[0], 'live\n')
      write({
        type: 'custom_tool_call_output', call_id: 'script',
        output: commands.map((command, i) => ({ text: JSON.stringify({ command, output: results[i], exit_code: 0 }) })),
      }, startedAtMs + 1)
      write({ type: 'custom_tool_call', call_id: 'script-failure', name: 'exec', input: 'await exec_command({cmd: "echo failed"})' }, startedAtMs + 1)
      write({ type: 'custom_tool_call_output', call_id: 'script-failure',
        output: [{ text: 'Script failed\nWall time 0.0 seconds\nOutput:\n' }, { text: 'Script error: stopped' }],
      }, startedAtMs + 2)
      write({ type: 'custom_tool_call', call_id: 'script-settled', name: 'exec',
        input: 'text(await Promise.allSettled([tools.exec_command({cmd:"touch ro"}),tools.exec_command({cmd:"ls"})]))' }, startedAtMs + 2)
      write({ type: 'custom_tool_call_output', call_id: 'script-settled', output: [
        { text: 'Script completed\nWall time 0.1 seconds\nOutput:\n' },
        { text: JSON.stringify([
          { status: 'fulfilled', value: { chunk_id: 'a', exit_code: 1, output: 'touch: cannot touch \'ro\': Read-only file system\n' } },
          { status: 'fulfilled', value: { chunk_id: 'b', exit_code: 0, output: 'cli.py\n' } },
        ]) },
      ] }, startedAtMs + 3)
      const reportLaterRun = () => {
        startCommand('native-before-poll', commands[3])
        endCommand('native-before-poll', commands[3], 'missing\n')
      }
      turn.timers.push(setTimeout(reportLaterRun, 20))
      turn.finishSlow = () => {
        startCommand('native-late', repeat, startedAtMs)
        endCommand('native-late', repeat, 'first\n')
        startCommand('native-separate', repeat)
        finishTurn('native-separate', repeat, 'second\n', 0, 'completed', 1)
      }
    }, 20))
  } else if (process.env.FAKE_CODEX_CONNECTION === 'close-stdout') {
    setTimeout(() => process.stdout.end('\n'), 20)
  } else if (process.env.FAKE_CODEX_CONNECTION === 'final-stderr') {
    setImmediate(() => process.stdout.end('\n', () => {
      setTimeout(() => process.stderr.write('Final backend diagnostic\n', () => process.exit(17)), 10)
    }))
  } else if (process.env.FAKE_CODEX_CONNECTION === 'close-stdin') {
    fs.closeSync(0)
  } else if (process.env.FAKE_CODEX_CONNECTION === 'reconnecting') {
    setTimeout(() => {
      notify('error', { threadId, turnId, willRetry: true, error: { message: 'Connection reset' } })
      turn.finishSlow = () => finishTurn('reconnected', 'echo reconnected', 'reconnected\n', 0, 'completed', 1)
    }, 20)
  } else if (text.includes('WAIT_FOR_INTERRUPT')) {
    const cmdId = `cmd_wait_${turnSeq}`
    const cmdLine = "/bin/zsh -lc 'sleep 30'"
    const t0 = setTimeout(() => {
      notify('item/started', {
        threadId,
        item: { type: 'commandExecution', id: cmdId, command: cmdLine },
      })
    }, 20)
    const tEnd = setTimeout(() => {
      finishTurn(cmdId, cmdLine, '', 0, 'completed', 30000)
    }, 30_000)
    turn.waitCmd = { cmdId, cmdLine }
    turn.timers.push(t0, tEnd)
  } else if (text.includes('SLOW_TURN')) {
    const cmdId = `cmd_slow_${turnSeq}`
    const cmdLine = "/bin/zsh -lc 'echo slow-start'"
    const t0 = setTimeout(() => {
      notify('item/started', {
        threadId,
        item: { type: 'commandExecution', id: cmdId, command: cmdLine },
      })
    }, 20)
    let finished = false
    const completeSlow = () => {
      if (finished || turn.interrupted) return
      finished = true
      finishTurn(cmdId, cmdLine, 'slow-start\n', 0, 'completed', 1000)
    }
    const tEnd = setTimeout(completeSlow, 8000)
    turn.finishSlow = () => {
      clearTimeout(tEnd)
      const tSteered = setTimeout(completeSlow, 400)
      turn.timers.push(tSteered)
    }
    turn.timers.push(t0, tEnd)
  } else {
    const cmdId = `cmd_fast_${turnSeq}`
    const cmdLine = "/bin/zsh -lc 'echo fake-codex-ok'"
    const t0 = setTimeout(() => {
      notify('item/started', {
        threadId,
        item: { type: 'commandExecution', id: cmdId, command: cmdLine },
      })
    }, 20)
    const tEnd = setTimeout(() => {
      finishTurn(cmdId, cmdLine, 'fake-codex-ok\n', 0, 'completed', 12)
    }, 60)
    turn.timers.push(t0, tEnd)
  }

  return { turn: { id: turnId } }
}

function startupMarker(turn, text) {
  notify('item/completed', { threadId: turn.threadId, item: { type: 'agentMessage', phase: 'commentary', text } })
}

function finishStartupTurn(turn, status = 'completed') {
  notify('item/completed', {
    threadId: turn.threadId,
    item: { type: 'agentMessage', text: `Original result: ${turn.steered.join(',')}` },
  })
  notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.turnId, status, error: null } })
  clearActiveTurn()
}

createInterface({ input: process.stdin }).on('line', line => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  const { id, method, params = {} } = msg
  if (id === undefined) return
  if (method === undefined) {
    activeTurn?.onQuestionReply?.(id, msg.result)
    return
  }
  const questionsScenario = process.env.FAKE_CODEX_QUESTIONS
  if (questionsScenario && (method === 'thread/start' || method === 'thread/resume')) {
    const canAsk = params.config?.['features.default_mode_request_user_input'] === true
    if (canAsk !== (questionsScenario !== 'off')) {
      send({ id, error: { code: -32602, message: 'Unexpected default-mode question feature configuration' } })
      return
    }
  }

  switch (method) {
    case 'initialize':
      respond(id, { codexHome: process.env.FAKE_CODEX_HOME || null })
      break
    case 'config/read':
      respond(id, {
        config: {
          model: 'fake-codex-1',
          model_reasoning_effort: 'high',
          service_tier: 'default',
          sandbox_mode: 'workspace-write',
          approval_policy: 'never',
          approvals_reviewer: 'user',
        },
      })
      break
    case 'thread/start': {
      const state = loadState()
      const n = ++state.seq
      const threadId = `01900000-0000-7000-8000-${String(n).padStart(12, '0')}`
      const cwd = normCwd(params.cwd || process.cwd())
      const model = params.model || 'fake-codex-1'
      const rollout = process.env.FAKE_CODEX_ROLLOUT || null
      state.threads.push({
        id: threadId,
        name: null,
        cwd,
        model,
        updatedAt: Math.floor(Date.now() / 1000),
        path: rollout,
      })
      saveState(state)
      respond(id, {
        thread: { id: threadId, name: null, path: rollout },
        model,
        reasoningEffort: 'high',
        serviceTier: params.serviceTier || 'default',
        sandbox: { type: params.sandbox || 'workspace-write' },
        approvalPolicy: params.approvalPolicy || 'never',
        approvalsReviewer: params.approvalsReviewer || 'user',
      })
      break
    }
    case 'thread/name/set': {
      if (process.env.FAKE_CODEX_CONNECTION === 'hang-naming') {
        notify('error', { error: { message: 'Naming pending' } })
        break
      }
      const state = loadState()
      const t = state.threads.find(x => x.id === params.threadId)
      if (t) {
        t.name = params.name
        t.updatedAt = Math.floor(Date.now() / 1000)
        saveState(state)
      }
      respond(id, {})
      break
    }
    case 'thread/list': {
      const state = loadState()
      const cwd = params.cwd ? normCwd(params.cwd) : undefined
      const term = params.searchTerm || ''
      const matches = state.threads
        .filter(t => (!cwd || t.cwd === cwd) && (!term || (t.name && t.name.includes(term))))
        .sort((a, b) => b.updatedAt - a.updatedAt)
      const offset = Number(params.cursor || 0)
      const end = offset + (params.limit || 50)
      respond(id, { data: matches.slice(offset, end), nextCursor: end < matches.length ? String(end) : null })
      break
    }
    case 'thread/resume': {
      const state = loadState()
      const t = state.threads.find(x => x.id === params.threadId)
      const model = params.model || t?.model || 'fake-codex-1'
      respond(id, {
        thread: { id: params.threadId, name: t?.name ?? null, path: null },
        model,
        reasoningEffort: 'high',
        serviceTier: params.serviceTier || 'default',
        sandbox: { type: params.sandbox || 'workspace-write' },
        approvalPolicy: params.approvalPolicy || 'never',
        approvalsReviewer: params.approvalsReviewer || 'user',
      })
      notify('thread/tokenUsage/updated', {
        threadId: params.threadId,
        turnId: 'previous-turn',
        tokenUsage: { last: { inputTokens: 9999 }, total: { inputTokens: 9999 } },
      })
      break
    }
    case 'turn/start': {
      const started = startTurn(params)
      if (!startupSteer) {
        respond(id, started)
        break
      }
      const turn = activeTurn
      startupMarker(turn, 'turn/start pending')
      turn.timers.push(setTimeout(() => {
        notify('turn/started', { threadId: turn.threadId, turn: started.turn })
        startupMarker(turn, 'turn/started sent')
      }, 150))
      turn.timers.push(setTimeout(() => {
        if (startupSteer === 'start-rejected') {
          clearActiveTurn()
          send({ id, error: { code: -32602, message: 'Turn startup rejected' } })
          return
        }
        if (startupSteer === 'early-end') finishStartupTurn(turn)
        if (startupSteer === 'remote-stop') finishStartupTurn(turn, 'interrupted')
        respond(id, started)
      }, 300))
      break
    }
    case 'turn/steer': {
      const text = (params.input ?? []).map(p => p.text ?? '').join('\n')
      if (startupSteer && activeTurn) {
        const turn = activeTurn
        startupMarker(turn, `turn/steer pending ${text}`)
        turn.timers.push(setTimeout(() => {
          if (startupSteer === 'ordered') {
            turn.steered.push(text)
            respond(id, {})
            if (text === 'C') finishStartupTurn(turn)
          } else {
            finishStartupTurn(turn)
            if (startupSteer === 'rejected') send({ id, error: { code: -32603, message: 'no active turn to steer' } })
          }
        }, 150))
        break
      }
      if (activeTurn) {
        activeTurn.steered.push(text)
        notify('item/completed', {
          threadId: activeTurn.threadId,
          item: { type: 'agentMessage', id: `steer_${Date.now()}`, phase: 'commentary', text: `Ack steer: ${text}` },
        })
        activeTurn.finishSlow?.()
      }
      respond(id, {})
      break
    }
    case 'turn/interrupt': {
      if (activeTurn) {
        const turn = activeTurn
        turn.interrupted = true
        clearActiveTurn()
        if (turn.waitCmd) {
          notify('item/completed', {
            threadId: turn.threadId,
            item: {
              type: 'commandExecution',
              id: turn.waitCmd.cmdId,
              command: turn.waitCmd.cmdLine,
              aggregatedOutput: '',
              exitCode: null,
              status: 'failed',
              durationMs: 100,
            },
          })
        }
        const complete = () => notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.turnId, status: 'interrupted', error: null } })
        if (turn.onQuestionReply) setTimeout(complete, 50)
        else complete()
      }
      respond(id, {})
      break
    }
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})

if (process.env.FAKE_CODEX_STUBBORN_PID) {
  fs.writeFileSync(process.env.FAKE_CODEX_STUBBORN_PID, String(process.pid))
  process.on('SIGTERM', () => {})
  setInterval(() => {}, 1000)
} else {
  process.stdin.on('end', () => process.exit(0))
}
