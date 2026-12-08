import type { $ } from './types'

type AgentMetadata = {
  backend?: string
  threadId?: string
  sessionName?: string
  previousSettings?: unknown
}

type LegacyState = AgentMetadata & { report?: string }

export type SavedAgent = {
  file?: string
  metadata?: AgentMetadata
  metadataInFile: boolean
  report?: string | null
}

export async function dataDirectory($: $) {
  try {
    const directory = (await $.process.hookEnv()).CLAUDE_PLUGIN_DATA
    if (!directory) return
    // Some hosts expose hookEnv before rename and remove. Probe before writing a temp file.
    const probe = `${directory}/agents/.probe-${crypto.randomUUID()}`
    await $.fs.rename(probe, `${probe}.dst`).catch(ignoreMissingFile)
    await $.fs.remove(probe).catch(ignoreMissingFile)
    return directory
  } catch (err) {
    if (err instanceof TypeError && /^\$\.(?:process\.hookEnv|fs\.(?:rename|remove)) is not a function(?:\.|$)/.test(err.message)) return
    throw err
  }
}

function ignoreMissingFile(err: unknown) {
  // HooksError can expose the host errno only in its message.
  if (!(err instanceof Error) || (!('code' in err && err.code === 'ENOENT') && !err.message.endsWith(' failed: ENOENT'))) throw err
}

async function optionalFile($: $, path: string) {
  try {
    return await $.fs.read(path)
  } catch (err) {
    ignoreMissingFile(err)
  }
}

async function replaceFile($: $, path: string, text: string) {
  const temp = `${path}.${crypto.randomUUID()}.tmp`
  try {
    await $.fs.write(temp, text)
    await $.fs.rename(temp, path)
  } catch (err) {
    try {
      await $.fs.remove(temp)
    } catch {
      // Preserve the original write or rename error even if cleanup throws synchronously.
    }
    throw err
  }
}

export async function loadSavedAgent($: $, directory: string | undefined, agentId: string, backend: string, defaultBackend: boolean, nativeReport: string | undefined, reportWarning: () => Promise<void>) {
  const file = directory && `${directory}/agents/${backend}-${encodeURIComponent(agentId)}`
  const raw = file ? await optionalFile($, `${file}.json`) : undefined
  const metadata = raw === undefined ? undefined : JSON.parse(raw) as AgentMetadata
  if (raw !== undefined && metadata?.backend !== backend) throw new Error(`Invalid saved metadata for ${backend} agent ${agentId}`)

  const unread = metadata !== undefined && nativeReport !== undefined
  const report = metadata && file && !unread ? await optionalFile($, `${file}.report`).catch(() => reportWarning().then(() => undefined)) : undefined
  const recoverLegacy = async () => {
    const stored = await $.store.get(`agent:${agentId}`) as LegacyState | undefined
    return stored && (stored.backend === undefined ? defaultBackend : stored.backend === backend) ? stored : undefined
  }
  const legacy = metadata
    ? nativeReport === undefined && report === undefined ? await recoverLegacy().catch(() => reportWarning().then(() => undefined)) : undefined
    : await recoverLegacy()
  const saved: SavedAgent = { file, metadata: metadata ?? legacy, metadataInFile: metadata !== undefined }
  if (!unread) saved.report = file ? report ?? null : legacy?.report
  return { saved, report: nativeReport ?? report ?? legacy?.report }
}

export async function saveAgent($: $, agentId: string, saved: SavedAgent, metadata: AgentMetadata, report: string | undefined, reportWarning: () => Promise<void>) {
  const before = saved.metadata
  const sameMetadata = before?.backend === metadata.backend && before?.threadId === metadata.threadId && before?.sessionName === metadata.sessionName &&
    (before?.previousSettings === metadata.previousSettings || JSON.stringify(before?.previousSettings) === JSON.stringify(metadata.previousSettings))
  if (saved.file) {
    if (!sameMetadata || !saved.metadataInFile) {
      await replaceFile($, `${saved.file}.json`, JSON.stringify(metadata))
      saved.metadata = metadata
      saved.metadataInFile = true
    }
    if (report !== undefined) {
      const path = `${saved.file}.report`
      if (saved.report === undefined) saved.report = await optionalFile($, path).catch(() => undefined) ?? null
      if (saved.report === report) return
      try {
        await replaceFile($, path, report)
        saved.report = report
      } catch {
        await reportWarning()
      }
    }
  } else if (!sameMetadata || (report !== undefined && saved.report !== report)) {
    try {
      await $.store.set(`agent:${agentId}`, { ...metadata, report: report ?? saved.report })
      saved.metadata = metadata
      if (report !== undefined) saved.report = report
    } catch (err) {
      if (!sameMetadata) throw err
      await reportWarning()
    }
  }
}
