#!/usr/bin/env node
// Drives `agy acp --stdio` (ACP JSON-RPC 2.0 over stdio) for the cc-subagent-bridge plugin.
//
// Reads one JSON request on stdin and writes JSONL events on stdout:
//   op "run"   -> ready, thread, (message | command-start | command | patch | note | question | steered | usage)*, final
//   op "list"  -> sessions  (claude-subagent-* sessions of a cwd from local index)
//   op "usage" -> usage     (stdout summary of `agy usage`)

import { spawn } from 'node:child_process'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { AcpClient } from './agy/acp-client.mjs'
import { buildAgyArgs } from './agy/args.mjs'
import { elicitationQuestion } from './agy/elicitation.mjs'
import { classifyError, isSessionNotFoundError } from './agy/errors.mjs'
import { AcpMapper } from './agy/mapper.mjs'
import { decidePermission } from './agy/permission.mjs'
import { claimName, find as findSession, findById as findSessionById, list as listSessions, remove as removeSession, touch as touchSession } from './agy/session-store.mjs'
import { createQuestions } from './bridge-questions.mjs'

const VERSION = '0.4.0'
const USAGE_LIMIT = 1500
const MAX_PREEMPTS = 5
const CANCEL_GRACE_MS = 4000
const STOP_TIMEOUT_MS = 5500

const emit = event => {
  try {
    process.stdout.write(JSON.stringify(event) + '\n')
  } catch {}
}

