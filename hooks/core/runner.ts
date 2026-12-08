import type { ProcessSpawnChunk } from 'claude-code'
import type { $, BackendAdapter, HelperEvent, ThreadInfo } from './types'

/**
 * A helper process running one backend turn. The agent's steps read it in
 * turn, each pulling the stream itself: a pull is the engine's call in
 * flight, so a long wait on the helper costs no step its time budget.
 */
export class Runner {
  private queue: HelperEvent[] = []
  private buffer = ''
  private readonly pieces: AsyncIterator<ProcessSpawnChunk>
  // A cancelled tool wait must leave its pending chunk available to the next step.
  private pending?: Promise<IteratorResult<ProcessSpawnChunk>>
  private cancellation?: Promise<void>
  ready = false
  ended = false
  deferSteers = false
  steerInFlight = false
  unconfirmedSteers = 0
  stderr = ''
  thread: ThreadInfo | undefined
  settings?: unknown

  constructor(
    private stream: ReturnType<$['process']['spawn']>,
    readonly socket: string,
    private onReady: () => void,
  ) {
    this.pieces = (stream as AsyncIterable<ProcessSpawnChunk>)[Symbol.asyncIterator]()
  }

  private read(piece: ProcessSpawnChunk) {
    if (piece.stream === 'stderr') {
      this.stderr = (this.stderr + piece.text).slice(-2000)
      return
    }
    const data = this.buffer + piece.text
    let start = 0
    for (let nl = data.indexOf('\n', this.buffer.length); nl >= 0; nl = data.indexOf('\n', start)) {
      const line = data.slice(start, nl)
      start = nl + 1
      let event: HelperEvent
      try {
        event = JSON.parse(line)
      } catch {
        continue
      }
      if (event.type === 'ready') {
        this.ready = true
        this.onReady()
      } else {
        this.queue.push(event)
      }
    }
    this.buffer = data.slice(start)
  }

  private async pull(signal: AbortSignal) {
    if (signal.aborted) throw new Error('aborted')
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    aborted.catch(() => undefined)
    try {
      const pulled = await Promise.race([this.pending ??= this.pieces.next(), aborted])
      this.pending = undefined
      if (pulled.done) this.ended = true
      else this.read(pulled.value)
    } catch (err) {
      if (signal.aborted) throw err
      this.queue.push({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      void this.stop()
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** Every event so far, waiting for one when there is none; [] once the helper ended. */
  async take(signal: AbortSignal): Promise<HelperEvent[]> {
    while (this.queue.length === 0 && !this.ended) await this.pull(signal)
    const events = this.queue
    this.queue = []
    return events
  }

  async takeCommand(id: string, signal: AbortSignal): Promise<HelperEvent | 'waiting-for-message' | undefined> {
    let index = 0
    for (;;) {
      let terminal = false
      let needsMessage = false
      for (; index < this.queue.length; index++) {
        const event = this.queue[index]!
        if (event.type === 'command' && event.id === id) return this.queue.splice(index, 1)[0]
        if (event.type === 'question' || event.type === 'call') needsMessage = true
        if (event.type === 'final' || event.type === 'error') terminal = true
      }
      if (this.ended || terminal) return undefined
      if (needsMessage) return 'waiting-for-message'
      await this.pull(signal)
    }
  }

  putBack(events: HelperEvent[]) {
    this.queue.unshift(...events)
  }

  async finish() {
    if (this.ended) return this.cancellation
    this.ended = true
    try {
      while (!(await this.pieces.next()).done) { /* Drain terminal helper output. */ }
    } catch {
      await this.stop()
    }
  }

  stop() {
    this.ended = true
    return this.cancellation ??= (this.stream as unknown as AsyncGenerator<unknown, unknown, unknown>).return(undefined).then(() => undefined, () => undefined)
  }
}

export async function controlSocket($: $): Promise<string> {
  const runtime = await $.env.get('XDG_RUNTIME_DIR')
  const suffix = `/ccsb-${crypto.randomUUID()}/ctl.sock`
  // macOS reserves one byte of its 104-byte socket path for the terminator.
  const candidate = `${runtime}${suffix}`
  return runtime && new TextEncoder().encode(candidate).length <= 103 ? candidate : `/tmp${suffix}`
}

export function helperArgv($: $, adapter: Pick<BackendAdapter, 'helperPath'>): string[] {
  return ['node', `${$.plugin.root}/${adapter.helperPath}`]
}

export async function post($: $, socket: string, route: string, body: unknown) {
  try {
    return await $.http.fetch(`http://bridge${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      socketPath: socket,
    })
  } catch {
    return { status: 0, text: '' }
  }
}
