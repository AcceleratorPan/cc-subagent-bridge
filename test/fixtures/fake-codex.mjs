#!/usr/bin/env node
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

if (!process.argv.includes('app-server')) {
  process.stderr.write('fake-codex: expected app-server subcommand\n')
  process.exit(2)
}

const STATE_FILE = process.env.FAKE_CODEX_STATE || path.join(os.tmpdir(), 'cc-codex-bridge-fake-codex.json')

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

  if (text.includes('WAIT_FOR_INTERRUPT')) {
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

  switch (method) {
    case 'initialize':
      respond(id, { codexHome: null })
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
      state.threads.push({
        id: threadId,
        name: null,
        cwd,
        model,
        updatedAt: Math.floor(Date.now() / 1000),
        path: null,
      })
      saveState(state)
      respond(id, {
        thread: { id: threadId, name: null, path: null },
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
      const data = state.threads
        .filter(t => (!cwd || t.cwd === cwd) && (!term || (t.name && t.name.includes(term))))
        .sort((a, b) => b.updatedAt - a.updatedAt)
        .slice(0, params.limit || 50)
      respond(id, { data })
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
      break
    }
    case 'turn/start':
      respond(id, startTurn(params))
      break
    case 'turn/steer': {
      const text = (params.input ?? []).map(p => p.text ?? '').join('\n')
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
        notify('turn/completed', { threadId: turn.threadId, turn: { id: turn.turnId, status: 'interrupted', error: null } })
      }
      respond(id, {})
      break
    }
    default:
      send({ id, error: { code: -32601, message: `Method not found: ${method}` } })
  }
})

process.stdin.on('end', () => process.exit(0))
