import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'

const HELPER = path.resolve(import.meta.dirname, '../bin/codex-agent.mjs')
const FAKE_CODEX = path.resolve(import.meta.dirname, 'fixtures/fake-codex.mjs')

function runCodexHelper(req, envExtra = {}, timeoutMs = 5000, onEvent) {
  return new Promise((resolve, reject) => {
    const started = Date.now()
    const child = spawn(process.execPath, [HELPER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ...envExtra },
    })
    let stderr = ''
    const events = []
    const checks = []
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL') } catch {}
      reject(new Error(`codex-agent.mjs timed out after ${timeoutMs}ms`))
    }, timeoutMs)
    createInterface({ input: child.stdout }).on('line', line => {
      if (!line.trim()) return
      try {
        const event = JSON.parse(line)
        events.push(event)
        if (onEvent) checks.push(Promise.resolve().then(() => onEvent(event, child)).catch(err => {
          child.kill('SIGTERM')
          reject(err)
        }))
      } catch (err) {
        child.kill('SIGTERM')
        reject(err)
      }
    })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', err => {
      clearTimeout(timer)
      reject(err)
    })
    child.on('close', async (code, signal) => {
      clearTimeout(timer)
      await Promise.all(checks)
      resolve({ code, signal, durationMs: Date.now() - started, events, stderr })
    })
    child.stdin.end(JSON.stringify(req))
  })
}

function postSocket(socketPath, route, body, splitText) {
  return new Promise((resolve, reject) => {
    const req = http.request({ socketPath, path: route, method: 'POST' }, res => {
      res.resume()
      res.once('end', () => resolve(res.statusCode))
    })
    req.once('error', reject)
    const payload = Buffer.from(JSON.stringify(body))
    if (!splitText) return req.end(payload)
    const splitAt = payload.indexOf(splitText) + 1
    req.write(payload.subarray(0, splitAt))
    setTimeout(() => req.end(payload.subarray(splitAt)), 10)
  })
}

async function runQuestionScenario(scenario, onQuestion, resume = false) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-question-'))
  const controlSocket = path.join(cwd, 's', 'ctl.sock')
  const questions = []
  try {
    const request = { op: 'run', cwd, codexPath: FAKE_CODEX, input: 'Report.' }
    const env = { FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_QUESTIONS: 'off' }
    if (resume) {
      const initial = await runCodexHelper(request, env)
      assert.equal(initial.code, 0)
      request.threadId = initial.events.find(event => event.type === 'thread').threadId
    }
    return await runCodexHelper({ ...request, controlSocket, claudeTools: true }, { ...env, FAKE_CODEX_QUESTIONS: scenario }, 5000, event => {
      if (event.type !== 'question') return
      questions.push(event)
      return onQuestion?.(questions, (route, body, splitText) => postSocket(controlSocket, route, body, splitText), controlSocket)
    })
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true })
  }
}

