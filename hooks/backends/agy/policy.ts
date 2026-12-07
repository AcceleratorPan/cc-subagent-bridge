// Pure rules of the AGY backend: `@agy` directive, session names, and
// ceiling-based sandbox/permission resolution.

import { type BaseDirective, parseDirectiveLine, resolveModelAndEffort, SANDBOXES, type Sandbox } from '../shared'
export { NAME_PREFIX, sessionName, slug, type Sandbox } from '../shared'

export const AGENT_NAME = 'agy'
export const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const

export type Effort = (typeof EFFORTS)[number]
export type Permission = 'read-only' | 'workspace-auto' | 'never-prompt'
export type SteerMode = 'queue' | 'interrupt-and-resend'

export type Directive = BaseDirective<Effort, 'read-only' | 'workspace-write'>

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

const PERMISSION_ORDER: readonly Permission[] = ['read-only', 'workspace-auto', 'never-prompt']
const DIRECTIVE_SANDBOXES = ['read-only', 'workspace-write'] as const
const DIRECTIVE = /^\s*@agy\b([^\n]*)(?:\n|$)/

/** Reads a leading `@agy key=value ...` line off a prompt. */
export function parseDirective(text: string): { directive: Directive; body: string } {
  return parseDirectiveLine(text, DIRECTIVE, EFFORTS, DIRECTIVE_SANDBOXES)
}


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
  previousSettings?: Pick<AgyRunSettings, 'sandbox' | 'permission'>
}): AgyRunSettings {
  const { options, directive, agentEffort, permissionMode, previousSettings } = input
  const base = baselineFor(permissionMode)
  const optSandbox =
    options.agySandbox && (SANDBOXES as readonly string[]).includes(options.agySandbox)
      ? (options.agySandbox as Sandbox)
      : undefined
  const sandbox = minOrdered(SANDBOXES, base.sandbox, optSandbox, directive.sandbox, previousSettings?.sandbox)

  const optApproval =
    options.agyApproval && (PERMISSION_ORDER as readonly string[]).includes(options.agyApproval)
      ? (options.agyApproval as Permission)
      : undefined
  const permission = minOrdered(PERMISSION_ORDER, base.permission, optApproval, sandboxCap(sandbox), previousSettings?.permission)
  const steerMode: SteerMode = options.agySteer === 'interrupt-and-resend' ? 'interrupt-and-resend' : 'queue'

  return {
    sandbox,
    permission,
    steerMode,
    ...resolveModelAndEffort(EFFORTS, {
      defaultModel: options.agyModel,
      defaultEffort: options.agyEffort,
      directiveModel: directive.model,
      directiveEffort: directive.effort,
      agentEffort,
    }),
  }
}

/** Inlined into the first prompt of a newly created agy session (1x tier, no custom agent files). */
export function roleInstructions(): string {
  return [
    '[Subagent context]',
    'You are Claude Code’s subagent. Work autonomously within your permissions and handle Claude’s follow-ups in this session.',
    'Do not spawn nested subagents, swarms or background agents unless explicitly asked.',
    'For essential clarification, ask Claude via the question tool or send_message. Use send_message for urgent blockers or checkpoints.',
    'End with a self-contained report of changes, files, verification, declined actions, and open issues or assumptions.',
    '[End of subagent context]',
  ].join('\n')
}
