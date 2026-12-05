import type { BackendAdapter, CommandContext, FinalInfo, RunContext, RunIntent, ThreadInfo } from '../../core/types'
import {
  AGENT_NAME,
  type Directive,
  NAME_PREFIX,
  type Options,
  parseDirective,
  resolveSettings,
  roleInstructions,
  sessionName,
  slug,
} from './policy'
import {
  type FinalEvent,
  formatReport as formatCodexReport,
  type ThreadEvent,
  threadIdFromReport,
} from './report'

const FALLBACK_PROMPT =
  'You stand in for an OpenAI Codex agent served by the cc-codex-bridge plugin, which failed to take over this turn. ' +
  'Call no tool. Your whole report is: "cc-codex-bridge error: the Codex bridge did not handle this turn; check that the plugin is loaded and that node and codex are on PATH."'

function describeAgent(rawOptions: Record<string, unknown>): string {
  const options = rawOptions as Options
  const show = (value: string | undefined, fallback: string) => (value && value !== 'inherit' ? value : fallback)
  return [
    'Delegates a task to OpenAI Codex: a separate coding agent working in this same project directory with its own sandbox and context, which returns one self-contained report.',
    'Use it as any subagent: give a complete brief; SendMessage reaches the running codex turn at once, or continues the session once it finished; TaskStop interrupts it; it can SendMessage you too.',
    'Optional first line of the prompt: `@codex model=<codex model> name=<name> effort=<low|medium|high|xhigh|max|ultra> fast=<on|off> sandbox=<read-only|workspace-write> new`, each key optional.',
    `The codex session is named ${NAME_PREFIX}<name> (from \`name\`, else from the description); a \`name\` that already exists in this project resumes that codex session with its context, and \`new\` starts a fresh one.`,
    "The Agent tool's `effort` sets codex's reasoning effort; its `model` is ignored.",
    `Defaults: model ${show(options.model, "codex's own")}, effort ${show(options.effort, "codex's own")}, fast ${show(options.fast, "codex's own")}, sandbox ${show(options.sandbox, 'follow-claude')}.`,
    'Keep at most 5 codex subagents running at once (agy subagents count separately).',
  ].join(' ')
}

export const codexBackend: BackendAdapter = {
  id: 'codex',
  agentName: AGENT_NAME,
  label: 'codex',
  helperPath: 'bin/codex-agent.mjs',
  callPrefix: 'toolu_codexbridge_',
  reportTag: '[cc-codex-bridge]',
  agentTools: ['Bash', 'Edit', 'Write', 'SendMessage'],
  outboundTools: { send_message: 'SendMessage' },
  command: {
    name: 'codex',
    description: 'cc-codex-bridge: codex subagent sessions of this project, the settings in force; `order` puts the bridge last',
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
    const settings = resolveSettings({
      options,
      directive,
      agentEffort: ctx.agentEffort,
      permissionMode: ctx.facts.permissionMode,
    })
    const name = sessionName(directive.name ?? (slug(ctx.facts.description || ctx.description) || ctx.agentId))
    return {
      op: 'run',
      codexPath: options.codexPath || 'codex',
      cwd: ctx.cwd,
      threadId: ctx.continuing ? ctx.threadId : undefined,
      name: ctx.continuing ? undefined : name,
      // An explicit name resumes the codex session that holds it; a name made
      // from the description only labels a new one.
      reuseName: !ctx.continuing && directive.name !== undefined && !directive.fresh && !ctx.forceFresh,
      developerInstructions: roleInstructions(),
      claudeTools: true,
      input: ctx.intent.body.trim() || ctx.rawInput,
      controlSocket: ctx.socket,
      ...settings,
    }
  },

  threadNotice(thread: ThreadInfo, name: string | undefined): string {
    const t = thread as unknown as ThreadEvent
    const settings = [t.model, t.effort].filter(Boolean).join('/')
    return (
      `codex session ${name ?? '(unnamed)'} (${t.resumed ? 'resumed' : 'new'}) · ${settings}` +
      `${t.serviceTier === 'priority' ? ' · fast' : ''} · sandbox ${t.sandbox ?? '?'} · thread ${t.threadId}`
    )
  },

  formatReport(final: FinalInfo, thread: ThreadInfo | undefined): string {
    return formatCodexReport(final as unknown as FinalEvent, thread as unknown as ThreadEvent | undefined)
  },

  threadIdFromReport(report: string | undefined): string | undefined {
    return threadIdFromReport(report)
  },

  async runCommand(ctx: CommandContext): Promise<{ text: string }> {
    const options = ctx.options as Options
    const ask = async (op: string) => {
      const events = await ctx.runHelper(op, { cwd: ctx.cwd, codexPath: options.codexPath || 'codex' }, 60_000)
      return events[0]
    }
    const [config, listed] = await Promise.all([ask('config'), ask('list')])
    const c = (config?.config ?? {}) as Record<string, string | null>
    const threads = (listed?.data ?? []) as { id: string; name: string; model: string | null; updatedAt: number }[]
    const option = (key: keyof Options, fallback = 'inherit') => options[key] || fallback
    const lines = [
      'cc-codex-bridge settings (/config):',
      `  model ${option('model')} · effort ${option('effort')} · fast ${option('fast')} · sandbox ${option('sandbox', 'follow-claude')} · approval ${option('approval', 'follow-claude')}`,
      "codex's own config (what `inherit` means here):",
      `  model ${c.model ?? '?'} · effort ${c.effort ?? '?'} · service tier ${c.serviceTier ?? 'default'} · sandbox ${c.sandbox ?? '?'} · approval ${c.approvalPolicy ?? '?'}`,
      `codex subagent sessions in ${ctx.cwd}:`,
      ...(threads.length
        ? threads.map(t => `  ${t.name}  ${t.id}  ${t.model ?? ''}  ${new Date(t.updatedAt * 1000).toLocaleString()}`)
        : ['  (none yet)']),
      'Open one in Codex: codex resume <name>',
      ctx.pluginsAfter.length === 0
        ? 'Plugin order: cc-codex-bridge comes last, so every mod sees codex tool calls.'
        : `Plugin order: ${ctx.pluginsAfter.join(', ')} come after cc-codex-bridge and see no codex tool calls; /codex order moves it last.`,
    ]
    return { text: lines.join('\n') }
  },
}
