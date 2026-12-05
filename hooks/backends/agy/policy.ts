// Pure rules of the AGY backend: `@agy` directive, session names, and
// ceiling-based sandbox/permission resolution.

export const AGENT_NAME = 'agy'
export const NAME_PREFIX = 'claude-subagent-'
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

export type Effort = (typeof EFFORTS)[number]
export type Sandbox = 'read-only' | 'workspace-write' | 'danger-full-access'
export type Permission = 'read-only' | 'workspace-auto' | 'never-prompt'
export type SteerMode = 'queue' | 'interrupt-and-resend'

export type Directive = {
  model?: string
  name?: string
  effort?: Effort
  sandbox?: 'read-only' | 'workspace-write'
  fresh?: boolean
}

export type Options = {
  agyModel?: string
  agyEffort?: string
  agySandbox?: string
  agyApproval?: string
  agySteer?: string
  agyPath?: string
}

export type AgyRunSettings = {
  model?: string
  defaultModel?: string
  effort?: Effort
  effortStep?: -1 | 1
  defaultEffort?: Effort
  sandbox: Sandbox
  permission: Permission
  steerMode: SteerMode
}

const SANDBOX_ORDER: readonly Sandbox[] = ['read-only', 'workspace-write', 'danger-full-access']
const PERMISSION_ORDER: readonly Permission[] = ['read-only', 'workspace-auto', 'never-prompt']
const DIRECTIVE_SANDBOXES = new Set<string>(['read-only', 'workspace-write'])
const DIRECTIVE = /^\s*@agy\b([^\n]*)(?:\n|$)/

/** Reads a leading `@agy key=value ...` line off a prompt. */
export function parseDirective(text: string): { directive: Directive; body: string } {
  const match = DIRECTIVE.exec(text)
  if (!match) return { directive: {}, body: text }
  const directive: Directive = {}
  for (const token of (match[1] ?? '').trim().split(/\s+/).filter(Boolean)) {
    const [rawKey = '', ...rest] = token.split('=')
    const key = rawKey.toLowerCase()
    const value = rest.join('=')
    if (key === 'new' && value === '') directive.fresh = true
    else if (key === 'model' && value) directive.model = value
    else if (key === 'name' && value) directive.name = value
    else if (key === 'effort' && (EFFORTS as readonly string[]).includes(value)) directive.effort = value as Effort
    else if (key === 'sandbox' && DIRECTIVE_SANDBOXES.has(value)) directive.sandbox = value as 'read-only' | 'workspace-write'
  }
  return { directive, body: text.slice(match[0].length).replace(/^\s*\n/, '') }
}

/** A session-name slug: letters (any script), digits, `-` and `_`; at most 48. */
export function slug(text: string): string {
  return text
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}_-]+/gu, '-')
    .replace(/-+/g, '-')
    .replace(/^-|-$/g, '')
    .slice(0, 48)
    .replace(/-$/, '')
}

/** The agy session name, always `claude-subagent-<name>`. */
export function sessionName(name: string): string {
  const bare = name.startsWith(NAME_PREFIX) ? name.slice(NAME_PREFIX.length) : name
  return NAME_PREFIX + (slug(bare) || 'agent')
}

const isSet = (value: string | undefined) => value !== undefined && value !== '' && value !== 'inherit'

function baselineFor(permissionMode: string | undefined): { sandbox: Sandbox; permission: Permission } {
  switch (permissionMode) {
    case 'plan':
      return { sandbox: 'read-only', permission: 'read-only' }
    case 'bypassPermissions':
      return { sandbox: 'danger-full-access', permission: 'never-prompt' }
    default:
      return { sandbox: 'workspace-write', permission: 'workspace-auto' }
  }
}

function minOrdered<T extends string>(order: readonly T[], ...candidates: (T | undefined)[]): T {
  let idx = order.length - 1
  for (const c of candidates) {
    if (!c) continue
    const at = order.indexOf(c)
    if (at >= 0 && at < idx) idx = at
  }
  return order[idx]!
}

function sandboxCap(sandbox: Sandbox): Permission {
  switch (sandbox) {
    case 'read-only':
      return 'read-only'
    case 'workspace-write':
      return 'workspace-auto'
    case 'danger-full-access':
      return 'never-prompt'
  }
}

/**
 * Resolves AGY run settings with conservative ceiling (`min`) semantics:
 * Claude's permissionMode sets the baseline; `agySandbox`/`agyApproval` and
 * `@agy sandbox=` can only lower it, and `permission` never exceeds `sandboxCap(sandbox)`.
 */
export function resolveSettings(input: {
  options: Options
  directive: Directive
  agentEffort?: string
  permissionMode?: string
}): AgyRunSettings {
  const { options, directive, agentEffort, permissionMode } = input
  const base = baselineFor(permissionMode)
  const optSandbox =
    options.agySandbox && (SANDBOX_ORDER as readonly string[]).includes(options.agySandbox)
      ? (options.agySandbox as Sandbox)
      : undefined
  const sandbox = minOrdered(SANDBOX_ORDER, base.sandbox, optSandbox, directive.sandbox)

  const optApproval =
    options.agyApproval && (PERMISSION_ORDER as readonly string[]).includes(options.agyApproval)
      ? (options.agyApproval as Permission)
      : undefined
  const permission = minOrdered(PERMISSION_ORDER, base.permission, optApproval, sandboxCap(sandbox))
  const steerMode: SteerMode = options.agySteer === 'interrupt-and-resend' ? 'interrupt-and-resend' : 'queue'

  const settings: AgyRunSettings = { sandbox, permission, steerMode }

  if (directive.model) settings.model = directive.model
  else if (isSet(options.agyModel)) settings.defaultModel = options.agyModel!.trim()

  if (isSet(options.agyEffort) && (EFFORTS as readonly string[]).includes(options.agyEffort!)) {
    settings.defaultEffort = options.agyEffort as Effort
  }
  if (directive.effort) settings.effort = directive.effort
  else if (agentEffort === 'lower') settings.effortStep = -1
  else if (agentEffort === 'higher') settings.effortStep = 1
  else if (agentEffort && (EFFORTS as readonly string[]).includes(agentEffort)) settings.effort = agentEffort as Effort

  return settings
}

/** Inlined into the first prompt of a newly created agy session (1x tier, no custom agent files). */
export function roleInstructions(): string {
  return [
    '[Subagent context]',
    'You are running as a subagent of Claude (Claude Code), the lead agent. Claude delegated the task below to you and reads only your final message, so end with a clear, self-contained report: what you did, which files changed, how you verified it, and anything left open or assumed.',
    'Do not spawn nested subagents, swarms or background agents unless the task explicitly asks for them.',
    'Nobody can answer approval prompts or questions mid-task: work autonomously within the permissions you are granted, and list any action that was declined in your report.',
    'Use your `send_message` tool (if available) to report an urgent blocker or checkpoint to Claude while you continue working; keep your complete final report in your closing reply.',
    'Follow-up messages from Claude may arrive as later turns of this same session.',
    '[End of subagent context]',
  ].join('\n')
}
