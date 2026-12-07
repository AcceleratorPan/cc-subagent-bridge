// Plugins' hooks nest in the order settings enable them, first outermost.
// The bridge answers mirrored tool calls itself, so only plugins
// outside it (enabled before it) see those calls: it belongs last.

function bridgeOrder(enabled: Record<string, unknown>, name: string) {
  const ids = Object.keys(enabled).filter(id => enabled[id] === true && !id.endsWith('@builtin'))
  const at = ids.findIndex(id => id.startsWith(`${name}@`))
  return { id: ids[at], after: at < 0 ? [] : ids.slice(at + 1) }
}

/** The enabled plugins after this one, which never see the agent's tool calls. */
export function pluginsAfter(enabled: Record<string, unknown>, name: string): string[] {
  return bridgeOrder(enabled, name).after
}

/** settings.json text with this plugin moved last in `enabledPlugins`; undefined when nothing moves. */
export function movedLast(settingsText: string, name: string): string | undefined {
  const settings = JSON.parse(settingsText) as { enabledPlugins?: Record<string, unknown> }
  const enabled = settings.enabledPlugins
  if (!enabled) return undefined
  const { id, after } = bridgeOrder(enabled, name)
  if (!id || after.length === 0) return undefined
  delete enabled[id]
  enabled[id] = true
  return JSON.stringify(settings, null, 2) + '\n'
}
