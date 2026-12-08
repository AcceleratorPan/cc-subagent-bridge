// agy-fast (https://github.com/INK-Q/agy-fast) is an agy plugin whose MCP server batches
// searches, edits and checks. `agy acp` does not mount plugin MCP servers, so the bridge
// mounts it under the plugin's own server name, and gives its tool calls (ACP kind `other`)
// the kinds whose permission and transcript handling they share.
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { unifiedHunk } from './diff.mjs'

const PLUGIN = 'agy-fast'
const TOOL_PREFIX = `mcp_${PLUGIN}_`
const KINDS = { apply_edits: 'edit', run_checks: 'execute', batch_search: 'search', read_slices: 'read', quick_outline: 'read' }

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'))
  } catch {
    return undefined
  }
}

/** ACP `mcpServers` entries for an installed, enabled agy-fast (project install first, as agy does). */
export function agyFastMcpServers(cwd, env = process.env) {
  const geminiHome = env.GEMINI_HOME || path.join(os.homedir(), '.gemini')
  if (readJson(path.join(geminiHome, 'config', 'config.json'))?.plugins?.[PLUGIN]?.enabled === false) return []
  for (const root of [path.join(cwd, '.agents', 'plugins', PLUGIN), path.join(geminiHome, 'config', 'plugins', PLUGIN)]) {
    const servers = readJson(path.join(root, 'mcp_config.json'))?.mcpServers
    if (!servers || !fs.existsSync(path.join(root, 'plugin.json'))) continue
    const expand = value => String(value).replaceAll('${PLUGIN_ROOT}', root)
    return Object.entries(servers).map(([name, server]) => ({
      name: `${PLUGIN}_${name}`,
      command: server.command === 'node' ? process.execPath : expand(server.command),
      args: (server.args ?? []).map(expand),
      env: [{ name: 'PLUGIN_ROOT', value: root }],
    }))
  }
  return []
}

/** The agy-fast tool a call runs (`apply_edits`, `run_checks`, ...), if any. */
export function agyFastTool(toolCall) {
  const name = toolCall?.name
  if (typeof name !== 'string' || !name.startsWith(TOOL_PREFIX)) return
  return Object.keys(KINDS).find(tool => name.endsWith(`_${tool}`))
}

/** The ACP kind an agy-fast call (reported as `other`) acts as, or the call's own kind. */
export function effectiveKind(toolCall) {
  const tool = toolCall?.kind === 'other' ? agyFastTool(toolCall) : undefined
  return tool ? KINDS[tool] : toolCall?.kind
}

function edits(rawInput) {
  return Array.isArray(rawInput?.edits) ? rawInput.edits.filter(edit => typeof edit?.path === 'string') : []
}

/** Absolute target paths of an `apply_edits` call. */
export function editPaths(rawInput, cwd) {
  const base = typeof rawInput?.cwd === 'string' ? path.resolve(cwd, rawInput.cwd) : cwd
  return edits(rawInput).map(edit => path.resolve(base, edit.path))
}

/** Patch changes of an `apply_edits` call: a Write per created file, hunks per updated one. */
export function applyEditsChanges(rawInput, cwd) {
  if (rawInput?.dryRun) return []
  const paths = editPaths(rawInput, cwd)
  return edits(rawInput).flatMap((edit, i) => {
    if (typeof edit.create === 'string') return [{ path: paths[i], kind: 'add', movePath: null, diff: edit.create }]
    const diff = (Array.isArray(edit.hunks) ? edit.hunks : [])
      .map(hunk => unifiedHunk(hunk?.target, hunk?.replacement))
      .filter(Boolean)
      .join('\n')
    return diff ? [{ path: paths[i], kind: 'update', movePath: null, diff }] : []
  })
}

/** The shell commands of a `run_checks` call, one per line. */
export function checkCommands(rawInput) {
  return Array.isArray(rawInput?.commands)
    ? rawInput.commands.map(check => check?.command).filter(command => typeof command === 'string').join('\n')
    : ''
}
