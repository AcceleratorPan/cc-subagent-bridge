import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { claimName } from '../bin/agy/session-store.mjs'

const HELPER = path.resolve(import.meta.dirname, '../bin/agy-agent.mjs')
const FAKE_AGY = path.resolve(import.meta.dirname, 'fixtures/fake-agy.mjs')

function makeEnv(extra = {}) {
  return { ...process.env, ...extra }
}

async function runHelper(req, envExtra = {}, onEvent) {
  const child = spawn(process.execPath, [HELPER], {
    stdio: ['pipe', 'pipe', 'pipe'],
    env: makeEnv(envExtra),
  })
  let stderr = ''
  let failure
  const events = []
  const checks = []
  child.stderr.on('data', d => { stderr += d.toString('utf8') })
  createInterface({ input: child.stdout }).on('line', line => {
    const event = JSON.parse(line)
    events.push(event)
    if (onEvent) {
      checks.push(Promise.resolve().then(() => onEvent(event, child)).catch(err => {
        failure ??= err
        child.kill('SIGTERM')
      }))
    }
  })
  const exit = once(child, 'close')
  child.stdin.end(JSON.stringify(req))
  const [code, signal] = await exit
  await Promise.all(checks)
  if (failure) throw failure
  return { code, signal, events, stderr }
}

function postSocket(socketPath, route, body, splitAt) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json' } },
      res => {
        let data = ''
        res.setEncoding('utf8')
        res.on('data', d => { data += d })
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }))
      },
    )
    req.on('error', reject)
    const json = JSON.stringify(body)
    if (splitAt) {
      const bytes = Buffer.from(json)
      const offset = bytes.indexOf(splitAt) + 1
      req.write(bytes.subarray(0, offset))
      setTimeout(() => req.end(bytes.subarray(offset)), 25)
    } else {
      req.end(json)
    }
  })
}