async function readStdin() {
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

function isCompoundModelId(openRes, modelId) {
  const avail = openRes?.models?.availableModels
  if (!Array.isArray(avail) || !modelId) return false
  return avail.some(m => m?.modelId === modelId)
}

function findConfigOption(configOptions, idOrCategory) {
  if (!Array.isArray(configOptions)) return undefined
  return configOptions.find(o => o?.id === idOrCategory || o?.category === idOrCategory)
}

function mapUsage(rawUsage) {
  if (!rawUsage || typeof rawUsage !== 'object') return null
  const input = Number(rawUsage.inputTokens ?? 0)
  const cachedRead = Number(rawUsage.cachedReadTokens ?? 0)
  const cachedWrite = Number(rawUsage.cachedWriteTokens ?? 0)
  const output = Number(rawUsage.outputTokens ?? 0)
  const thought = Number(rawUsage.thoughtTokens ?? 0)
  return {
    inputTokens: input + cachedRead,
    cachedInputTokens: cachedRead,
    cacheWriteInputTokens: cachedWrite,
    outputTokens: output,
    reasoningOutputTokens: thought,
  }
}

const COMPOUND_EFFORT_RE = /-(low|medium|high|xhigh)$/i

async function applySessionConfig(client, sessionId, openRes, req, created, stored, assertActive) {
  let configOptions = openRes?.configOptions
  let modeSnapshotCurrent = true
  const currentModelId = openRes?.models?.currentModelId
  const currentBaseModel = findConfigOption(configOptions, 'model')?.currentValue
  let effectiveModel = currentModelId ?? currentBaseModel ?? null
  let effectiveEffort = findConfigOption(configOptions, 'thought_level')?.currentValue ?? null

  const requestedModel = req.model ?? (created ? req.defaultModel : stored?.model)
  let usedCompoundModel = false

  if (requestedModel) {
    usedCompoundModel = isCompoundModelId(openRes, requestedModel)
    const currentModel = usedCompoundModel ? currentModelId : currentBaseModel ?? currentModelId
    const compoundEffort = usedCompoundModel ? COMPOUND_EFFORT_RE.exec(requestedModel)?.[1].toLowerCase() : undefined
    if (requestedModel === currentModel && (!compoundEffort || !effectiveEffort || compoundEffort === effectiveEffort)) {
      effectiveModel = requestedModel
      effectiveEffort = compoundEffort ?? effectiveEffort
    } else {
      modeSnapshotCurrent = false
      try {
        if (usedCompoundModel) {
          await client.request('session/set_model', { sessionId, modelId: requestedModel }, 15_000)
          effectiveModel = requestedModel
          effectiveEffort = compoundEffort ?? effectiveEffort
        } else {
          const res = await client.request('session/set_config_option', { sessionId, configId: 'model', value: requestedModel }, 15_000)
          if (Array.isArray(res?.configOptions)) {
            configOptions = res.configOptions
            modeSnapshotCurrent = true
          }
          effectiveModel = findConfigOption(configOptions, 'model')?.currentValue ?? requestedModel
          effectiveEffort = findConfigOption(configOptions, 'thought_level')?.currentValue ?? effectiveEffort
        }
      } catch (err) {
        if (classifyError(err, client.stderr).halt) throw err
        emit({ type: 'note', text: `agy could not set model ${requestedModel}: ${err.message}; using default` })
      }
    }
  }

  assertActive()
  const thoughtOpt = findConfigOption(configOptions, 'thought_level')
  const explicitEffort = req.effort
  const stepEffort = req.effortStep
  const previousEffort = !created && (!req.model || req.model === stored?.model) ? stored?.effort : undefined
  const defaultEffort = created && !usedCompoundModel ? req.defaultEffort : undefined
  let targetEffort = explicitEffort ?? (usedCompoundModel ? undefined : previousEffort) ?? defaultEffort

  if (!explicitEffort && stepEffort && thoughtOpt?.options?.length) {
    const values = thoughtOpt.options.map(o => o.value)
    const curEffort = previousEffort ?? effectiveEffort ?? thoughtOpt.currentValue
    const curIdx = values.indexOf(curEffort)
    const baseIdx = curIdx >= 0 ? curIdx : Math.min(1, values.length - 1)
    const nextIdx = Math.min(values.length - 1, Math.max(0, baseIdx + stepEffort))
    targetEffort = values[nextIdx]
  }

  if (targetEffort && targetEffort !== effectiveEffort) {
    modeSnapshotCurrent = false
    try {
      const res = await client.request('session/set_config_option', { sessionId, configId: 'thought_level', value: targetEffort }, 15_000)
      if (Array.isArray(res?.configOptions)) {
        configOptions = res.configOptions
        modeSnapshotCurrent = true
      }
      effectiveEffort = findConfigOption(configOptions, 'thought_level')?.currentValue ?? targetEffort
      const baseModel = findConfigOption(configOptions, 'model')?.currentValue
      if (baseModel) {
        effectiveModel = baseModel
      } else if (effectiveModel && COMPOUND_EFFORT_RE.test(effectiveModel)) {
        effectiveModel = effectiveModel.replace(COMPOUND_EFFORT_RE, '')
      }
    } catch (err) {
      if (classifyError(err, client.stderr).halt) throw err
      emit({ type: 'note', text: `agy could not set effort ${targetEffort}: ${err.message}; using default` })
    }
  }

  assertActive()
  if (req.permission === 'read-only' && (!modeSnapshotCurrent || findConfigOption(configOptions, 'mode')?.currentValue !== 'plan')) {
    try {
      const res = await client.request('session/set_config_option', { sessionId, configId: 'mode', value: 'plan' }, 15_000)
      const mode = findConfigOption(res?.configOptions, 'mode')?.currentValue
      if (mode && mode !== 'plan') throw new Error(`agy remained in ${mode} mode`)
    } catch (err) {
      assertActive()
      if (classifyError(err, client.stderr).halt) throw err
      try {
        const res = await client.request('session/set_mode', { sessionId, modeId: 'plan' }, 15_000)
        const mode = res?.modeId ?? findConfigOption(res?.configOptions, 'mode')?.currentValue
        if (mode && mode !== 'plan') throw new Error(`agy remained in ${mode} mode`)
      } catch (modeErr) {
        if (classifyError(modeErr, client.stderr).halt) throw modeErr
        throw new Error(`agy could not enable read-only plan mode: ${modeErr.message}`)
      }
    }
  }

  const effortApplied = Boolean(explicitEffort || stepEffort || (!usedCompoundModel && defaultEffort))
  const redundantEffort =
    effectiveEffort &&
    effectiveModel &&
    ((usedCompoundModel && !effortApplied) || effectiveModel.toLowerCase().endsWith(`-${String(effectiveEffort).toLowerCase()}`))

  return { effectiveModel, effectiveEffort, reportEffort: redundantEffort ? null : effectiveEffort }
}

async function run(req) {
  const agyPath = req.agyPath || 'agy'
  const cwd = req.cwd || process.cwd()
  const sandbox = req.sandbox ?? 'workspace-write'
  const permission = req.permission ?? 'workspace-auto'
  const steerMode = req.steerMode === 'interrupt-and-resend' ? 'interrupt-and-resend' : 'queue'
  const agyArgs = buildAgyArgs({ sandbox, permission })
  const questions = createQuestions(emit)

  let sessionId
  let promptSent = false
  let finished = false
  let userCancelRequested = false
  let preempting = false
  let preemptCount = 0
  let pendingClaim
  let control
  let client
  let mapper
  let resolvePromptDone
  const promptDone = new Promise(r => {
    resolvePromptDone = r
  })
  const early = []
  const preemptiveSteers = []
  let callSeq = 0
  const pendingCalls = new Map()
  const assertActive = () => {
    if (userCancelRequested) throw new Error('agy was cancelled')
  }

  const cancelPendingCalls = (reason = 'Cancelled') => {
    for (const [, resolve] of pendingCalls) {
      resolve({ text: reason, isError: true })
    }
    pendingCalls.clear()
  }

  const requestCancel = () => {
    if (userCancelRequested || finished) return
    userCancelRequested = true
    pendingClaim?.resolve(false)
    client?.cancelPendingServerRequests()
    cancelPendingCalls()
    if (sessionId && promptSent && !finished) {
      client?.notify('session/cancel', { sessionId })
    }
  }

  let shutdownDeadline
  let closing
  const closeResources = () => closing ??= (async () => {
    control?.close()
    if (req.controlSocket) fs.rmSync(req.controlSocket, { force: true })
    await client?.close(shutdownDeadline === undefined ? undefined : shutdownDeadline - performance.now())
  })()

  const stop = async () => {
    if (shutdownDeadline !== undefined) return
    shutdownDeadline = performance.now() + STOP_TIMEOUT_MS
    requestCancel()
    await Promise.race([promptDone, new Promise(r => setTimeout(r, CANCEL_GRACE_MS).unref())])
    await closeResources()
    process.exit(130)
  }
  for (const sig of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(sig, stop)
  process.stdout.on('error', stop)

  if (req.controlSocket) {
    fs.mkdirSync(path.dirname(req.controlSocket), { recursive: true, mode: 0o700 })
    fs.rmSync(req.controlSocket, { force: true })
    control = http.createServer(async (request, response) => {
      const reply = (status, payload) => {
        if (response.destroyed) return
        response.writeHead(status, { 'content-type': 'application/json' })
        response.end(JSON.stringify(payload))
      }
      try {
        request.setEncoding('utf8')
        let body = ''
        for await (const chunk of request) body += chunk
        if (response.destroyed) return
        const data = JSON.parse(body || '{}')
        if (request.url === '/steer') {
          if (finished || userCancelRequested) {
            return reply(409, { ok: false, reason: 'agy already finished' })
          }
          const text = String(data.text ?? '')
          if (!promptSent) {
            early.push(text)
            return reply(202, { ok: true, queued: true })
          }
          if (steerMode === 'interrupt-and-resend') {
            if (preemptCount >= MAX_PREEMPTS) {
              return reply(409, { ok: false, reason: 'agy reached the mid-turn redirect limit', deferToNextTurn: true })
            }
            preemptiveSteers.push(text)
            if (!preempting) {
              preempting = true
              client?.cancelPendingServerRequests()
              cancelPendingCalls('Preempted by new message from Claude')
              client?.notify('session/cancel', { sessionId })
            }
            return reply(200, { ok: true, preempting: true })
          }
          return reply(409, { ok: false, reason: 'agy cannot take messages mid-turn', deferToNextTurn: true })
        }
        if (request.url === '/interrupt') {
          requestCancel()
          return reply(200, { ok: true })
        }
        if (request.url === '/session-claim') {
          if (!pendingClaim || data.threadId !== pendingClaim.threadId) {
            return reply(404, { ok: false, reason: 'unknown session claim' })
          }
          pendingClaim.resolve(data.granted === true)
          return reply(200, { ok: true })
        }
        if (request.url === '/outbound-call') {
          if (userCancelRequested || preempting || finished) return reply(409, { ok: false, reason: 'agy turn is no longer taking tool calls' })
          const callId = `agy-call-${++callSeq}`
          const answerPromise = new Promise(resolve => {
            pendingCalls.set(callId, resolve)
            response.once('close', () => {
              if (pendingCalls.delete(callId)) resolve()
            })
          })
          emit({
            type: 'call',
            callId,
            tool: String(data.tool ?? ''),
            arguments: data.arguments ?? {},
          })
          const result = await answerPromise
          return reply(200, result)
        }
        if (request.url === '/tool-result') {
          const resolve = pendingCalls.get(data.callId)
          if (!resolve) return reply(404, { ok: false, reason: 'unknown callId' })
          pendingCalls.delete(data.callId)
          resolve({ text: String(data.text ?? ''), isError: Boolean(data.isError) })
          return reply(200, { ok: true })
        }
        if (request.url === '/question-answer') {
          const { status, reason } = questions.answer(data?.questionId, data?.answer)
          return reply(status, reason ? { ok: false, reason } : { ok: true })
        }
        reply(404, { ok: false })
      } catch (err) {
        reply(500, { ok: false, reason: err.message })
      }
    })
    await new Promise(resolve => control.listen(req.controlSocket, resolve))
  }
  emit({ type: 'ready' })

  const claimSession = async threadId => {
    if (userCancelRequested) return false
    if (!req.claimSession) return true
    if (!control) throw new Error('agy session ownership requires a control socket')
    let timer
    return new Promise((resolve, reject) => {
      timer = setTimeout(() => reject(new Error('timed out waiting for agy session ownership')), 10_000)
      pendingClaim = { threadId, resolve }
      emit({ type: 'session-claim', threadId })
    }).finally(() => {
      clearTimeout(timer)
      pendingClaim = undefined
    })
  }

  try {
    mapper = new AcpMapper({ permission, replaying: true })
    client = new AcpClient(agyPath, agyArgs, cwd, {
      onNotification: (method, params) => {
        if (method !== 'session/update') return
        if (sessionId && params?.sessionId && params.sessionId !== sessionId) return
        for (const ev of mapper.onUpdate(params?.update)) emit(ev)
      },
      onRequest: async (method, params, signal) => {
        if (method === 'elicitation/create') {
          if (!req.controlSocket || params.mode !== 'form') {
            return { error: { code: -32602, message: 'This bridge only supports ACP form questions through Claude.' } }
          }
          if (userCancelRequested || preempting || finished) return { result: { action: 'cancel' } }
          if (!promptSent || params.sessionId !== sessionId) {
            return { error: { code: -32602, message: 'This bridge only accepts questions for the running AGY session.' } }
          }
          const question = elicitationQuestion(params)
          if (!question) return { error: { code: -32602, message: 'Unsupported AGY form schema.' } }
          return { result: await questions.ask(question, signal) }
        }
        if (method !== 'session/request_permission') {
          return { error: { code: -32601, message: `cc-subagent-bridge does not handle ${method}` } }
        }
        if (userCancelRequested || preempting) {
          return { result: { outcome: { outcome: 'cancelled' } } }
        }
        const rawToolCall = params?.toolCall ?? {}
        const merged = mapper.mergeToolCall(rawToolCall) ?? rawToolCall
        const decision = decidePermission(permission, merged, params?.options ?? [], cwd)
        if (!decision.allowed) {
          mapper.markDeclined(merged.toolCallId, merged.title || merged.kind)
        }
        return { result: decision.response }
      },
    })

    const initRes = await client.request(
      'initialize',
      {
        protocolVersion: 1,
        clientCapabilities: {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          ...(req.controlSocket ? { elicitation: { form: {} } } : {}),
        },
        clientInfo: { name: 'cc-subagent-bridge', version: VERSION },
      },
      30_000,
    )

    const caps = initRes?.agentCapabilities ?? {}
    const sessionCaps = caps.sessionCapabilities ?? caps.session_capabilities ?? {}
    const supportsResume = Boolean(sessionCaps.resume)
    const supportsLoad = Boolean(caps.loadSession ?? caps.load_session ?? sessionCaps.load)

    const mcpServerPath = path.resolve(import.meta.dirname, 'agy/mcp-bridge-server.mjs')
    const mcpServers =
      req.claudeTools && req.controlSocket
        ? [{ name: 'cc-bridge', command: process.execPath, args: [mcpServerPath, '--socket', req.controlSocket], env: [] }]
        : []

    const existing = req.sessionId
      ? findSessionById(req.sessionId, req.storePath)
      : req.reuseName && req.name
        ? findSession(cwd, req.name, req.storePath)
        : undefined
    const targetSessionId = req.sessionId || existing?.sessionId
    let openRes
    let created = false
    let resumed = false
    let resolvedName = existing?.name ?? null

    if (targetSessionId) {
      if (supportsResume || supportsLoad) {
        if (await claimSession(targetSessionId)) {
          const method = supportsResume ? 'session/resume' : 'session/load'
          try {
            openRes = await client.request(method, { sessionId: targetSessionId, cwd, mcpServers }, 60_000)
            sessionId = openRes?.sessionId || targetSessionId
            if (sessionId !== targetSessionId && !await claimSession(sessionId)) {
              throw new Error(`agy session ${sessionId} is in use by another agent`)
            }
            resumed = true
          } catch (err) {
            assertActive()
            if (classifyError(err, client.stderr).halt || !isSessionNotFoundError(err)) throw err
            await removeSession(targetSessionId, req.storePath)
            emit({
              type: 'note',
              text: `previous agy session ${targetSessionId} no longer exists; started a new one (its context is not carried over)`,
            })
          }
        } else {
          if (req.sessionId || userCancelRequested) {
            throw new Error(`agy session ${targetSessionId} is in use by another agent`)
          }
          emit({ type: 'note', text: `agy session ${targetSessionId} is in use by another agent; starting a new one` })
        }
      } else {
        emit({
          type: 'note',
          text: `previous agy session ${targetSessionId} could not be resumed; started a new one (its context is not carried over)`,
        })
      }
    }

    if (!openRes) {
      assertActive()
      openRes = await client.request('session/new', { cwd, mcpServers }, 60_000)
      sessionId = openRes.sessionId
      if (!await claimSession(sessionId)) throw new Error(`agy session ${sessionId} is in use by another agent`)
      created = true
      resumed = false
    }

    assertActive()
    mapper.endReplay()

    const { effectiveModel, effectiveEffort, reportEffort } = await applySessionConfig(client, sessionId, openRes, req, created, existing, assertActive)
    assertActive()
    const configuration = { model: effectiveModel ?? undefined, effort: effectiveEffort }

    if (created) {
      const baseName = req.name || existing?.name || `claude-subagent-${String(sessionId).slice(0, 8)}`
      resolvedName = await claimName(cwd, baseName, sessionId, configuration, req.storePath)
    } else {
      await touchSession(sessionId, configuration, req.storePath)
      if (!resolvedName && req.name) resolvedName = req.name
    }

    assertActive()
    emit({
      type: 'thread',
      threadId: sessionId,
      name: resolvedName,
      resumed,
      model: effectiveModel,
      effort: reportEffort,
      sandbox,
      permission,
    })

    const earlyTexts = early.splice(0)
    for (const text of earlyTexts) emit({ type: 'steered', text })

    let currentBlocks = []
    if (created && req.roleInstructions) currentBlocks.push({ type: 'text', text: req.roleInstructions })
    currentBlocks.push({ type: 'text', text: req.input })
    for (const text of earlyTexts) currentBlocks.push({ type: 'text', text })

    let originalInput = [req.input, ...earlyTexts].filter(Boolean).join('\n\n')
    const redirects = []
    let promptRes
    let lastUsage = null
    const totalUsage = {
      inputTokens: 0,
      cachedInputTokens: 0,
      cacheWriteInputTokens: 0,
      outputTokens: 0,
      reasoningOutputTokens: 0,
    }

    for (;;) {
      promptSent = true
      promptRes = await client.request('session/prompt', { sessionId, prompt: currentBlocks }, null)
      client.cancelPendingServerRequests()
      const mappedUsage = mapUsage(promptRes?.usage)
      if (mappedUsage) {
        lastUsage = mappedUsage
        emit({ type: 'usage', last: mappedUsage })
        totalUsage.inputTokens += mappedUsage.inputTokens
        totalUsage.cachedInputTokens += mappedUsage.cachedInputTokens
        totalUsage.cacheWriteInputTokens += mappedUsage.cacheWriteInputTokens
        totalUsage.outputTokens += mappedUsage.outputTokens
        totalUsage.reasoningOutputTokens += mappedUsage.reasoningOutputTokens
      }
      if (preempting && !userCancelRequested) {
        preemptCount++
        preempting = false
        const steered = preemptiveSteers.splice(0)
        for (const ev of mapper.flushInterruptedTools()) emit(ev)
        for (const text of steered) emit({ type: 'steered', text })
        if (promptRes?.stopReason === 'cancelled') {
          redirects.push(...steered)
          const combined =
            '[Interrupted and redirected by Claude mid-turn]\n\n' +
            `Original task (interrupted before completion):\n${originalInput}\n\n` +
            `New instructions from Claude (in order received):\n${redirects.join('\n\n')}\n\n` +
            'Continue in this same session, prioritizing the latest instructions while keeping relevant parts of the original task.'
          currentBlocks = [{ type: 'text', text: combined }]
        } else {
          originalInput = steered.join('\n\n')
          redirects.length = 0
          currentBlocks = steered.map(text => ({ type: 'text', text }))
        }
        continue
      }
      break
    }
    finished = true

    const fin = mapper.finish()
    for (const ev of fin.events) emit(ev)

    const stopReason = promptRes?.stopReason
    let status = 'completed'
    let error = null
    const warnings = [...fin.warnings]
    if (userCancelRequested || stopReason === 'cancelled') {
      status = 'interrupted'
    } else if (stopReason === 'refusal') {
      status = 'failed'
      error = 'agy refused the request'
    } else if (stopReason === 'max_tokens' || stopReason === 'max_turn_requests') {
      warnings.push(`⚠ agy stopped early: ${stopReason}`)
    }

    emit({ type: 'final', status, text: fin.text, error, warnings, usage: lastUsage ? totalUsage : null })
  } catch (err) {
    finished = true
    const fin = mapper ? mapper.finish() : { events: [], text: '', warnings: [] }
    for (const ev of fin.events) emit(ev)

    if (userCancelRequested) {
      emit({ type: 'final', status: 'interrupted', text: fin.text, error: null, warnings: fin.warnings, usage: null })
    } else {
      const classified = classifyError(err, client?.stderr ?? '')
      if (classified.halt) {
        emit({
          type: 'final',
          status: 'failed',
          text: fin.text,
          error: classified.message,
          warnings: fin.warnings,
          halt: true,
          usage: null,
        })
      } else if (promptSent) {
        emit({
          type: 'final',
          status: 'failed',
          text: fin.text,
          error: classified.message,
          warnings: fin.warnings,
          usage: null,
        })
      } else {
        emit({ type: 'error', message: classified.message })
        process.exitCode = 1
      }
    }
  } finally {
    client?.cancelPendingServerRequests()
    cancelPendingCalls('AGY helper ended before responding')
    resolvePromptDone()
    await closeResources()
  }
}

async function list(req) {
  try {
    const rows = listSessions(req.cwd || process.cwd(), req.prefix ?? 'claude-subagent-', req.limit ?? 50, req.storePath)
    emit({
      type: 'sessions',
      data: rows.map(s => ({ sessionId: s.sessionId, name: s.name, model: s.model, updatedAt: s.updatedAt })),
    })
  } catch (err) {
    emit({ type: 'error', message: err.message })
    process.exitCode = 1
  }
}

async function usage(req) {
  const agyPath = req.agyPath || 'agy'
  const cwd = req.cwd || process.cwd()
  try {
    const text = await new Promise((resolve, reject) => {
      const child = spawn(agyPath, ['usage'], { cwd, stdio: ['ignore', 'pipe', 'pipe'], shell: false, env: process.env })
      let out = ''
      let errOut = ''
      const timer = setTimeout(() => {
        try {
          child.kill('SIGKILL')
        } catch {}
        reject(new Error('agy usage timed out'))
      }, 20_000)
      child.stdout.setEncoding('utf8').on('data', d => {
        out += d
      })
      child.stderr.setEncoding('utf8').on('data', d => {
        errOut += d
      })
      child.on('error', e => {
        clearTimeout(timer)
        reject(e)
      })
      child.on('close', code => {
        clearTimeout(timer)
        if (code === 0) resolve(out.trim())
        else reject(new Error(errOut.trim() || `agy usage exited with ${code}`))
      })
    })
    const clipped = text.length > USAGE_LIMIT ? text.slice(0, USAGE_LIMIT) + '…' : text
    emit({ type: 'usage', text: clipped })
  } catch (err) {
    emit({ type: 'error', message: err.message })
    process.exitCode = 1
  }
}

const req = JSON.parse(await readStdin())
const ops = { run, list, usage }
if (!ops[req.op]) {
  emit({ type: 'error', message: `unknown op ${req.op}` })
  process.exit(2)
}
await ops[req.op](req)
