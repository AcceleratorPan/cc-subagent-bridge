import type { RunContext, RunIntent, ThreadInfo, TokenUsage } from '../core/types'

export const NAME_PREFIX = 'claude-subagent-'
export const REPORT_TAG = '[cc-subagent-bridge]'
export const SANDBOXES = ['read-only', 'workspace-write', 'danger-full-access'] as const
export type Sandbox = (typeof SANDBOXES)[number]

export const agentTools = {
  agentTools: ['Bash', 'Edit', 'Write', 'SendMessage'],
  outboundTools: { send_message: 'SendMessage' },
} as const

const isSet = (value: string | undefined): value is string => value !== undefined && value !== '' && value !== 'inherit'
export const showOption = (value: string | undefined, fallback: string): string => (isSet(value) ? value : fallback)

export type BaseDirective<E extends string, S extends Sandbox = Sandbox> = {
  model?: string
  name?: string
  effort?: E
  sandbox?: S
  fresh?: boolean
}

export function parseDirectiveLine<
  E extends string,
  S extends Sandbox,
  D extends BaseDirective<E, S> = BaseDirective<E, S>,
>(
  text: string,
  pattern: RegExp,
  efforts: readonly E[],
  sandboxes: readonly S[],
  extra?: (key: string, value: string, directive: D) => void,
): { directive: D; body: string } {
  const match = pattern.exec(text)
  if (!match) return { directive: {} as D, body: text }
  const directive = {} as D
  for (const token of (match[1] ?? '').trim().split(/\s+/).filter(Boolean)) {
    const [rawKey = '', ...rest] = token.split('=')
    const key = rawKey.toLowerCase()
    const value = rest.join('=')
    if (key === 'new' && value === '') directive.fresh = true
    else if (key === 'model' && value) directive.model = value
    else if (key === 'name' && value) directive.name = value
    else if (key === 'effort' && (efforts as readonly string[]).includes(value)) directive.effort = value as E
    else if (key === 'sandbox' && (sandboxes as readonly string[]).includes(value)) directive.sandbox = value as S
    else extra?.(key, value, directive)
  }
  return { directive, body: text.slice(match[0].length).replace(/^\s*\n/, '') }
}

export type ModelEffortSettings<E extends string> = {
  model?: string
  defaultModel?: string
  effort?: E
  effortStep?: -1 | 1
  defaultEffort?: E
}

export function resolveModelAndEffort<E extends string>(
  efforts: readonly E[],
  input: {
    defaultModel?: string
    defaultEffort?: string
    directiveModel?: string
    directiveEffort?: E
    agentEffort?: string
  },
): ModelEffortSettings<E> {
  const settings: ModelEffortSettings<E> = {}
  const defaultModel = input.defaultModel?.trim()
  if (input.directiveModel) settings.model = input.directiveModel
  else if (isSet(defaultModel)) settings.defaultModel = defaultModel

  if (isSet(input.defaultEffort) && (efforts as readonly string[]).includes(input.defaultEffort)) {
    settings.defaultEffort = input.defaultEffort as E
  }
  if (input.directiveEffort) settings.effort = input.directiveEffort
  else if (input.agentEffort === 'lower') settings.effortStep = -1
  else if (input.agentEffort === 'higher') settings.effortStep = 1
  else if (input.agentEffort && (efforts as readonly string[]).includes(input.agentEffort)) settings.effort = input.agentEffort as E
  return settings
}

/** A session-name slug: letters (any script), digits, hyphens and underscores. */
export function slug(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .match(/^.{0,48}/u)![0]
    .replace(/-$/, '')
}

export function sessionName(name: string): string {
  const bare = name.startsWith(NAME_PREFIX) ? name.slice(NAME_PREFIX.length) : name
  return NAME_PREFIX + (slug(bare) || 'agent')
}

export function runIntent({ directive, body }: { directive: { name?: string; fresh?: boolean }; body: string }): RunIntent {
  return { body, requestedName: directive.name !== undefined ? sessionName(directive.name) : undefined, fresh: Boolean(directive.fresh), directive }
}

export function runFields(ctx: RunContext) {
  const { requestedName, fresh, body } = ctx.intent
  const description = ctx.facts.description || ctx.description
  return {
    op: 'run',
    cwd: ctx.cwd,
    name: ctx.continuing ? undefined : requestedName ?? sessionName(slug(description) || ctx.agentId),
    reuseName: !ctx.continuing && requestedName !== undefined && !fresh && !ctx.forceFresh,
    claudeTools: true,
    input: body.trim() || ctx.rawInput,
    controlSocket: ctx.socket,
  }
}

const tokens = (n: number) => (n >= 1000 ? `${(n / 1000).toFixed(n >= 10000 ? 0 : 1)}k` : String(n))

export function sessionUsage(usage: TokenUsage, scope = 'session'): string {
  return `${scope} tokens ${tokens(usage.inputTokens)} in (${tokens(usage.cachedInputTokens)} cached) / ${tokens(usage.outputTokens)} out`
}

export function modelAndEffort(thread: ThreadInfo): string {
  return [thread.model, thread.effort].filter(Boolean).join('/')
}

export function lastFooterId(report: string | undefined, footer: RegExp): string | undefined {
  let id: string | undefined
  for (const match of (report ?? '').matchAll(footer)) id = match[1]
  return id
}

export function formatSessionRow(name: string, id: string, model: string | null, updatedAt: number): string {
  return `  ${name}  ${id}  ${model ?? ''}  ${new Date(updatedAt * 1000).toLocaleString()}`
}

export function formatReportBody(label: string, final: { status: string; text?: unknown; error?: unknown; halt?: boolean }): string {
  const body = String(final.text ?? '').trim()
  if (final.status === 'completed') return body || `(${label} finished without a final message)`
  if (final.status === 'interrupted') return `⚠ The ${label} turn was interrupted.${body ? `\n\nLast message:\n${body}` : ''}`
  const errText = String(final.error ?? final.status)
  const haltNote = final.halt && !/do not retry/i.test(errText) ? ' (Do not retry automatically; inform the user.)' : ''
  return `⚠ The ${label} turn failed: ${errText}${haltNote}${body ? `\n\nLast message:\n${body}` : ''}`
}

export function fallbackPrompt(title: string, label: string, cli: string): string {
  return (
    `You stand in for ${title} agent served by the cc-subagent-bridge plugin, which failed to take over this turn. ` +
    `Call no tool. Your whole report is: "cc-subagent-bridge error: the ${label} bridge did not handle this turn; check that the plugin is loaded and that node and ${cli} are on PATH."`
  )
}

export function pluginOrderLine(after: readonly string[], label: string): string {
  return after.length === 0
    ? `Plugin order: cc-subagent-bridge comes last, so every mod sees ${label} tool calls.`
    : `Plugin order: ${after.join(', ')} come after cc-subagent-bridge and see no ${label} tool calls; /${label} order moves it last.`
}
