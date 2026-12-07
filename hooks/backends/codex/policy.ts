// Pure rules of the bridge: the `@codex` directive, session names, and how
// the plugin's options, the directive, the Agent call and Claude's
// permission mode turn into the settings of a codex run.

import { type BaseDirective, parseDirectiveLine, resolveModelAndEffort, SANDBOXES, type Sandbox } from '../shared'
export { NAME_PREFIX, sessionName, slug, type Sandbox } from '../shared'

export const AGENT_NAME = 'codex'
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'] as const

export type Effort = (typeof EFFORTS)[number]

export type Directive = BaseDirective<Effort> & {
  fast?: boolean
}

export type Options = {
  fast?: string
  model?: string
  effort?: string
  sandbox?: string
  approval?: string
  codexPath?: string
}

/**
 * What the helper's `run` op takes beyond the prompt, cwd and thread.
 * `model` and `effort` are Claude's own choice and apply to every run;
 * `defaultModel` and `defaultEffort` come from the options and apply only
 * when a new codex session starts, so a resumed one keeps its own.
 */
export type RunSettings = {
  model?: string
  defaultModel?: string
  effort?: Effort
  effortStep?: -1 | 1
  defaultEffort?: Effort
  serviceTier?: 'priority' | 'default'
  sandbox?: Sandbox
  approvalPolicy?: 'never' | 'on-request'
  approvalsReviewer?: 'user' | 'auto_review'
}

const DIRECTIVE = /^\s*@codex\b([^\n]*)(?:\n|$)/

/** Reads a leading `@codex key=value ...` line off a prompt. */
export function parseDirective(text: string): { directive: Directive; body: string } {
  return parseDirectiveLine<Effort, Sandbox, Directive>(text, DIRECTIVE, EFFORTS, SANDBOXES, (key, value, directive) => {
    if (key === 'fast' && /^(on|off|true|false)$/.test(value)) directive.fast = value === 'on' || value === 'true'
  })
}

/** Sandbox and approval that follow Claude's permission mode, as a subagent's do. */
export function followClaude(permissionMode: string | undefined): Pick<RunSettings, 'sandbox' | 'approvalPolicy' | 'approvalsReviewer'> {
  switch (permissionMode) {
    case 'plan':
      return { sandbox: 'read-only', approvalPolicy: 'never' }
    case 'auto':
      return { sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'auto_review' }
    case 'bypassPermissions':
      return { sandbox: 'danger-full-access', approvalPolicy: 'never' }
    default:
      return { sandbox: 'workspace-write', approvalPolicy: 'never' }
  }
}

/**
 * The settings of a codex run. A directive outranks the Agent call's own
 * `effort`, which outranks the plugin's options; anything left unset is
 * omitted, so codex's own config.toml decides it.
 */
export function resolveSettings(input: {
  options: Options
  directive: Directive
  agentEffort?: string
  permissionMode?: string
}): RunSettings {
  const { options, directive, agentEffort, permissionMode } = input
  const settings: RunSettings = resolveModelAndEffort(EFFORTS, {
    defaultModel: options.model,
    defaultEffort: options.effort,
    directiveModel: directive.model,
    directiveEffort: directive.effort,
    agentEffort,
  })

  const fast = directive.fast ?? (options.fast === 'on' ? true : options.fast === 'off' ? false : undefined)
  if (fast !== undefined) settings.serviceTier = fast ? 'priority' : 'default'

  const followed = followClaude(permissionMode)
  const sandboxOption = options.sandbox ?? 'follow-claude'
  if (sandboxOption === 'follow-claude') settings.sandbox = followed.sandbox
  else if ((SANDBOXES as readonly string[]).includes(sandboxOption)) settings.sandbox = sandboxOption as Sandbox
  // The directive may only tighten the sandbox the user's settings allow.
  const ceiling = settings.sandbox ? SANDBOXES.indexOf(settings.sandbox) : 0
  if (directive.sandbox && SANDBOXES.indexOf(directive.sandbox) <= ceiling) settings.sandbox = directive.sandbox

  const approvalOption = options.approval ?? 'follow-claude'
  if (approvalOption === 'follow-claude') {
    settings.approvalPolicy = followed.approvalPolicy
    if (followed.approvalsReviewer) settings.approvalsReviewer = followed.approvalsReviewer
  } else if (approvalOption === 'never') {
    settings.approvalPolicy = 'never'
  } else if (approvalOption === 'auto-review') {
    settings.approvalPolicy = 'on-request'
    settings.approvalsReviewer = 'auto_review'
  }
  return settings
}

/** What codex is told about its place, on a new session only. */
export function roleInstructions(): string {
  return [
    'You are Claude Code’s subagent. Do the delegated task and incorporate Claude’s messages while you work.',
    'Work autonomously within your permissions. For essential clarification, ask Claude via request_user_input or send_message.',
    'Claude reads your final reply. Report what you did, files changed, verification, and open issues.',
  ].join(' ')
}
