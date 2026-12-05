function splitLines(text) {
  if (text === '') return []
  return text.endsWith('\n') ? text.slice(0, -1).split('\n') : text.split('\n')
}

/** Builds a single unified diff hunk (consumed by core/mirror.ts#parseHunks). */
export function unifiedHunk(oldText, newText, context = 3) {
  if (oldText === newText) return ''
  const oldLines = splitLines(String(oldText ?? ''))
  const newLines = splitLines(String(newText ?? ''))

  let prefix = 0
  while (prefix < oldLines.length && prefix < newLines.length && oldLines[prefix] === newLines[prefix]) {
    prefix++
  }

  let suffix = 0
  while (
    suffix < oldLines.length - prefix &&
    suffix < newLines.length - prefix &&
    oldLines[oldLines.length - 1 - suffix] === newLines[newLines.length - 1 - suffix]
  ) {
    suffix++
  }

  const ctxStart = Math.max(0, prefix - context)
  const oldEnd = oldLines.length - suffix
  const newEnd = newLines.length - suffix
  const ctxEndOld = Math.min(oldLines.length, oldEnd + context)
  const ctxEndNew = Math.min(newLines.length, newEnd + context)

  const oldCount = ctxEndOld - ctxStart
  const newCount = ctxEndNew - ctxStart
  const oldStart = oldCount === 0 ? ctxStart : ctxStart + 1
  const newStart = newCount === 0 ? ctxStart : ctxStart + 1

  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`]
  for (let i = ctxStart; i < prefix; i++) lines.push(` ${oldLines[i]}`)
  for (let i = prefix; i < oldEnd; i++) lines.push(`-${oldLines[i]}`)
  for (let i = prefix; i < newEnd; i++) lines.push(`+${newLines[i]}`)
  for (let i = oldEnd; i < ctxEndOld; i++) lines.push(` ${oldLines[i]}`)
  return lines.join('\n')
}

/** Converts an ACP edit/delete/move toolCall into unified patch change records. */
export function buildPatchChanges(toolCall) {
  const rawInput = toolCall?.rawInput ?? {}
  const diffItems = (toolCall?.content ?? []).filter(c => c && c.type === 'diff')
  const changes = []

  for (const item of diffItems) {
    const filePath = item.path ?? toolCall?.locations?.[0]?.path ?? rawInput.Path ?? rawInput.path
    if (!filePath) continue
    const movePath = item.newPath ?? rawInput.Destination ?? rawInput.NewPath ?? rawInput.newPath ?? null
    if (toolCall?.kind === 'delete') {
      changes.push({ path: filePath, kind: 'delete', movePath: null, diff: '' })
      continue
    }
    if (item.oldText == null) {
      changes.push({ path: filePath, kind: 'add', movePath: null, diff: String(item.newText ?? '') })
      continue
    }
    const diff = unifiedHunk(String(item.oldText), String(item.newText ?? ''))
    if (diff || movePath) {
      changes.push({
        path: filePath,
        kind: 'update',
        movePath: movePath && movePath !== filePath ? movePath : null,
        diff: diff || '@@ -0,0 +0,0 @@',
      })
    }
  }

  if (changes.length === 0 && toolCall?.kind === 'delete') {
    for (const loc of toolCall?.locations ?? []) {
      if (loc?.path) changes.push({ path: loc.path, kind: 'delete', movePath: null, diff: '' })
    }
  }

  return changes
}
