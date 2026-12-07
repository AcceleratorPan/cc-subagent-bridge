import type { EngineInterface, TurnStepChunk, TurnStepResult } from 'claude-code'

export type $ = EngineInterface
export type HelperEvent = { type: string; [key: string]: unknown }
export type StepAnswer = AsyncGenerator<TurnStepChunk, TurnStepResult | void>

/** Core reads only threadId/name/model; any remaining fields belong to the adapter. */
export type ThreadInfo = { threadId: string; name: string | null; model?: string | null; [key: string]: unknown }
/** Text, error, usage and warnings are interpreted by adapter.formatReport. */
export type FinalInfo = { status: string; halt?: boolean; deferredSteers?: string[]; [key: string]: unknown }

export type SpawnFacts = {
  backend: string
  description: string
  permissionMode?: string
  cwd?: string
  effort?: string
}

/** Result of adapter.parseIntent: Core reads only requestedName/fresh/body; directive is opaque to Core. */
export type RunIntent = {
  body: string
  requestedName?: string
  fresh: boolean
  directive: unknown
}

export type RunContext = {
  agentId: string
  options: Record<string, unknown>
  intent: RunIntent
  rawInput: string
  facts: SpawnFacts
  description: string
  cwd: string
  socket: string
  continuing: boolean
  threadId?: string
  previousSettings?: unknown
  forceFresh: boolean
  agentEffort?: string
}

export type CommandContext = {
  options: Record<string, unknown>
  args: string
  cwd: string
  /** Runs a one-shot helper op via $.process.run and returns parsed JSONL events; throws on error event. */
  runHelper(op: string, payload: Record<string, unknown>, timeoutMs?: number): Promise<HelperEvent[]>
  /** Enabled plugins listed after this plugin (they do not see mirrored tool calls). */
  pluginsAfter: string[]
}

export interface BackendAdapter {
  readonly id: string
  readonly agentName: string
  readonly label: string
  readonly helperPath: string
  readonly callPrefix: string
  readonly reportTag: string
  readonly agentTools: readonly string[]
  readonly outboundTools: Readonly<Record<string, string>>
  readonly command: { name: string; description: string; argumentHint?: string }

  describeAgent(options: Record<string, unknown>): string
  fallbackPrompt(): string
  parseIntent(input: string): RunIntent
  /** Pure synchronous builder (no I/O) for easy unit testing. */
  buildRunRequest(ctx: RunContext): Record<string, unknown>
  continuationSettings?(request: Record<string, unknown>): unknown
  threadNotice(thread: ThreadInfo, sessionName: string | undefined): string
  formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string
  threadIdFromReport(report: string | undefined): string | undefined
  /** Handles `/<name>`; the `order` subcommand is handled centrally by Core. */
  runCommand(ctx: CommandContext): Promise<{ text: string }>
}
