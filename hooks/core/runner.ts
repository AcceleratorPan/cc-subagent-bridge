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
  private pieces: AsyncIterator<ProcessSpawnChunk>
  ready = false
  ended = false
  stderr = ''
  thread: ThreadInfo | undefined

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
    this.buffer += piece.text
    for (let nl = this.buffer.indexOf('\n'); nl >= 0; nl = this.buffer.indexOf('\n')) {
      const line = this.buffer.slice(0, nl)
      this.buffer = this.buffer.slice(nl + 1)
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
  }

  private async pull(signal: AbortSignal) {
    let onAbort: () => void = () => undefined
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new Error('aborted'))
      if (signal.aborted) reject(new Error('aborted'))
      signal.addEventListener('abort', onAbort, { once: true })
    })
    aborted.catch(() => undefined)
    try {
      const pulled = await Promise.race([this.pieces.next(), aborted])
      if (pulled.done) this.ended = true
      else this.read(pulled.value)
    } catch (err) {
      if (signal.aborted) throw err
      this.queue.push({ type: 'error', message: err instanceof Error ? err.message : String(err) })
      this.ended = true
    } finally {
      signal.removeEventListener('abort', onAbort)
    }
  }

  /** Every event so far, waiting for one when there is none; [] once the helper ended. */
  async take(signal: AbortSignal): Promise<HelperEvent[]> {
    while (this.queue.length === 0 && !this.ended) await this.pull(signal)
    return this.queue.splice(0)
  }

  async takeMatching(match: (e: HelperEvent) => boolean, signal: AbortSignal): Promise<HelperEvent | undefined> {
    for (;;) {
      const index = this.queue.findIndex(match)
      if (index >= 0) return this.queue.splice(index, 1)[0]
      if (this.ended || this.queue.some(event => event.type === 'final' || event.type === 'error')) return undefined
      await this.pull(signal)
    }
  }

  putBack(events: HelperEvent[]) {
    this.queue.unshift(...events)
  }

  stop() {
    this.ended = true
    void (this.stream as unknown as AsyncGenerator<unknown, unknown, unknown>).return(undefined)
  }
}

export async function controlSocket($: $, agentId: string): Promise<string> {
  const runtime = (await $.env.get('XDG_RUNTIME_DIR')) || '/tmp'
  return `${runtime}/${$.plugin.name}/${agentId}.sock`
}

export function helperArgv($: $, adapter: Pick<BackendAdapter, 'helperPath'>): string[] {
  return ['node', `${$.plugin.root}/${adapter.helperPath}`]
}

export async function post($: $, socket: string, route: string, body: unknown): Promise<number> {
  try {
    const sent = await $.http.fetch(`http://bridge${route}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body),
      socketPath: socket,
    })
    return sent.status
  } catch {
    return 0
  }
}
