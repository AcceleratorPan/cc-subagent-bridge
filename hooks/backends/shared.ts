import type { RunContext } from '../core/types'

export const NAME_PREFIX = 'claude-subagent-'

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

export function sessionUsage(usage: { inputTokens: number; cachedInputTokens: number; outputTokens: number }): string {
  return `session tokens ${tokens(usage.inputTokens)} in (${tokens(usage.cachedInputTokens)} cached) / ${tokens(usage.outputTokens)} out`
}
