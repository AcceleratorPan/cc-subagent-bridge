import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import os from 'node:os'
import path from 'node:path'
import { claimName } from '../bin/agy/session-store.mjs'

const HELPER = path.resolve(import.meta.dirname, '../bin/agy-agent.mjs')
const FAKE_AGY = path.resolve(import.meta.dirname, 'fixtures/fake-agy.mjs')

function makeEnv(extra = {}) {
  return { ...process.env, ...extra }
}

function runHelper(req, envExtra = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [HELPER], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: makeEnv(envExtra),
    })
    let stdout = ''
    let stderr = ''
    child.stdout.on('data', d => { stdout += d.toString('utf8') })
    child.stderr.on('data', d => { stderr += d.toString('utf8') })
    child.on('error', reject)
    child.on('exit', (code, signal) => {
      const events = stdout
        .split('\n')
        .filter(Boolean)
        .map(line => JSON.parse(line))
      resolve({ code, signal, events, stderr })
    })
    child.stdin.end(JSON.stringify(req))
  })
}

function postSocket(socketPath, route, body) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { socketPath, path: route, method: 'POST', headers: { 'content-type': 'application/json' } },
      res => {
        let data = ''
        res.on('data', d => { data += d })
        res.on('end', () => resolve({ status: res.statusCode, body: JSON.parse(data || '{}') }))
      },
    )
    req.on('error', reject)
    req.end(JSON.stringify(body))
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
      assert.equal(start.argv.some(a => a.includes('agent')), false)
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

  it('drops replayed history events on session/load and prefers session/resume when supported', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-load-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      await claimName(tmp, 'claude-subagent-reuse', 'sess-old-1', 'gemini-4-carbon', storePath)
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
      await claimName(tmp, 'claude-subagent-gone', 'missing-sid', 'gemini-4-neon', storePath)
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
    const socket = path.join(tmp, 'ctl.sock')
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
    const socket = path.join(tmp, 'ctrl.sock')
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

  it('sends session/cancel on SIGTERM, returns interrupted, and leaves no fake-agy process behind', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-sig-'))
    const storePath = path.join(tmp, 'store.json')
    const logFile = path.join(tmp, 'fake.jsonl')
    try {
      const child = spawn(process.execPath, [HELPER], {
        stdio: ['pipe', 'pipe', 'pipe'],
        env: makeEnv({ FAKE_AGY_SCENARIO: 'cancel-sigterm', FAKE_AGY_LOG: logFile }),
      })
      const events = []
      let buf = ''
      let killed = false
      const exited = new Promise(resolve => {
        child.stdout.on('data', chunk => {
          buf += chunk.toString('utf8')
          for (let nl = buf.indexOf('\n'); nl >= 0; nl = buf.indexOf('\n')) {
            const ev = JSON.parse(buf.slice(0, nl))
            buf = buf.slice(nl + 1)
            events.push(ev)
            if (ev.type === 'command-start' && !killed) {
              killed = true
              child.kill('SIGTERM')
            }
          }
        })
        child.on('exit', (code, signal) => resolve({ code, signal }))
      })
      child.stdin.end(
        JSON.stringify({
          op: 'run',
          agyPath: FAKE_AGY,
          cwd: tmp,
          storePath,
          sandbox: 'workspace-write',
          permission: 'workspace-auto',
          input: 'Sleep now.',
        }),
      )
      const { code } = await exited
      assert.equal(code, 130)
      const logs = readFakeLogs(logFile)
      assert.equal(logs.some(l => l.event === 'rpc' && l.method === 'session/cancel'), true)
      const fakePid = logs.find(l => l.event === 'start').pid
      await new Promise(r => setTimeout(r, 700))
      assert.throws(() => process.kill(fakePid, 0))
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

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
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })

  it('supports list and usage ops', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-ops-'))
    const storePath = path.join(tmp, 'store.json')
    try {
      await claimName(tmp, 'claude-subagent-alpha', 'sid-alpha', 'gemini-4-neon', storePath)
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

  it('forwards outbound send_message via local stdio MCP server and delivers /tool-result back to agy', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-mcp-'))
    const storePath = path.join(tmp, 'store.json')
    const socketPath = path.join(tmp, 'ctrl.sock')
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

  it('omits redundant effort on compound model IDs unless an explicit effort override is set', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-int-compound-'))
    const storePath = path.join(tmp, 'store.json')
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

      const withEffortRes = await runHelper({
        op: 'run',
        agyPath: FAKE_AGY,
        cwd: tmp,
        storePath,
        sandbox: 'workspace-write',
        permission: 'workspace-auto',
        model: 'gemini-4-carbon-low',
        effort: 'xhigh',
        input: 'Compound model with explicit effort.',
      })
      assert.equal(withEffortRes.code, 0)
      const t2 = withEffortRes.events.find(e => e.type === 'thread')
      assert.equal(t2?.model, 'gemini-4-carbon-low')
      assert.equal(t2?.effort, 'xhigh')
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true })
    }
  })
})