describe('codex-agent helper integration', () => {
  it('keeps a reconnecting turn steerable and reports a lost app-server transport promptly', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-connection-'))
    const controlSocket = path.join(cwd, 's', 'ctl.sock')
    const pidFile = path.join(cwd, 'pid')
    const request = { op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Check connection.' }
    const env = { FAKE_CODEX_STATE: path.join(cwd, 'state.json') }
    let partial
    try {
      const restored = await runCodexHelper(request, { ...env, FAKE_CODEX_CONNECTION: 'reconnecting' }, 3000, async event => {
        if (event.type === 'note' && event.text.includes('reconnecting')) {
          assert.equal(fs.statSync(path.dirname(controlSocket)).mode & 0o777, 0o700)
          assert.equal(fs.statSync(controlSocket).mode & 0o777, 0o600)
          partial = http.request({ socketPath: controlSocket, path: '/steer', method: 'POST', headers: { 'content-length': 128 } })
          partial.on('error', () => {})
          await new Promise(resolve => partial.write('{', resolve))
          assert.equal(await postSocket(controlSocket, '/steer', { text: 'Still here' }), 200)
        }
      })
      assert.equal(restored.code, 0)
      assert.equal(restored.events.filter(event => event.type === 'turn').length, 1)
      assert.match(restored.events.find(event => event.type === 'final').text, /Steered: Still here/)

      const lost = await runCodexHelper(request, { ...env, FAKE_CODEX_CONNECTION: 'close-stdout', FAKE_CODEX_STUBBORN_PID: pidFile }, 3000)
      assert.equal(lost.code, 1)
      assert.match(lost.events.find(event => event.type === 'error').message, /closed stdout unexpectedly/)
      assert.equal(fs.existsSync(path.dirname(controlSocket)), false)
      assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' })
    } finally {
      partial?.destroy()
      if (fs.existsSync(pidFile)) {
        try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch {}
      }
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('leaves an existing control directory alone on startup failure', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-control-'))
    try {
      const controlSocket = path.join(cwd, 'ctl.sock')
      const result = await runCodexHelper({ op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Check startup.' })
      assert.equal(result.code, 1)
      assert.match(result.events.find(event => event.type === 'error')?.message, /EEXIST/)
      assert.equal(result.events.some(event => event.type === 'ready'), false)
      assert.equal(fs.existsSync(cwd), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('reports the final exit diagnostic and settles a write to a closed app-server stdin', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-pipes-'))
    const controlSocket = path.join(cwd, 's', 'ctl.sock')
    const pidFile = path.join(cwd, 'pid')
    const request = { op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Check pipes.' }
    const env = { FAKE_CODEX_STATE: path.join(cwd, 'state.json') }
    try {
      const ended = await runCodexHelper(request, { ...env, FAKE_CODEX_CONNECTION: 'final-stderr' })
      assert.equal(ended.code, 1)
      assert.match(ended.events.find(event => event.type === 'error').message, /exited \(17\): Final backend diagnostic/)

      const lost = await runCodexHelper(request, { ...env, FAKE_CODEX_CONNECTION: 'close-stdin', FAKE_CODEX_STUBBORN_PID: pidFile }, 3000, async event => {
        if (event.type === 'turn') {
          assert.equal(await postSocket(controlSocket, '/steer', { text: 'Closed pipe' }), 500)
        }
      })
      assert.equal(lost.code, 1)
      assert.match(lost.events.find(event => event.type === 'error').message, /stdin write failed|stdin is not writable/)
      assert.throws(() => process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 0), { code: 'ESRCH' })
    } finally {
      if (fs.existsSync(pidFile)) {
        try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch {}
      }
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  for (const scenario of ['ordered', 'early-end', 'rejected', 'unknown', 'start-rejected', 'remote-stop']) {
    it(`settles the startup steer FIFO when the turn is ${scenario}`, async () => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-steer-fifo-'))
      const controlSocket = path.join(cwd, 's', 'ctl.sock')
      const request = { op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Original task.' }
      const env = { FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_STARTUP_STEER: scenario }
      const markers = { 'turn/start pending': 'A', 'turn/started sent': 'B', 'turn/steer pending A': 'C' }
      const submitted = []
      try {
        const result = await runCodexHelper(request, env, 3000, async event => {
          const text = event.type === 'message' && markers[event.text]
          if (!text) return
          assert.equal(await postSocket(controlSocket, '/steer', { text }), 202)
          submitted.push(text)
        })
        const startupRejected = scenario === 'start-rejected'
        assert.equal(result.code, startupRejected ? 1 : 0)
        assert.deepEqual(submitted, startupRejected || scenario === 'early-end' || scenario === 'remote-stop' ? ['A', 'B'] : ['A', 'B', 'C'])
        if (startupRejected) {
          assert.match(result.events.find(event => event.type === 'error').message, /not submitted: 2/)
          return
        }
        const final = result.events.find(event => event.type === 'final')
        if (scenario === 'remote-stop') {
          assert.equal(final.status, 'interrupted')
          assert.match(final.text, /not submitted: 2/)
          assert.equal(final.deferredSteers, undefined)
          return
        }
        assert.equal(final.status, 'completed')
        assert.equal(final.text.split('\n')[0], scenario === 'ordered' ? 'Original result: A,B,C' : 'Original result: ')
        const confirmed = result.events.filter(event => event.type === 'steered').map(event => event.text)
        assert.deepEqual(confirmed, scenario === 'ordered' ? ['A', 'B', 'C'] : [])
        if (scenario === 'ordered') assert.equal(final.deferredSteers, undefined)
        if (scenario === 'early-end') assert.deepEqual(final.deferredSteers, ['A', 'B'])
        if (scenario === 'rejected') assert.deepEqual(final.deferredSteers, ['A', 'B', 'C'])
        if (scenario === 'unknown') {
          assert.deepEqual(final.deferredSteers, ['B', 'C'])
          assert.match(final.text, /unknown submission result: 1/)
        }
      } finally {
        fs.rmSync(cwd, { recursive: true, force: true })
      }
    })
  }

  it('fails fast with ENOENT (no startup race hang) when codexPath does not exist', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-enoent-'))
    const socketPath = path.join(tmp, 's', 'ctrl.sock')
    try {
      for (const op of ['run', 'list', 'config', 'status']) {
        const res = await runCodexHelper({
          op,
          codexPath: '/nonexistent/codex-bin',
          cwd: tmp,
          ...(op === 'run' ? { controlSocket: socketPath, input: 'hi' } : {}),
        })
        assert.equal(res.code, 1, `expected exit code 1 for op=${op}`)
        assert.ok(res.durationMs < 3000, `expected fast fail (<3000ms) for op=${op}, took ${res.durationMs}ms`)
        const errEv = res.events.find(e => e.type === 'error')
        assert.match(String(errEv?.message || ''), /ENOENT/, `expected ENOENT error for op=${op}`)
      }
      assert.equal(fs.existsSync(socketPath), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('completes op run cleanly against fake-codex', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-run-'))
    const stateFile = path.join(tmp, 'fake-codex-state.json')
    try {
      const res = await runCodexHelper(
        {
          op: 'run',
          codexPath: FAKE_CODEX,
          cwd: tmp,
          sandbox: 'workspace-write',
          approvalPolicy: 'never',
          input: 'Say hi.',
        },
        { FAKE_CODEX_STATE: stateFile, FAKE_CODEX_QUESTIONS: 'off' },
        10_000,
      )
      assert.equal(res.code, 0)
      assert.equal(res.events[0]?.type, 'ready')
      const thread = res.events.find(e => e.type === 'thread')
      const fin = res.events.find(e => e.type === 'final')
      assert.ok(thread?.threadId)
      assert.equal(fin?.status, 'completed')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('pages exact names within the cwd and uses the global name index for a fresh turn', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-name-'))
    const cwd = fs.realpathSync(tmp)
    const name = 'claude-subagent-audit'
    const env = { FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_HOME: cwd }
    const collision = (id, suffix, updatedAt, directory = cwd) => ({ id, name: name + suffix, updatedAt, cwd: directory })
    try {
      fs.writeFileSync(env.FAKE_CODEX_STATE, JSON.stringify({
        seq: 60,
        threads: [collision('correct', '', 1), collision('outside', '', 100, path.dirname(cwd)),
          ...Array.from({ length: 50 }, (_, i) => collision(`similar-${i}`, `-${i + 2}`, i + 2))],
      }))
      const index = [
        { id: 'pending', thread_name: `${name}-52` },
        { id: 'renamed', thread_name: `${name}-53` },
        { id: 'renamed', thread_name: 'different-name' },
      ]
      fs.writeFileSync(path.join(cwd, 'session_index.jsonl'), index.map(entry => JSON.stringify(entry)).join('\n') + '\n')
      const request = { op: 'run', cwd, codexPath: FAKE_CODEX, name, input: 'Inspect state.' }
      const resumed = await runCodexHelper({ ...request, reuseName: true }, env)
      assert.equal(resumed.code, 0)
      assert.deepEqual(resumed.events.filter(e => e.type === 'thread').map(e => [e.threadId, e.name, e.resumed]), [['correct', name, true]])
      assert.deepEqual(resumed.events.filter(e => e.type === 'usage').map(e => e.last.inputTokens), [1200])
      const fresh = await runCodexHelper({ ...request, reuseName: false }, env)
      assert.equal(fresh.code, 0)
      assert.deepEqual(fresh.events.filter(e => e.type === 'thread').map(e => [e.name, e.resumed]), [[`${name}-53`, false]])
      const status = await runCodexHelper({ op: 'status', cwd, codexPath: FAKE_CODEX }, env)
      assert.equal(status.code, 0)
      assert.equal(status.events.find(e => e.type === 'config').config.model, 'fake-codex-1')
      assert.ok(status.events.find(e => e.type === 'threads').data.some(e => e.name === `${name}-53`))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('bounds the wait for a name lock in the active Codex home', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-name-lock-'))
    const lock = path.join(cwd, '.cc-subagent-bridge-names.lock')
    try {
      fs.mkdirSync(lock, { mode: 0o700 })
      const result = await runCodexHelper(
        { op: 'run', cwd, codexPath: FAKE_CODEX, name: 'claude-subagent-review', input: 'Report.' },
        { FAKE_CODEX_HOME: cwd, FAKE_CODEX_STATE: path.join(cwd, 'state.json') },
        15_000,
      )
      assert.equal(result.code, 1)
      assert.match(result.events.find(event => event.type === 'error')?.message, /Timed out waiting for the Codex session name lock/)
      assert.equal(fs.existsSync(lock), true)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('releases the session name lock when stopped during a naming request', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-name-stop-'))
    const lock = path.join(cwd, '.cc-subagent-bridge-names.lock')
    const controlSocket = path.join(cwd, 's', 'ctl.sock')
    try {
      const result = await runCodexHelper(
        { op: 'run', cwd, codexPath: FAKE_CODEX, name: 'claude-subagent-review', input: 'Report.', controlSocket },
        { FAKE_CODEX_HOME: cwd, FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_CONNECTION: 'hang-naming' },
        3000,
        (event, child) => {
          if (event.type !== 'note' || !event.text.includes('Naming pending')) return
          assert.equal(fs.existsSync(lock), true)
          child.kill('SIGTERM')
        },
      )
      assert.equal(result.code, 130)
      assert.equal(fs.existsSync(lock), false)
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('streams Code Mode fallback, deduplicates a late native result, and keeps repeated runs', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-rollout-'))
    const controlSocket = path.join(cwd, 's', 'ctl.sock')
    try {
      const res = await runCodexHelper(
        { op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Test Code Mode.' },
        { FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_ROLLOUT: path.join(cwd, 'rollout.jsonl') },
        5000,
        async event => {
          if (event.type === 'command' && event.id === 'script-2') {
            assert.equal(await postSocket(controlSocket, '/steer', { text: 'Finish the turn.' }), 200)
          }
        },
      )
      assert.equal(res.code, 0)
      assert.deepEqual(res.events.filter(e => e.type === 'command-start').map(e => e.id),
        ['native-prior', 'native-early', 'native-before-poll', 'native-separate'])
      assert.deepEqual(res.events.filter(e => e.type === 'command' && !/^script-(?:failure|settled)/.test(e.id)).map(e => [e.command, e.output.trimEnd()]), [
        ['echo missing', 'before the script'], ['echo live', 'live'], ['echo missing', 'missing'],
        ['echo repeat', 'first'], ['echo repeat', 'second'],
        ['echo missing', 'missing'], ['echo repeat', 'second'],
      ])
      const failed = res.events.find(e => e.type === 'command' && e.id === 'script-failure')
      assert.equal(failed?.status, 'failed')
      assert.equal(failed?.output, 'Script error: stopped')
      assert.deepEqual(res.events.filter(e => e.type === 'command' && e.id.startsWith('script-settled')).map(e => [e.command, e.exitCode, e.output]), [
        ['touch ro', 1, "touch: cannot touch 'ro': Read-only file system\n"], ['ls', 0, 'cli.py\n'],
      ])
      assert.equal(res.events.find(e => e.type === 'final')?.status, 'completed')
    } finally {
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })

  it('routes parallel Codex questions by ID and encodes options and free text', async () => {
    const res = await runQuestionScenario('answers', async (questions, post) => {
      if (questions.length !== 2) return
      const [first, second] = questions
      assert.notEqual(first.questionId, second.questionId)
      assert.match(first.text, /Which report format\?[\s\S]*Markdown[\s\S]*What should the report mention\?/)
      assert.equal(first.summary, 'Codex needs your input')
      assert.equal(await post('/question-answer', { questionId: first.questionId, answer: ['Text'] }), 422)
      assert.equal(await post('/question-answer', { questionId: first.questionId, answer: { format: 'HTML', detail: 'cost' } }), 422)
      assert.equal(await post('/question-answer', { questionId: first.questionId, answer: { format: 'Text', detail: 'Include costs' } }), 200)
      assert.equal(await post('/question-answer', { questionId: first.questionId, answer: null }), 404)
      assert.equal(await post('/question-answer', { questionId: second.questionId, answer: { sections: 'limits and results, café' } }, 'é'), 200)
    })
    assert.equal(res.code, 0)
    const final = res.events.find(event => event.type === 'final')
    assert.equal(final.status, 'completed')
    assert.deepEqual(JSON.parse(final.text), {
      'q-1': { answers: { format: { answers: ['Text'] }, detail: { answers: ['user_note: Include costs'] } } },
      'q-2': { answers: { sections: { answers: ['user_note: limits and results, café'] } } },
    })
  })

  it('enables questions on resume, expires resolved requests, and returns an empty answer on decline', async () => {
    const res = await runQuestionScenario('resolve', async (questions, post) => {
      if (questions.length !== 2) return
      const [expired, open] = questions
      assert.equal(await post('/question-answer', { questionId: expired.questionId, answer: { detail: 'Late' } }), 404)
      assert.equal(await post('/question-answer', { questionId: open.questionId, answer: null }), 200)
    }, true)
    assert.equal(res.code, 0)
    assert.equal(res.events.find(event => event.type === 'thread').resumed, true)
    assert.deepEqual(JSON.parse(res.events.find(event => event.type === 'final').text), { 'q-1': { answers: {} } })
  })

  it('keeps secret input out of Claude messages', async () => {
    const res = await runQuestionScenario('secret')
    assert.equal(res.code, 0)
    assert.equal(res.events.some(event => event.type === 'question'), false)
    assert.deepEqual(JSON.parse(res.events.find(event => event.type === 'final').text), { 'q-1': { answers: {} } })
  })

  it('keeps a question open when a local client drops a partial answer', async () => {
    const res = await runQuestionScenario('resolve', async (questions, post, socketPath) => {
      if (questions.length !== 2) return
      await new Promise(resolve => {
        const req = http.request({ socketPath, path: '/question-answer', method: 'POST', headers: { 'content-length': 128 } })
        req.once('error', () => {})
        req.once('close', resolve)
        req.write('{', () => setTimeout(() => req.destroy(), 40))
      })
      assert.equal(await post('/question-answer', { questionId: questions[1].questionId, answer: { detail: 'continued' } }), 200)
    })
    assert.equal(res.code, 0)
    assert.deepEqual(JSON.parse(res.events.find(e => e.type === 'final').text), {
      'q-1': { answers: { detail: { answers: ['user_note: continued'] } } },
    })
  })

  it('interrupts while a question is waiting for an answer', async () => {
    const res = await runQuestionScenario('answers', async (questions, post) => {
      if (questions.length !== 2) return
      assert.equal(await post('/interrupt', {}), 200)
      assert.equal(await post('/question-answer', { questionId: questions[0].questionId, answer: null }), 404)
    })
    assert.equal(res.code, 0)
    assert.equal(res.events.find(event => event.type === 'final').status, 'interrupted')
  })

  it('cleans the control socket and stops a stubborn app-server on SIGTERM during a question', async () => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'codex-int-signal-'))
    const controlSocket = path.join(cwd, 's', 'ctl.sock')
    const pidFile = path.join(cwd, 'pid')
    let partial
    try {
      const res = await runCodexHelper(
        { op: 'run', cwd, codexPath: FAKE_CODEX, controlSocket, input: 'Report.' },
        { FAKE_CODEX_STATE: path.join(cwd, 'state.json'), FAKE_CODEX_QUESTIONS: 'resolve', FAKE_CODEX_STUBBORN_PID: pidFile },
        5000,
        async (event, child) => {
          if (event.type !== 'question' || partial) return
          partial = http.request({ socketPath: controlSocket, path: '/steer', method: 'POST', headers: { 'content-length': 128 } })
          partial.on('error', () => {})
          await new Promise(resolve => partial.write('{', resolve))
          child.kill('SIGTERM')
        },
      )
      assert.equal(res.code, 130)
      assert.equal(fs.existsSync(path.dirname(controlSocket)), false)
      const pid = Number(fs.readFileSync(pidFile, 'utf8'))
      assert.throws(() => process.kill(pid, 0), { code: 'ESRCH' })
    } finally {
      partial?.destroy()
      if (fs.existsSync(pidFile)) {
        try { process.kill(Number(fs.readFileSync(pidFile, 'utf8')), 'SIGKILL') } catch {}
      }
      fs.rmSync(cwd, { recursive: true, force: true })
    }
  })
})
