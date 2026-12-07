import type { BackendAdapter, CommandContext, FinalInfo, RunContext, RunIntent, ThreadInfo } from '../../core/types'
import { runFields } from '../shared'
import {
  AGENT_NAME,
  type AgyRunSettings,
  type Directive,
  NAME_PREFIX,
  type Options,
  parseDirective,
  resolveSettings,
  roleInstructions,
  sessionName,
} from './policy'
import { formatReport, threadIdFromReport } from './report'

const FALLBACK_PROMPT =
  'You stand in for a Google Antigravity (agy) agent served by the cc-subagent-bridge plugin, which failed to take over this turn. ' +
  'Call no tool. Your whole report is: "cc-subagent-bridge error: the AGY bridge did not handle this turn; check that the plugin is loaded and that node and agy are on PATH."'

function describeAgent(rawOptions: Record<string, unknown>): string {
  const options = rawOptions as Options
  const show = (value: string | undefined, fallback: string) => (value && value !== 'inherit' ? value : fallback)
  const steerDesc =
    options.agySteer === 'interrupt-and-resend'
      ? 'SendMessage while it runs cancels the active agy turn and restarts it with your new instructions (`interrupt-and-resend`).'
      : 'A SendMessage sent while it runs cannot redirect the running turn; it is queued and runs as a follow-up turn of the same agy session right after the current one (to redirect, TaskStop it, then SendMessage).'
  return [
    'Delegates a task to Google Antigravity (agy): a separate coding agent working in this same project directory with its own context, which returns one self-contained report.',
    `Use it as any subagent: give a complete brief. ${steerDesc} After it finishes, SendMessage continues the same agy session. TaskStop interrupts it; it can SendMessage you too.`,
    'Run tasks likely to need clarification in the background.',
    'Optional first line of the prompt: `@agy model=<agy model> name=<name> effort=<low|medium|high|xhigh> sandbox=<read-only|workspace-write> new`, each key optional.',
    `The agy session is named ${NAME_PREFIX}<name> (from \`name\`, else from the description); a \`name\` that already exists in this project resumes that session, and \`new\` starts a fresh one.`,
    "The Agent tool's `effort` sets agy's reasoning effort; its `model` is ignored.",
    'Keep at most 5 agy subagents running at once (codex subagents count separately).',
    "If a report says agy's quota or rate limit is exhausted or agy is not signed in, do not retry: tell the user.",
    `Defaults: model ${show(options.agyModel, "agy's own")}, effort ${show(options.agyEffort, "agy's own")}, sandbox ceiling ${show(options.agySandbox, 'follow-claude')}, approvals ceiling ${show(options.agyApproval, 'follow-claude')}.`,
  ].join(' ')
}

export const agyBackend: BackendAdapter = {
  id: 'agy',
  agentName: AGENT_NAME,
  label: 'agy',
  helperPath: 'bin/agy-agent.mjs',
  callPrefix: 'toolu_agybridge_',
  reportTag: '[cc-subagent-bridge]',
  agentTools: ['Bash', 'Edit', 'Write', 'SendMessage'],
  outboundTools: { send_message: 'SendMessage' },
  command: {
    name: 'agy',
    description: 'cc-subagent-bridge: agy subagent sessions of this project, settings and quota; `order` puts the bridge last',
    argumentHint: '[order]',
  },

  describeAgent,
  fallbackPrompt: () => FALLBACK_PROMPT,

  parseIntent(input: string): RunIntent {
    const { directive, body } = parseDirective(input)
    return {
      body,
      requestedName: directive.name !== undefined ? sessionName(directive.name) : undefined,
      fresh: Boolean(directive.fresh),
      directive,
    }
  },

  buildRunRequest(ctx: RunContext): Record<string, unknown> {
    const options = ctx.options as Options
    const directive = ctx.intent.directive as Directive
    const previousSettings = ctx.previousSettings as Pick<AgyRunSettings, 'sandbox' | 'permission'> | undefined
    const settings = resolveSettings({
      options,
      directive,
      agentEffort: ctx.agentEffort,
      permissionMode: ctx.facts.permissionMode,
      previousSettings,
    })
    return {
      ...runFields(ctx),
      agyPath: options.agyPath || 'agy',
      sessionId: ctx.continuing ? ctx.threadId : undefined,
      roleInstructions: roleInstructions(),
      claimSession: true,
      ...settings,
    }
  },

  continuationSettings(request: Record<string, unknown>) {
    return { sandbox: request.sandbox, permission: request.permission }
  },

  threadNotice(thread: ThreadInfo, name: string | undefined): string {
    const parts = [`agy session ${name ?? '(unnamed)'} (${thread.resumed ? 'resumed' : 'new'})`]
    const modelEffort = [thread.model, thread.effort].filter(Boolean).join('/')
    if (modelEffort) parts.push(modelEffort)
    if (thread.sandbox) parts.push(`sandbox ${String(thread.sandbox)}`)
    if (thread.permission) parts.push(`permission ${String(thread.permission)}`)
    parts.push(`sessionId ${thread.threadId}`)
    return parts.join(' · ')
  },

  formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string {
    return formatReport(final, thread)
  },

  threadIdFromReport(report: string | undefined): string | undefined {
    return threadIdFromReport(report)
  },

  async runCommand(ctx: CommandContext): Promise<{ text: string }> {
    const options = ctx.options as Options
    const agyPath = options.agyPath || 'agy'
    const [listedEvents, usageEvents] = await Promise.all([
      ctx.runHelper('list', { cwd: ctx.cwd }, 15_000).catch(() => []),
      ctx.runHelper('usage', { cwd: ctx.cwd, agyPath }, 25_000).catch(() => null),
    ])
    const sessions = (listedEvents.find(e => e.type === 'sessions')?.data ?? []) as {
      sessionId: string
      name: string
      model: string | null
      updatedAt: number
    }[]
    const usageText = usageEvents?.find(e => e.type === 'usage')?.text
    const option = (key: keyof Options, fallback = 'inherit') => options[key] || fallback

    const lines = [
      'cc-subagent-bridge AGY settings (/config, conservative upper bounds on top of Claude permissionMode):',
      `  agyModel ${option('agyModel')} · agyEffort ${option('agyEffort')} · agySandbox ${option('agySandbox', 'follow-claude')} · agyApproval ${option('agyApproval', 'follow-claude')} · agySteer ${option('agySteer', 'queue')}`,
      `agy subagent sessions in ${ctx.cwd}:`,
      ...(sessions.length
        ? sessions.map(s => `  ${s.name}  ${s.sessionId}  ${s.model ?? ''}  ${new Date(s.updatedAt * 1000).toLocaleString()}`)
        : ['  (none yet)']),
      'agy usage:',
      ...(typeof usageText === 'string' && usageText.trim()
        ? usageText.trim().split('\n').map(l => `  ${l}`)
        : ['  usage unavailable']),
      ctx.pluginsAfter.length === 0
        ? 'Plugin order: cc-subagent-bridge comes last, so every mod sees agy tool calls.'
        : `Plugin order: ${ctx.pluginsAfter.join(', ')} come after cc-subagent-bridge and see no agy tool calls; /agy order moves it last.`,
    ]
    return { text: lines.join('\n') }
  },
}
