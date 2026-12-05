import fs from 'node:fs'
import path from 'node:path'

const READ_KINDS = new Set(['read', 'search', 'think', 'fetch'])
const WRITE_KINDS = new Set(['edit', 'delete', 'move'])
const SEND_MESSAGE_NAME = /(?:^|[:/._\-\s])send_message$/i

/** Matches our local `cc-bridge` MCP `send_message` tool call while rejecting shell/edit spoofing. */
export function isBridgeSendMessage(toolCall) {
  const kind = toolCall?.kind
  if (kind === 'execute' || WRITE_KINDS.has(kind)) return false
  const raw = toolCall?.rawInput ?? {}
  const candidates = [toolCall?.name, toolCall?.title, raw.tool, raw.name]
  return candidates.some(v => typeof v === 'string' && SEND_MESSAGE_NAME.test(v.trim()))
}

function resolveNearestRealPath(targetPath, cwd) {
  const abs = path.isAbsolute(targetPath) ? path.resolve(targetPath) : path.resolve(cwd, targetPath)
  const missing = []
  let probe = abs
  for (;;) {
    try {
      const real = fs.realpathSync(probe)
      return missing.length ? path.join(real, ...missing.reverse()) : real
    } catch {
      const parent = path.dirname(probe)
      if (parent === probe) return abs
      missing.push(path.basename(probe))
      probe = parent
    }
  }
}

export function isInsideCwd(targetPath, cwd) {
  if (!targetPath || typeof targetPath !== 'string') return false
  const realCwd = resolveNearestRealPath(cwd, cwd)
  const realTarget = resolveNearestRealPath(targetPath, cwd)
  const rel = path.relative(realCwd, realTarget)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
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
  for (const key of ['Path', 'path', 'file_path', 'TargetFile', 'Destination', 'NewPath', 'newPath']) {
    if (typeof raw[key] === 'string' && raw[key]) paths.push(raw[key])
  }
  return [...new Set(paths)]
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
