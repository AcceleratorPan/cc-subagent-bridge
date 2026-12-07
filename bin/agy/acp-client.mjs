import { spawn } from 'node:child_process'
import { createInterface } from 'node:readline'
import { assertNoAgentFlag } from './args.mjs'

export class AcpClient {
  constructor(agyPath, args, cwd, { onNotification, onRequest } = {}) {
    const safeArgs = assertNoAgentFlag([...args])
    this.nextId = 1
    this.pending = new Map()
    this.pendingServerRequests = new Map()
    this.onNotification = onNotification
    this.onRequest = onRequest
    this.stderr = ''
    this.closed = false
    this.fatalError = null

    this.child = spawn(agyPath, safeArgs, {
      cwd,
      stdio: ['pipe', 'pipe', 'pipe'],
      shell: false,
      env: process.env,
    })

    this.onExitHook = () => {
      try {
        this.child.kill('SIGKILL')
      } catch {}
    }
    process.on('exit', this.onExitHook)

    this.child.stderr.setEncoding('utf8').on('data', chunk => {
      this.stderr = (this.stderr + chunk).slice(-4000)
    })

    let pipeTimer
    let disconnect
    this.disconnected = new Promise(resolve => { disconnect = resolve })
    const rejectAll = err => {
      if (this.fatalError) return
      clearTimeout(pipeTimer)
      this.fatalError = err
      for (const { timer, reject } of this.pending.values()) {
        if (timer) clearTimeout(timer)
        reject(this.fatalError)
      }
      this.pending.clear()
      disconnect()
    }
    const rejectExit = (code, signal) => rejectAll(Object.assign(
      new Error(`agy acp exited (${signal ?? code})`),
      { exitCode: code, signal, stderrTail: this.stderr },
    ))
    this.failPipe = detail => {
      if (this.fatalError || pipeTimer) return
      // Drain stderr on exit, but bound the wait if a process still holds a pipe open.
      pipeTimer = setTimeout(() => {
        const { exitCode, signalCode } = this.child
        if (exitCode !== null || signalCode !== null) rejectExit(exitCode, signalCode)
        else rejectAll(Object.assign(new Error(detail), { stderrTail: this.stderr, transportClosed: true }))
      }, 50).unref()
    }
    this.child.stdin.on('error', err => this.failPipe(err.message))

    this.exited = new Promise(resolve => {
      this.child.once('exit', (code, signal) => {
        process.removeListener('exit', this.onExitHook)
        this.failPipe('agy acp exited')
        resolve({ code, signal })
      })
      this.child.on('error', err => {
        rejectAll(err)
        if (!this.child.pid) {
          process.removeListener('exit', this.onExitHook)
          resolve()
        }
      })
    })
    this.child.once('close', rejectExit)

    this.rl = createInterface({ input: this.child.stdout })
    this.rl.on('line', line => this.onLine(line))
    this.rl.on('close', () => {
      if (!this.closed) this.failPipe('agy acp stdout closed unexpectedly')
    })
  }

  onLine(line) {
    if (!line.trim()) return
    let msg
    try {
      msg = JSON.parse(line)
    } catch {
      return
    }
    if (msg.id !== undefined && msg.method === undefined) {
      const waiter = this.pending.get(msg.id)
      if (!waiter) return
      this.pending.delete(msg.id)
      if (waiter.timer) clearTimeout(waiter.timer)
      if (msg.error) {
        const err = Object.assign(new Error(msg.error.message ?? JSON.stringify(msg.error)), {
          rpcError: msg.error,
          stderrTail: this.stderr,
        })
        waiter.reject(err)
      } else {
        waiter.resolve(msg.result)
      }
      return
    }

    if (msg.id !== undefined && msg.method !== undefined) {
      let settled = false
      const reply = answer => {
        if (settled) return
        settled = true
        this.pendingServerRequests.delete(msg.id)
        if (answer?.error) this.send({ jsonrpc: '2.0', id: msg.id, error: answer.error })
        else this.send({ jsonrpc: '2.0', id: msg.id, result: answer?.result ?? answer })
      }
      const cancellation = msg.method === 'elicitation/create' ? new AbortController() : undefined
      this.pendingServerRequests.set(msg.id, { method: msg.method, reply, cancellation })

      if (!this.onRequest) {
        reply({ error: { code: -32601, message: `Method not found: ${msg.method}` } })
        return
      }
      Promise.resolve(this.onRequest(msg.method, msg.params ?? {}, cancellation?.signal))
        .catch(err => ({ error: { code: -32000, message: err instanceof Error ? err.message : String(err) } }))
        .then(answer => reply(answer))
      return
    }

    if (msg.method === '$/cancel_request') {
      this.pendingServerRequests.get(msg.params?.requestId)?.cancellation?.abort()
    } else if (msg.method !== undefined) {
      this.onNotification?.(msg.method, msg.params ?? {})
    }
  }

  send(message, onWriteError) {
    try {
      if (this.closed || !this.child.stdin.writable) throw new Error('agy acp stdin is not writable')
      this.child.stdin.write(JSON.stringify(message) + '\n', onWriteError)
    } catch (err) {
      onWriteError?.(err)
    }
  }

  notify(method, params) {
    this.send({ jsonrpc: '2.0', method, params })
  }

  request(method, params, timeoutMs = 30_000) {
    if (this.fatalError) return Promise.reject(this.fatalError)
    if (this.closed) return Promise.reject(new Error('agy acp stdin is not writable'))
    const id = this.nextId++
    return new Promise((resolve, reject) => {
      const timer = timeoutMs
        ? setTimeout(() => {
            this.pending.delete(id)
            reject(Object.assign(new Error(`ACP request timeout after ${timeoutMs}ms: ${method}`), { stderrTail: this.stderr }))
          }, timeoutMs)
        : null
      this.pending.set(id, { timer, resolve, reject })
      this.send({ jsonrpc: '2.0', id, method, params }, err => {
        if (err && this.pending.has(id)) this.failPipe(err.message)
      })
    })
  }

  cancelPendingServerRequests() {
    for (const { method, reply, cancellation } of [...this.pendingServerRequests.values()]) {
      if (method === 'session/request_permission') {
        reply({ result: { outcome: { outcome: 'cancelled' } } })
      } else if (cancellation) {
        cancellation.abort()
        reply({ result: { action: 'cancel' } })
      } else {
        reply({ error: { code: -32000, message: 'Cancelled' } })
      }
    }
  }

  close(timeoutMs = 4000) {
    if (this.closing) return this.closing
    this.closed = true
    try {
      this.child.stdin.end()
    } catch {}
    const killTimer = setTimeout(() => {
      try {
        this.child.kill('SIGTERM')
      } catch {}
    }, Math.min(500, Math.max(0, timeoutMs - 500)))
    const hardTimer = setTimeout(() => {
      try {
        this.child.kill('SIGKILL')
      } catch {}
    }, Math.max(0, timeoutMs - 500))
    killTimer.unref()
    hardTimer.unref()
    let raceTimer
    this.closing = Promise.race([
      Promise.all([this.exited, this.disconnected]),
      new Promise(r => {
        raceTimer = setTimeout(r, Math.max(0, timeoutMs))
        raceTimer.unref()
      }),
    ]).finally(() => {
      clearTimeout(raceTimer)
      clearTimeout(killTimer)
      clearTimeout(hardTimer)
    })
    return this.closing
  }
}
