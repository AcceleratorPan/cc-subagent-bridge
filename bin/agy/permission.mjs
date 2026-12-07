import fs from 'node:fs'
import path from 'node:path'

const READ_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const WRITE_KINDS = new Set(['edit', 'delete', 'move'])
const SEND_MESSAGE_NAME = /(?:^|[:/._\-\s])send_message$/i
const PATH_FIELDS = ['Path', 'path', 'file_path', 'TargetFile', 'Destination', 'NewPath', 'newPath']
const PERMISSION_INPUT_FIELDS = [...PATH_FIELDS, 'tool', 'name']

/** Matches our local `cc-bridge` MCP `send_message` tool call while rejecting shell/edit spoofing. */
export function isBridgeSendMessage(toolCall) {
  const kind = toolCall?.kind
  if (kind === 'execute' || WRITE_KINDS.has(kind)) return false
  const raw = toolCall?.rawInput ?? {}
  const candidates = [toolCall?.name, toolCall?.title, raw.tool, raw.name]
  return candidates.some(v => typeof v === 'string' && SEND_MESSAGE_NAME.test(v.trim()))
}

function resolveNearestRealPath(targetPath, cwd) {
  const missing = []
  const absolute = path.isAbsolute(targetPath) ? targetPath : `${cwd}/${targetPath}`
  let probe = absolute.replace(/\/+$/, '') || '/'
  for (;;) {
    try {
      const real = fs.realpathSync.native(probe)
      return missing.length ? path.join(real, ...missing.reverse()) : real
    } catch (err) {
      if (err.code !== 'ENOENT') return
      // An existing entry that cannot resolve may be a dangling symlink.
      try {
        if (fs.lstatSync(probe, { throwIfNoEntry: false })) return
      } catch {
        return
      }
      const parent = path.dirname(probe)
      if (parent === probe) return
      missing.push(path.basename(probe))
      probe = parent
    }
  }
}

export function isInsideCwd(targetPath, cwd) {
  if (!targetPath || typeof targetPath !== 'string') return false
  const realCwd = resolveNearestRealPath(cwd, process.cwd())
  if (!realCwd) return false
  const realTarget = resolveNearestRealPath(targetPath, realCwd)
  if (!realTarget) return false
  const rel = path.relative(realCwd, realTarget)
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel)
}

function extractPaths(toolCall) {
  const paths = []
  for (const loc of toolCall?.locations ?? []) {
    if (loc?.path) paths.push(loc.path)
  }
  for (const item of toolCall?.content ?? []) {
    if (item?.type === 'diff') {
      if (item.path) paths.push(item.path)
      if (item.newPath) paths.push(item.newPath)
    }
  }
  const raw = toolCall?.rawInput ?? {}
  for (const key of PATH_FIELDS) {
    if (typeof raw[key] === 'string' && raw[key]) paths.push(raw[key])
  }
  return [...new Set(paths)]
}

/** The tool fields that late permission requests may still need after a tool settles. */
export function permissionContext(toolCall) {
  const { toolCallId, kind, name, title, rawInput, content, locations } = toolCall
  return {
    toolCallId, kind, name, title,
    rawInput: Object.fromEntries(
      PERMISSION_INPUT_FIELDS.flatMap(key => typeof rawInput?.[key] === 'string' ? [[key, rawInput[key]]] : []),
    ),
    content: content.flatMap(item => item?.type === 'diff' ? [{ type: 'diff', path: item.path, newPath: item.newPath }] : []),
    locations: locations.map(loc => ({ path: loc?.path })),
  }
}

function shouldAllow(policy, toolCall, cwd) {
  const kind = toolCall?.kind
  if (READ_KINDS.has(kind)) return true
  if (isBridgeSendMessage(toolCall)) return true
  if (policy === 'never-prompt') return true
  if (policy === 'read-only') return false
  if (policy === 'workspace-auto') {
    if (kind === 'execute') return true
    if (WRITE_KINDS.has(kind)) {
      const paths = extractPaths(toolCall)
      return paths.length > 0 && paths.every(p => isInsideCwd(p, cwd))
    }
    return false
  }
  return false
}

/**
 * Decides an ACP `session/request_permission` response purely from `option.kind`
 * (never hardcodes `optionId`, never persists `allow_always` except under `never-prompt`,
 * and never selects `reject_always`).
 */
export function decidePermission(policy, toolCall, options, cwd) {
  const allow = shouldAllow(policy, toolCall, cwd)
  const list = Array.isArray(options) ? options : []

  if (allow) {
    const chosen =
      list.find(o => o?.kind === 'allow_once') ??
      (policy === 'never-prompt' ? list.find(o => o?.kind === 'allow_always') : undefined)
    return {
      allowed: Boolean(chosen),
      response: chosen
        ? { outcome: { outcome: 'selected', optionId: chosen.optionId } }
        : { outcome: { outcome: 'cancelled' } },
    }
  }

  const reject = list.find(o => o?.kind === 'reject_once')
  return {
    allowed: false,
    response: reject
      ? { outcome: { outcome: 'selected', optionId: reject.optionId } }
      : { outcome: { outcome: 'cancelled' } },
  }
}