function readFakeLogs(logFile) {
  return fs
    .readFileSync(logFile, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map(l => JSON.parse(l))
}

describe('agy-agent helper integration (fake-agy)', () => {
  for (const scenario of ['elicitation-form', 'elicitation-agent-cancel', 'elicitation-interrupt', 'elicitation-completed']) {
    it(`bridges AGY form questions during ${scenario}`, { timeout: 10_000 }, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-question-'))
      const socketPath = path.join(tmp, 's', 'bridge.sock')
      const logFile = path.join(tmp, 'fake.jsonl')
      const answer = { q1: '2', q1_other: 'keep the café', features: ['a', 'b'] }
      let firstQuestionId
      try {
        const res = await runHelper(
          {
            op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
            controlSocket: socketPath, input: 'Ask for a direction.',
          },
          { FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile },
          async (event, child) => {
            if (event.type !== 'question') return
            const { questionId } = event
            if (scenario === 'elicitation-agent-cancel' || scenario === 'elicitation-completed') return
            if (scenario === 'elicitation-interrupt') {
              child.kill('SIGTERM')
              return
            }
            if (!firstQuestionId) {
              firstQuestionId = questionId
              assert.match(event.text, /Which changes should I make\?/)
              assert.match(event.text, /Full change/)
              assert.match(event.text, /q1_other/)
              assert.equal(event.summary, 'AGY needs an answer')
              assert.equal((await postSocket(socketPath, '/question-answer', { questionId, answer: { ...answer, q1: 'unknown' } })).status, 422)
              assert.equal((await postSocket(socketPath, '/question-answer', { questionId, answer: { ...answer, features: [] } })).status, 422)
              assert.equal((await postSocket(socketPath, '/question-answer', { questionId, answer }, 'é')).status, 200)
              return
            }
            assert.notEqual(questionId, firstQuestionId)
            assert.equal((await postSocket(socketPath, '/question-answer', { questionId: firstQuestionId, answer })).status, 404)
            assert.equal((await postSocket(socketPath, '/question-answer', { questionId, answer: null })).status, 200)
          },
        )
        const logs = readFakeLogs(logFile)
        assert.deepEqual(logs.find(l => l.method === 'initialize').params.clientCapabilities.elicitation, { form: {} })
        const answers = logs.filter(l => l.event === 'elicitation_answer').map(l => l.result)
        if (scenario === 'elicitation-form') {
          assert.equal(res.events.filter(e => e.type === 'question').length, 2)
          assert.deepEqual(answers.slice(0, 2), [{ action: 'accept', content: answer }, { action: 'decline' }])
          assert.equal(answers[2].code, -32602)
          assert.equal(logs.filter(l => l.event === 'prompt').length, 1)
          assert.equal(res.events.find(e => e.type === 'final').text, 'Question flow finished.')
        } else {
          assert.deepEqual(answers, [{ action: 'cancel' }])
          assert.equal(res.events.find(e => e.type === 'final').status, scenario === 'elicitation-interrupt' ? 'interrupted' : 'completed')
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    })
  }

  it('streams multi-tool run, maps usage, injects roleInstructions, and uses no custom-agent flag', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          name: 'claude-subagent-multi',
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          model: 'gemini-4-carbon',
          effort: 'low',
          roleInstructions: '[ROLE_BLOCK]',
          input: 'Do work.',
        },
        { FAKE_AGY_SCENARIO: 'multi-tool', FAKE_AGY_LOG: logFile },
      )
      assert.equal(res.code, 0)
      assert.deepEqual(
        res.events.map(e => e.type),
        ['ready', 'thread', 'note', 'command-start', 'command', 'patch', 'usage', 'final'],
      )
      const thread = res.events.find(e => e.type === 'thread')
      assert.equal(thread.resumed, false)
      assert.equal(thread.name, 'claude-subagent-multi')
      const usage = res.events.find(e => e.type === 'usage')
      assert.deepEqual(usage.last, {
        inputTokens: 1200,
        cachedInputTokens: 200,
        cacheWriteInputTokens: 50,
        outputTokens: 100,
        reasoningOutputTokens: 20,
      })
      const fin = res.events.find(e => e.type === 'final')
      assert.equal(fin.status, 'completed')
      assert.equal(fin.text, 'Done (multi-tool).')

      const logs = readFakeLogs(logFile)
      const start = logs.find(l => l.event === 'start')
      assert.equal(start.argv.includes('--sandbox'), true)
      assert.equal(start.argv.some(a => /^--?agent(?:=|$)/.test(a)), false)
      const promptLog = logs.find(l => l.event === 'prompt')
      assert.equal(promptLog.prompt[0].text, '[ROLE_BLOCK]')
      assert.equal(promptLog.prompt[1].text, 'Do work.')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('switches to plan mode and rejects edit permissions under read-only', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-plan-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          name: 'claude-subagent-plan',
          sandbox: 'read-only',
          permission: 'read-only',
          roleInstructions: '[ROLE_BLOCK]',
          input: 'Edit file.',
        },
        { FAKE_AGY_SCENARIO: 'plan-deny', FAKE_AGY_LOG: logFile },
      )
      assert.equal(res.code, 0)
      const fin = res.events.find(e => e.type === 'final')
      assert.equal(fin.status, 'completed')
      assert.equal(fin.warnings.length, 1)
      assert.match(fin.warnings[0], /Declined 1 permission request/)
      const logs = readFakeLogs(logFile)
      assert.equal(
        logs.some(l => l.event === 'rpc' && l.method === 'session/set_config_option' && l.params.configId === 'mode' && l.params.value === 'plan'),
        true,
      )
      const perm = logs.find(l => l.event === 'perm_answer')
      assert.deepEqual(perm.permAnswer, { outcome: { outcome: 'selected', optionId: 'deny' } })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('does not start a read-only prompt when neither plan mode RPC succeeds', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-plan-failure-'))
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper(
        {
          op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
          sandbox: 'read-only', permission: 'read-only', input: 'Inspect the files.',
        },
        { FAKE_AGY_SCENARIO: 'plan-unavailable', FAKE_AGY_LOG: logFile },
      )
      assert.equal(res.code, 1)
      assert.match(res.events.find(e => e.type === 'error')?.message, /could not enable read-only plan mode/)
      const logs = readFakeLogs(logFile)
      assert.ok(logs.some(l => l.method === 'session/set_mode'))
      assert.equal(logs.some(l => l.event === 'prompt'), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('skips model and plan writes that match the current session config', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-config-current-'))
    const logFile = path.join(tmp, 'fake.jsonl')
    const req = {
      op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
      permission: 'read-only', sandbox: 'read-only', defaultModel: 'gemini-4-neon',
      defaultEffort: 'high', input: 'Inspect files.',
    }
    const env = { FAKE_AGY_SCENARIO: 'current-plan', FAKE_AGY_LOG: logFile }
    try {
      for (const request of [req, { ...req, sessionId: 'sess-fake-1', model: 'gemini-4-neon-high' }]) {
        const res = await runHelper(request, env)
        assert.equal(res.events.find(event => event.type === 'thread')?.model, request.model ?? req.defaultModel)
        assert.equal(res.events.find(event => event.type === 'final')?.status, 'completed')
      }
      const logs = readFakeLogs(logFile)
      assert.ok(logs.some(row => row.method === 'session/resume'))
      assert.deepEqual(logs.filter(row => row.method?.startsWith('session/set_')), [])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('stops startup configuration and refuses new outbound calls after cancellation', { timeout: 6000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-cancel-config-'))
    const storePath = path.join(tmp, 'store.json')
    const controlSocket = path.join(tmp, 's', 'ctl.sock')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper({
        op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath, controlSocket, input: 'Check settings.',
        model: 'gemini-4-carbon', effort: 'low',
      }, { FAKE_AGY_SCENARIO: 'cancel-config', FAKE_AGY_LOG: logFile }, async event => {
        if (event.type !== 'ready') return
        const configStarted = () => fs.existsSync(logFile) &&
          fs.readFileSync(logFile, 'utf8').includes('"configId":"model"')
        const deadline = Date.now() + 2500
        while (!configStarted() && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 10))
        assert.ok(configStarted())
        try {
          assert.equal((await postSocket(controlSocket, '/interrupt', {})).status, 200)
          assert.equal((await postSocket(controlSocket, '/outbound-call', { tool: 'send_message' })).status, 409)
        } finally {
          fs.writeFileSync(logFile + '.continue', '')
        }
      })
      assert.equal(res.events.find(event => event.type === 'final')?.status, 'interrupted')
      assert.equal(res.events.some(event => event.type === 'call' || event.type === 'thread'), false)
      assert.equal(readFakeLogs(logFile).some(row => row.params?.configId === 'thought_level' || row.method === 'session/prompt'), false)
      assert.equal(fs.existsSync(storePath), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('claims session ownership before publishing a name or opening a known session', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-claim-'))
    const storePath = path.join(tmp, 'store.json')
    const socket = path.join(tmp, 's', 'ctl.sock')
    const logFile = path.join(tmp, 'fake.jsonl')
    const request = {
      op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath, controlSocket: socket,
      claimSession: true, input: 'Summarize.', name: 'claude-subagent-claim',
    }
    try {
      const created = await runHelper(request, {}, async event => {
        if (event.type !== 'session-claim') return
        assert.equal(fs.existsSync(storePath), false)
        const reply = await postSocket(socket, '/session-claim', { threadId: event.threadId, granted: true })
        assert.equal(reply.status, 200)
      })
      assert.equal(created.events.find(e => e.type === 'final')?.status, 'completed')
      const sessionId = created.events.find(e => e.type === 'thread')?.threadId
      assert.ok(sessionId)

      const rejected = await runHelper(
        { ...request, sessionId },
        { FAKE_AGY_LOG: logFile },
        async event => {
          if (event.type !== 'session-claim') return
          assert.equal(event.threadId, sessionId)
          const reply = await postSocket(socket, '/session-claim', { threadId: event.threadId, granted: false })
          assert.equal(reply.status, 200)
        },
      )
      assert.match(rejected.events.find(e => e.type === 'error')?.message, /in use by another agent/)
      assert.equal(readFakeLogs(logFile).some(l => l.method === 'session/resume' || l.event === 'prompt'), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('drops replayed history events on session/load and prefers session/resume when supported', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-load-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      await claimName(tmp, 'claude-subagent-reuse', 'sess-old-1', { model: 'gemini-4-carbon' }, storePath)
      // 1) With noResume=1 -> uses session/load and replay gate drops old history
      const loadRes = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          name: 'claude-subagent-reuse',
          reuseName: true,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          roleInstructions: '[ROLE_BLOCK]',
          input: 'Continue via load.',
        },
        { FAKE_AGY_SCENARIO: 'load-replay', FAKE_AGY_NO_RESUME: '1', FAKE_AGY_LOG: logFile },
      )
      assert.equal(loadRes.code, 0)
      assert.equal(loadRes.events.some(e => e.type === 'command-start' && e.id === 'old_exec'), false)
      assert.equal(loadRes.events.some(e => e.type === 'message' && e.text.includes('old')), false)
      const loadPrompt = readFakeLogs(logFile).find(l => l.event === 'prompt')
      // Resumed session must NOT prepend roleInstructions
      assert.deepEqual(loadPrompt.prompt, [{ type: 'text', text: 'Continue via load.' }])

      // 2) With resume capability -> prefers session/resume
      fs.writeFileSync(logFile, '')
      const resumeRes = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sessionId: 'sess-old-1',
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          roleInstructions: '[ROLE_BLOCK]',
          input: 'Continue via resume.',
        },
        { FAKE_AGY_SCENARIO: 'resume-prefer', FAKE_AGY_LOG: logFile },
      )
      assert.equal(resumeRes.code, 0)
      const methods = readFakeLogs(logFile).filter(l => l.event === 'rpc').map(l => l.method)
      assert.equal(methods.includes('session/resume'), true)
      assert.equal(methods.includes('session/load'), false)
      const resumeThread = resumeRes.events.find(e => e.type === 'thread')
      assert.equal(resumeThread?.name, 'claude-subagent-reuse')
      assert.equal(resumeThread?.model, 'gemini-4-carbon')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('falls back to session/new with note and injects roleInstructions when load/resume returns not-found', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-nf-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      await claimName(tmp, 'claude-subagent-gone', 'missing-sid', { model: 'gemini-4-neon' }, storePath)
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sessionId: 'missing-sid',
          name: 'claude-subagent-gone',
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          roleInstructions: '[ROLE_BLOCK]',
          input: 'Retry after missing.',
        },
        { FAKE_AGY_SCENARIO: 'load-not-found', FAKE_AGY_LOG: logFile, FAKE_AGY_SESSION_ID: 'sess-fresh-2' },
      )
      assert.equal(res.code, 0)
      assert.equal(
        res.events.some(e => e.type === 'note' && e.text.includes('previous agy session missing-sid no longer exists')),
        true,
      )
      assert.equal(res.events.find(e => e.type === 'thread').resumed, false)
      assert.equal(res.events.find(e => e.type === 'thread').threadId, 'sess-fresh-2')
      const prompt = readFakeLogs(logFile).find(l => l.event === 'prompt')
      assert.equal(prompt.prompt[0].text, '[ROLE_BLOCK]')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('returns 202 for /steer before prompt (merging into prompt) and 409 once prompt starts', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-steer-'))
    const storePath = path.join(tmp, 'store.json')
    const socket = path.join(tmp, 's', 'ctl.sock')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const child = spawn(process.execPath, [HELPER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: makeEnv({ FAKE_AGY_SCENARIO: 'steer-test', FAKE_AGY_LOG: logFile }),
      })
      const events = []
      let buf = ''
      let earlyDone = false
      let midDone = false
      const donePromise = new Promise((resolve, reject) => {
        child.stdout.on('data', chunk => {
          buf += chunk.toString('utf8')
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const ev = JSON.parse(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            events.push(ev)
            if (ev.type === 'ready' && !earlyDone) {
              earlyDone = true
              postSocket(socket, '/steer', { text: 'early-note' }).then(r => {
                assert.equal(r.status, 202)
              })
            }
            if (ev.type === 'thread' && !midDone) {
              midDone = true
              setTimeout(() => {
                postSocket(socket, '/steer', { text: 'late-note' }).then(r => {
                  assert.equal(r.status, 409)
                  assert.equal(r.body.deferToNextTurn, true)
                })
              }, 80)
            }
          }
        })
        child.on('exit', code => resolve(code))
        child.on('error', reject)
      })
      child.stdin.end(
        JSON.stringify({
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          controlSocket: socket,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Main task.',
        }),
      )
      const code = await donePromise
      assert.equal(code, 0)
      assert.equal(events.some(e => e.type === 'steered' && e.text === 'early-note'), true)
      const prompt = readFakeLogs(logFile).find(l => l.event === 'prompt')
      assert.deepEqual(prompt.prompt, [{ type: 'text', text: 'Main task.' }, { type: 'text', text: 'early-note' }])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports interrupt-and-resend preemptive /steer when steerMode is configured', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-preempt-'))
    const storePath = path.join(tmp, 'store.json')
    const socket = path.join(tmp, 's', 'ctrl.sock')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const child = spawn(process.execPath, [HELPER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: makeEnv({ FAKE_AGY_SCENARIO: 'steer-preempt', FAKE_AGY_LOG: logFile }),
      })
      const events = []
      let buf = ''
      let sentSteer = false
      const donePromise = new Promise((resolve, reject) => {
        child.stdout.on('data', chunk => {
          buf += chunk.toString('utf8')
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const ev = JSON.parse(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            events.push(ev)
            if (ev.type === 'command-start' && !sentSteer) {
              sentSteer = true
              postSocket(socket, '/steer', { text: 'Switch to fast check' }).then(r => {
                assert.equal(r.status, 200)
                assert.equal(r.body.preempting, true)
              })
            }
          }
        })
        child.on('exit', code => resolve(code))
        child.on('error', reject)
      })
      child.stdin.end(
        JSON.stringify({
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          controlSocket: socket,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          steerMode: 'interrupt-and-resend',
          input: 'Original long sleep task.',
        }),
      )
      const code = await donePromise
      assert.equal(code, 0)
      assert.equal(sentSteer, true)
      assert.equal(events.some(e => e.type === 'command' && e.status === 'failed' && e.output.includes('interrupted by mid-turn steer')), true)
      assert.equal(events.some(e => e.type === 'steered' && e.text === 'Switch to fast check'), true)
      const fin = events.find(e => e.type === 'final')
      assert.equal(fin?.status, 'completed')
      assert.equal(fin?.text, 'Redirected cleanly.')
      const logs = readFakeLogs(logFile)
      assert.equal(logs.some(l => l.event === 'rpc' && l.method === 'session/cancel'), true)
      const prompts = logs.filter(l => l.event === 'prompt')
      assert.equal(prompts.length, 2)
      assert.match(prompts[1].prompt[0].text, /Original long sleep task\./)
      assert.match(prompts[1].prompt[0].text, /Switch to fast check/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  for (const scenario of ['steer-cap', 'steer-complete-race']) {
    it(`delivers accepted redirects with ${scenario}`, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-redirect-'))
      const socket = path.join(tmp, 's', 'ctrl.sock')
      const logFile = path.join(tmp, 'fake.jsonl')
      const replies = []
      let redirects = 0
      try {
        const res = await runHelper(
          {
            op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
            controlSocket: socket, steerMode: 'interrupt-and-resend', input: 'Original task.',
          },
          { FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile },
          async event => {
            if (event.type !== 'command-start') return
            const index = redirects++
            const reply = await postSocket(socket, '/steer', { text: `Follow-up ${index + 1}` })
            assert.equal(reply.body.deferToNextTurn, reply.status === 409 ? true : undefined)
            replies[index] = reply.status
          },
        )
        const prompts = readFakeLogs(logFile).filter(l => l.event === 'prompt')
        assert.equal(res.events.find(e => e.type === 'final')?.status, 'completed')
        if (scenario === 'steer-cap') {
          assert.deepEqual(replies, [200, 200, 200, 200, 200, 409])
          assert.deepEqual(res.events.filter(e => e.type === 'steered').map(e => e.text), [
            'Follow-up 1', 'Follow-up 2', 'Follow-up 3', 'Follow-up 4', 'Follow-up 5',
          ])
          assert.match(prompts[5].prompt[0].text, /Follow-up 1[\s\S]*Follow-up 5/)
        } else {
          assert.deepEqual(replies, [200])
          assert.equal(prompts.length, 2)
          assert.deepEqual(prompts[1].prompt, [{ type: 'text', text: 'Follow-up 1' }])
        }
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    })
  }

  for (const scenario of ['startup-error', 'preempt-old-error', 'preempt-new-error']) {
    it(`reports the disposition of accepted messages after ${scenario}`, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-steer-failure-'))
      const socket = path.join(tmp, 's', 'ctrl.sock')
      const logFile = path.join(tmp, 'fake.jsonl')
      const startup = scenario === 'startup-error'
      const resubmitted = scenario === 'preempt-new-error'
      try {
        const result = await runHelper({
          op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
          controlSocket: socket, steerMode: 'interrupt-and-resend', input: 'Original task.',
        }, { FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile }, async event => {
          if (event.type !== (startup ? 'ready' : 'command-start')) return
          const reply = await postSocket(socket, '/steer', { text: 'Accepted instructions' })
          assert.equal(reply.status, startup ? 202 : 200)
        })
        const terminal = result.events.find(event => event.type === (startup ? 'error' : 'final'))
        assert.equal(result.code, startup ? 1 : 0)
        const diagnostic = startup ? terminal.message : terminal.warnings.join('\n')
        assert.match(diagnostic, resubmitted ? /unknown submission result: 1/ : /not submitted: 1/)
        assert.equal(readFakeLogs(logFile).filter(entry => entry.event === 'prompt').length, startup ? 0 : resubmitted ? 2 : 1)
      } finally {
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    })
  }

  for (const scenario of ['cancel-sigterm', 'cancel-stuck']) {
    it(`returns interrupted and reaps ${scenario} within six seconds of SIGTERM`, async () => {
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-sig-'))
      const logFile = path.join(tmp, 'fake.jsonl')
      const controlSocket = path.join(tmp, 's', 'ctl.sock')
      let stoppedAt
      let partial
      try {
        const res = await runHelper(
          { op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'), controlSocket, input: 'Wait.' },
          { FAKE_AGY_SCENARIO: scenario, FAKE_AGY_LOG: logFile },
          async (event, child) => {
            if (event.type !== 'command-start') return
            partial = http.request({ socketPath: controlSocket, path: '/steer', method: 'POST', headers: { 'content-length': 128 } })
            partial.on('error', () => {})
            await new Promise(resolve => partial.write('{', resolve))
            stoppedAt = performance.now()
            child.kill('SIGTERM')
          },
        )
        assert.ok(performance.now() - stoppedAt < 6000)
        assert.equal(res.code, 130)
        assert.equal(fs.existsSync(path.dirname(controlSocket)), false)
        assert.equal(res.events.find(e => e.type === 'final')?.status, 'interrupted')
        const logs = readFakeLogs(logFile)
        assert.ok(logs.some(l => l.method === 'session/cancel'))
        assert.throws(() => process.kill(logs.find(l => l.event === 'start').pid, 0), { code: 'ESRCH' })
      } finally {
        partial?.destroy()
        fs.rmSync(tmp, { recursive: true, force: true })
      }
    })
  }

  it('emits halt:true on 429 quota error with exactly one prompt (zero retries)', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-429-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Trigger 429.',
        },
        { FAKE_AGY_SCENARIO: 'quota-429', FAKE_AGY_LOG: logFile },
      )
      const fin = res.events.find(e => e.type === 'final')
      assert.equal(fin.status, 'failed')
      assert.equal(fin.halt, true)
      assert.match(fin.error, /agy usage/)
      const prompts = readFakeLogs(logFile).filter(l => l.event === 'prompt')
      assert.equal(prompts.length, 1)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('emits halt:true on auth error and NEVER calls authenticate', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-auth-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Unauthenticated.',
        },
        { FAKE_AGY_SCENARIO: 'auth-error', FAKE_AGY_LOG: logFile },
      )
      const fin = res.events.find(e => e.type === 'final')
      assert.equal(fin.status, 'failed')
      assert.equal(fin.halt, true)
      assert.match(fin.error, /sign in/i)
      const rpcs = readFakeLogs(logFile).filter(l => l.event === 'rpc')
      assert.equal(rpcs.some(l => l.method === 'authenticate'), false)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles unexpected agy process exit cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-crash-'))
    const storePath = path.join(tmp, 'store.json')
    try {
      const res = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Crash.',
        },
        { FAKE_AGY_SCENARIO: 'crash-exit' },
      )
      const fin = res.events.find(e => e.type === 'final')
      assert.equal(fin.status, 'failed')
      assert.equal(Boolean(fin.halt), false)
      assert.match(fin.error, /exited/)
      assert.equal(fin.error.match(/fatal crash in agy/g)?.length, 1)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports list and usage ops', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-ops-'))
    const storePath = path.join(tmp, 'store.json')
    try {
      await claimName(tmp, 'claude-subagent-alpha', 'sid-alpha', { model: 'gemini-4-neon' }, storePath)
      const listRes = await runHelper({ op: 'list', cwd: tmp, storePath })
      assert.equal(listRes.code, 0)
      assert.equal(listRes.events[0].type, 'sessions')
      assert.equal(listRes.events[0].data[0].name, 'claude-subagent-alpha')

      const usageRes = await runHelper({ op: 'usage', agyPath: FAKE_AGY, cwd: tmp })
      assert.equal(usageRes.code, 0)
      assert.equal(usageRes.events[0].type, 'usage')
      assert.match(usageRes.events[0].text, /Weekly Limit Remaining/)
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('settles an outbound call when its HTTP caller disconnects', { timeout: 10_000 }, async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-disconnect-'))
    const socketPath = path.join(tmp, 's', 'ctrl.sock')
    let caller
    try {
      const res = await runHelper(
        {
          op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'),
          controlSocket: socketPath, input: 'Wait for cancellation.',
        },
        { FAKE_AGY_SCENARIO: 'cancel-sigterm' },
        async event => {
          if (event.type === 'command-start') {
            caller = http.request({ socketPath, path: '/outbound-call', method: 'POST' })
            caller.on('error', err => { assert.equal(err.code, 'ECONNRESET') })
            caller.end(JSON.stringify({ tool: 'send_message' }))
          }
          if (event.type === 'call') {
            const closed = new Promise(resolve => caller.once('close', resolve))
            caller.destroy()
            await closed
            await new Promise(resolve => setTimeout(resolve, 25))
            const late = await postSocket(socketPath, '/tool-result', { callId: event.callId, text: 'too late' })
            assert.equal(late.status, 404)
            assert.equal((await postSocket(socketPath, '/interrupt', {})).status, 200)
          }
        },
      )
      assert.equal(res.events.find(event => event.type === 'final')?.status, 'interrupted')
    } finally {
      caller?.destroy()
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('forwards outbound send_message via local stdio MCP server and delivers /tool-result back to agy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-mcp-'))
    const storePath = path.join(tmp, 'store.json')
    const socketPath = path.join(tmp, 's', 'ctrl.sock')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const child = spawn(process.execPath, [HELPER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: makeEnv({ FAKE_AGY_SCENARIO: 'mcp-send-message', FAKE_AGY_LOG: logFile }),
      })
      const events = []
      let buf = ''
      child.stdout.on('data', d => {
        buf += d.toString('utf8')
        const lines = buf.split('\n')
        buf = lines.pop() ?? ''
        for (const l of lines) {
          if (!l.trim()) continue
          const ev = JSON.parse(l)
          events.push(ev)
          if (ev.type === 'call') {
            assert.equal(ev.tool, 'send_message')
            assert.deepEqual(ev.arguments, { to: 'main', message: 'Checkpointing', summary: 'Progress ping' })
            void postSocket(socketPath, '/tool-result', { callId: ev.callId, text: 'delivered to main', isError: false })
          }
        }
      })
      child.stdin.end(
        JSON.stringify({
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          controlSocket: socketPath,
          claudeTools: true,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Ping main via send_message.',
        }),
      )
      const code = await new Promise(r => child.on('exit', c => r(c)))
      assert.equal(code, 0)
      const fin = events.find(e => e.type === 'final')
      assert.equal(fin?.status, 'completed')
      assert.equal(fin?.text, 'MCP call finished.')
      const mcpLogs = readFakeLogs(logFile)
      const listEntry = mcpLogs.find(l => l.event === 'mcp_list')
      assert.equal(listEntry?.listRes?.result?.tools?.[0]?.name, 'send_message')
      const callEntry = mcpLogs.find(l => l.event === 'mcp_call')
      assert.deepEqual(callEntry?.callRes?.result, {
        content: [{ type: 'text', text: 'delivered to main' }],
        isError: false,
      })
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('restores an independent model and effort on resume and honours a new effort', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-effort-'))
    const request = { op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath: path.join(tmp, 'store.json'), input: 'Summarize.' }
    const thread = result => {
      assert.equal(result.code, 0)
      assert.equal(result.events.find(e => e.type === 'final')?.status, 'completed')
      return result.events.find(e => e.type === 'thread')
    }
    try {
      const initial = thread(await runHelper({ ...request, model: 'gemini-4-carbon', effort: 'low' }))
      const sessionId = initial.threadId
      const resumed = thread(await runHelper({ ...request, sessionId }))
      assert.equal(resumed.model, 'gemini-4-carbon')
      assert.equal(resumed.effort, 'low')
      const override = thread(await runHelper({ ...request, sessionId, effort: 'medium' }))
      assert.equal(override.effort, 'medium')
      const later = thread(await runHelper({ ...request, sessionId }))
      assert.equal(later.effort, 'medium')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('uses the configured step baseline and saves successful settings even without a returned snapshot', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-config-snapshot-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    const request = { op: 'run', agyPath: FAKE_AGY, cwd: tmp, storePath, input: 'Summarize.' }
    try {
      const baseline = await runHelper({ ...request, defaultEffort: 'xhigh', effortStep: -1 })
      assert.equal(baseline.events.find(event => event.type === 'thread').model, 'gemini-4-neon-high')
      assert.equal(JSON.parse(fs.readFileSync(storePath, 'utf8')).sessions[0].effort, 'high')

      const env = { FAKE_AGY_SCENARIO: 'no-config-snapshot', FAKE_AGY_LOG: logFile }
      const result = await runHelper({ ...request, model: 'gemini-4-carbon', effort: 'high' }, env)
      const thread = result.events.find(event => event.type === 'thread')
      assert.equal(thread.model, 'gemini-4-carbon')
      assert.equal(thread.effort, 'high')
      const persisted = JSON.parse(fs.readFileSync(storePath, 'utf8')).sessions.find(row => row.sessionId === thread.threadId)
      assert.equal(persisted.model, 'gemini-4-carbon')
      assert.equal(persisted.effort, 'high')

      const resumed = await runHelper({ ...request, sessionId: thread.threadId }, env)
      assert.equal(resumed.events.find(event => event.type === 'thread').model, 'gemini-4-carbon')
      const effortSettings = readFakeLogs(logFile).filter(entry => entry.params?.configId === 'thought_level')
      assert.deepEqual(effortSettings.map(entry => entry.params.value), ['high', 'high'])
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('handles compound models with and without explicit effort or effortStep cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-compound-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const noEffortRes = await runHelper({
        op: 'run',
        agyPath: FAKE_AGY,
        cwd: tmp,
        storePath,
        sandbox: 'workspace-write',
        permission: 'workspace-auto',
        model: 'gemini-4-carbon-low',
        input: 'Compound model without effort.',
      })
      assert.equal(noEffortRes.code, 0)
      const t1 = noEffortRes.events.find(e => e.type === 'thread')
      assert.equal(t1?.model, 'gemini-4-carbon-low')
      assert.equal(t1?.effort, null)

      const withConflictRes = await runHelper(
        {
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          model: 'gemini-4-carbon-low',
          effort: 'high',
          input: 'Compound model with conflicting explicit effort.',
        },
        { FAKE_AGY_LOG: logFile },
      )
      assert.equal(withConflictRes.code, 0)
      const t2 = withConflictRes.events.find(e => e.type === 'thread')
      assert.equal(t2?.model, 'gemini-4-carbon')
      assert.equal(t2?.effort, 'high')
      const setEffortRpc = readFakeLogs(logFile).find(
        l => l.event === 'rpc' && l.method === 'session/set_config_option' && l.params?.configId === 'thought_level',
      )
      assert.equal(setEffortRpc?.params?.value, 'high')

      const defaultWithEffortRes = await runHelper({
        op: 'run',
        agyPath: FAKE_AGY,
        cwd: tmp,
        storePath,
        sandbox: 'workspace-write',
        permission: 'workspace-auto',
        effort: 'low',
        input: 'Unconstrained compound default with explicit effort.',
      })
      assert.equal(defaultWithEffortRes.code, 0)
      const t3 = defaultWithEffortRes.events.find(e => e.type === 'thread')
      assert.equal(t3?.model, 'gemini-4-neon')
      assert.equal(t3?.effort, 'low')

      const stepRes = await runHelper({
        op: 'run',
        agyPath: FAKE_AGY,
        cwd: tmp,
        storePath,
        sandbox: 'workspace-write',
        permission: 'workspace-auto',
        model: 'gemini-4-carbon-low',
        effortStep: 1,
        input: 'Compound model with effortStep +1.',
      })
      assert.equal(stepRes.code, 0)
      const t4 = stepRes.events.find(e => e.type === 'thread')
      assert.equal(t4?.model, 'gemini-4-carbon')
      assert.equal(t4?.effort, 'medium')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
