import { once } from 'node:events'
import fs from 'node:fs'
import http from 'node:http'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { setTimeout as delay } from 'node:timers/promises'

export function watchChildTransport(client, { pipeError, exitError }) {
  const { child, pending } = client
  let pipeTimer
  let disconnect
  client.fatalError = null
  client.disconnected = new Promise(resolve => { disconnect = resolve })
  client.stderr = ''
  child.stderr.setEncoding('utf8').on('data', chunk => {
    client.stderr = (client.stderr + chunk).slice(-4000)
  })

  const fail = err => {
    if (client.fatalError) return
    clearTimeout(pipeTimer)
    client.fatalError = err
    disconnect(err)
    for (const { timer, reject } of pending.values()) {
      clearTimeout(timer)
      reject(err)
    }
    pending.clear()
  }
  const failExit = (code, signal) => fail(exitError(code, signal))
  client.failPipe = detail => {
    if (client.fatalError || pipeTimer) return
    // Let close drain stderr, with a deadline if another process holds a pipe open.
    pipeTimer = setTimeout(() => {
      const { exitCode, signalCode } = child
      if (exitCode !== null || signalCode !== null) failExit(exitCode, signalCode)
      else fail(pipeError(detail))
    }, 50).unref()
  }
  child.on('error', fail)
  child.once('close', failExit)
  client.exited = new Promise(resolve => {
    child.once('exit', (code, signal) => {
      client.failPipe(`exited (${signal ?? code})`)
      resolve()
    })
    child.on('error', () => {
      if (!child.pid) resolve()
    })
  })
}

export function readJsonLines(input, onMessage) {
  const lines = createInterface({ input })
  lines.on('line', line => {
    let message
    try {
      message = JSON.parse(line)
    } catch {
      return
    }
    if (message && typeof message === 'object') onMessage(message)
  })
  return lines
}

export function listenControl(socket, onRequest) {
  const dir = path.dirname(socket)
  fs.mkdirSync(dir, { mode: 0o700 })
  const connections = new Set()
  const server = http.createServer(async (request, response) => {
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
      await onRequest(request.url, data, reply, response)
    } catch (err) {
      reply(500, { ok: false, reason: err.message })
    }
  })
  server.on('connection', connection => {
    connections.add(connection)
    connection.once('close', () => connections.delete(connection))
  })
  const ready = (async () => {
    await once(server.listen(socket), 'listening')
    fs.chmodSync(socket, 0o600)
  })()
  return {
    ready,
    async close(closeBackend) {
      const closed = new Promise(resolve => server.close(resolve))
      try {
        await closeBackend()
      } finally {
        for (const connection of connections) connection.destroy()
        await closed
        // Node has unlinked the socket by this point.
        try {
          fs.rmdirSync(dir)
        } catch (err) {
          if (err.code !== 'ENOENT') console.error(err.message)
        }
      }
    },
  }
}

export function emit(event) {
  try {
    process.stdout.write(JSON.stringify(event) + '\n')
  } catch {}
}

export async function runOperation(ops) {
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  const req = JSON.parse(text)
  if (Object.hasOwn(ops, req.op)) await ops[req.op](req)
  else {
    emit({ type: 'error', message: `unknown op ${req.op}` })
    process.exitCode = 2
  }
}

export function truncateCommandOutput(text) {
  const limit = 30_000
  return text.length > limit ? text.slice(0, limit) + '\n… (output truncated)' : text
}

export function steerWarnings(notSubmitted, unknown) {
  const warnings = []
  if (notSubmitted) warnings.push(`Accepted steer messages not submitted: ${notSubmitted}.`)
  if (unknown) warnings.push(`Accepted steer messages with unknown submission result: ${unknown}.`)
  return warnings
}

export async function withDirLock(lockDir, task, { staleMs = 30_000, maxWaitMs = 10_000, timeoutMessage } = {}) {
  fs.mkdirSync(path.dirname(lockDir), { recursive: true, mode: 0o700 })
  const deadline = performance.now() + maxWaitMs
  for (;;) {
    try {
      fs.mkdirSync(lockDir, { mode: 0o700 })
      break
    } catch (err) {
      if (err.code !== 'EEXIST') throw err
      try {
        if (Date.now() - fs.statSync(lockDir).mtimeMs > staleMs) {
          fs.rmSync(lockDir, { recursive: true, force: true })
          continue
        }
      } catch {}
      const remaining = deadline - performance.now()
      if (remaining <= 0) {
        throw new Error(timeoutMessage ?? `Timed out waiting for lock at ${lockDir}`)
      }
      await delay(Math.min(50 + Math.random() * 100, Math.max(1, remaining)))
    }
  }
  try {
    return await task()
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true })
  }
}
