function splitLines(text) {
  return text.match(/[^\n]*\n|[^\n]+$/g) ?? []
}

/** Builds unified diff hunks consumed by core/mirror.ts#parseHunks. */
export function unifiedHunk(oldText, newText, context = 3) {
  const old = String(oldText ?? '')
  const next = String(newText ?? '')
  if (old === next) return ''
  const oldLines = splitLines(old)
  const newLines = splitLines(next)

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

  const oldEnd = oldLines.length - suffix
  const newEnd = newLines.length - suffix
  if (
    oldLines.length === newLines.length &&
    oldEnd - prefix > 64 &&
    old.endsWith('\n') === next.endsWith('\n')
  ) {
    const sparse = sparseHunks(oldLines, newLines, prefix, oldEnd, context)
    if (sparse) return sparse
  }
  return formatHunk(oldLines, newLines, prefix, oldEnd, newEnd, context)
}

function sparseHunks(oldLines, newLines, start, end, context) {
  const ranges = []
  let hunkStart = start
  let lastChange = start
  for (let i = start + 1; i < end; i++) {
    if (oldLines[i] === newLines[i]) continue
    if (i - lastChange - 1 > 2 * context) {
      // Every hunk becomes a separate Edit in Claude.
      if (ranges.length === 7) return
      ranges.push([hunkStart, lastChange + 1])
      hunkStart = i
    }
    lastChange = i
  }
  if (!ranges.length) return
  ranges.push([hunkStart, lastChange + 1])
  return ranges.map(([from, to]) => formatHunk(oldLines, newLines, from, to, to, context)).join('\n')
}

function formatHunk(oldLines, newLines, start, oldEnd, newEnd, context) {
  const ctxStart = Math.max(0, start - context)
  const ctxEndOld = Math.min(oldLines.length, oldEnd + context)
  const ctxEndNew = Math.min(newLines.length, newEnd + context)

  const oldCount = ctxEndOld - ctxStart
  const newCount = ctxEndNew - ctxStart
  const oldStart = oldCount === 0 ? ctxStart : ctxStart + 1
  const newStart = newCount === 0 ? ctxStart : ctxStart + 1

  const lines = [`@@ -${oldStart},${oldCount} +${newStart},${newCount} @@`]
  const append = (marker, line) => {
    if (line.endsWith('\n')) {
      lines.push(marker + line.slice(0, -1))
    } else {
      lines.push(marker + line, '\\ No newline at end of file')
    }
  }
  for (let i = ctxStart; i < start; i++) append(' ', oldLines[i])
  for (let i = start; i < oldEnd; i++) append('-', oldLines[i])
  for (let i = start; i < newEnd; i++) append('+', newLines[i])
  for (let i = oldEnd; i < ctxEndOld; i++) append(' ', oldLines[i])
  return lines.join('\n')
}

/** Converts an ACP edit/delete/move toolCall into unified patch change records. */
export function buildPatchChanges(toolCall) {
  const rawInput = toolCall?.rawInput ?? {}
  const locations = toolCall?.locations ?? []
  const source = locations[0]?.path ?? rawInput.Path ?? rawInput.path ?? rawInput.file_path ?? rawInput.TargetFile
  const destination = rawInput.Destination ?? rawInput.NewPath ?? rawInput.newPath ?? null
  const kind = toolCall?.kind
  const changes = []

  for (const item of toolCall?.content ?? []) {
    if (item?.type !== 'diff') continue
    const filePath = item.path ?? source
    if (!filePath) continue
    const target = item.newPath ?? destination
    const movePath = target && target !== filePath ? target : null
    if (kind === 'delete') {
      changes.push({ path: filePath, kind: 'delete', movePath: null, diff: '' })
      continue
    }
    if (item.oldText == null) {
      changes.push({ path: filePath, kind: 'add', movePath: null, diff: String(item.newText ?? '') })
      continue
    }
    const oldText = String(item.oldText)
    const newText = String(item.newText ?? '')
    const diff = unifiedHunk(oldText, newText)
    if (diff || movePath) {
      const oldEndsWithNewline = oldText.endsWith('\n')
      const newEndsWithNewline = newText.endsWith('\n')
      changes.push({
        path: filePath,
        kind: 'update',
        movePath,
        diff,
        ...(oldEndsWithNewline !== newEndsWithNewline
          ? { trailingNewline: oldEndsWithNewline ? 'old' : 'new' }
          : {}),
      })
    }
  }

  if (changes.length) return changes
  if (kind === 'delete') {
    const paths = locations.map(loc => loc?.path).filter(Boolean)
    if (!paths.length && source) paths.push(source)
    return paths.map(path => ({ path, kind: 'delete', movePath: null, diff: '' }))
  }
  if (kind === 'move' && source && destination && source !== destination) {
    changes.push({ path: source, kind: 'update', movePath: destination, diff: '' })
  }

  return changes
}
