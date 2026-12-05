export const AGENT_FLAGS = ['--agent', '-agent']

/** Rejects any custom-agent CLI flag (including `-agent` / `--agent=...`) to stay on the 1x default tier. */
export function assertNoAgentFlag(argv) {
  for (const arg of argv) {
    if (AGENT_FLAGS.includes(arg) || AGENT_FLAGS.some(flag => arg.startsWith(`${flag}=`))) {
      throw new Error('refusing to start agy with a custom agent (would bill at the custom-agent tier)')
    }
  }
  return argv
}

/** Builds the agy ACP CLI argv from resolved sandbox and permission settings. */
export function buildAgyArgs({ sandbox, permission }) {
  const args = ['acp', '--stdio']
  if (sandbox !== 'danger-full-access') args.push('--sandbox')
  if (sandbox === 'danger-full-access' && permission === 'never-prompt') {
    args.push('--dangerously-skip-permissions')
  }
  return assertNoAgentFlag(args)
}
