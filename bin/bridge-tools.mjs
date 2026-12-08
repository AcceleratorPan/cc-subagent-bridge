export const BRIDGE_MCP_SERVER = 'cc-bridge'

export function availableName(base, taken) {
  let name = base
  for (let n = 2; taken.has(name); n++) name = `${base}-${n}`
  return name
}

export const SEND_MESSAGE_TOOL = {
  name: 'send_message',
  description:
    'Message your lead Claude ("main", default) or another agent by name or ID. Use it for progress, blockers or questions. Replies arrive in this conversation. Give your full report in your final reply.',
  inputSchema: {
    type: 'object',
    properties: {
      to: { type: 'string', description: 'Recipient: "main" for Claude, or another agent\'s name or id.' },
      message: { type: 'string', description: 'Plain text; make the first line a self-contained sentence.' },
      summary: { type: 'string', description: 'A 5-10 word label for the message.' },
    },
    required: ['message'],
    additionalProperties: false,
  },
}
