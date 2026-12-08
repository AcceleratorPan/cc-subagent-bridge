import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withDirLock } from '../bridge-io.mjs'
import { availableName } from '../bridge-tools.mjs'

export const MAX_SESSIONS = 200
export const DEFAULT_LOCK_OPTS = { staleMs: 30_000, maxWaitMs: 10_000 }

function defaultStorePath() {
  const stateHome = process.env.XDG_STATE_HOME || path.join(os.homedir(), '.local', 'state')
  return path.join(stateHome, 'cc-subagent-bridge', 'agy-sessions.json')
}

export function normalizeCwd(cwd) {
  try {
    return fs.realpathSync(cwd)
  } catch {
    return path.resolve(cwd)
  }
}

async function withLock(storePath, lockOpts, task) {
  const staleMs = lockOpts?.staleMs ?? DEFAULT_LOCK_OPTS.staleMs
  const maxWaitMs = lockOpts?.maxWaitMs ?? DEFAULT_LOCK_OPTS.maxWaitMs
  return withDirLock(`${storePath}.lock`, task, {
    staleMs,
    maxWaitMs,
    timeoutMessage: `Timed out waiting for agy session store lock after ${maxWaitMs}ms`,
  })
}

function readSessions(storePath, backupCorrupt) {
  let raw
  try {
    raw = fs.readFileSync(storePath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return []
    throw err
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
      throw new Error('Invalid session store schema')
    }
    return parsed.sessions
  } catch {
    if (backupCorrupt) {
      const backupPath = `${storePath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(storePath, backupPath)
      } catch {}
    }
    return []
  }
}

function writeSessions(storePath, sessions) {
  const trimmed = sessions
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_SESSIONS)
  const tmpPath = `${storePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, sessions: trimmed }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmpPath, storePath)
}

export function find(cwd, name, storePath = defaultStorePath()) {
  const targetCwd = normalizeCwd(cwd)
  let latest
  for (const session of readSessions(storePath, false)) {
    if (session.cwd !== targetCwd || session.name !== name) continue
    if (!latest || (session.updatedAt ?? 0) - (latest.updatedAt ?? 0) > 0) latest = session
  }
  return latest
}

export function findById(sessionId, storePath = defaultStorePath()) {
  if (!sessionId) return undefined
  return readSessions(storePath, false).find(s => s.sessionId === sessionId)
}

export async function claimName(cwd, base, sessionId, { model, effort } = {}, storePath = defaultStorePath(), lockOpts) {
  const targetCwd = normalizeCwd(cwd)
  return withLock(storePath, lockOpts, () => {
    const sessions = readSessions(storePath, true)
    const taken = new Set(sessions.filter(s => s.cwd === targetCwd && s.sessionId !== sessionId).map(s => s.name))
    const name = availableName(base, taken)
    const now = Date.now() / 1000
    const existingIdx = sessions.findIndex(s => s.sessionId === sessionId)
    const existing = sessions[existingIdx]
    const record = {
      name,
      cwd: targetCwd,
      model: model ?? existing?.model ?? null,
      ...(effort !== undefined ? { effort } : {}),
    }
    if (existingIdx >= 0) {
      sessions[existingIdx] = { ...existing, ...record, updatedAt: now }
    } else {
      sessions.push({ sessionId, ...record, createdAt: now, updatedAt: now })
    }
    writeSessions(storePath, sessions)
    return name
  })
}

export async function touch(sessionId, updates = {}, storePath = defaultStorePath(), lockOpts) {
  return withLock(storePath, lockOpts, () => {
    const sessions = readSessions(storePath, true)
    const idx = sessions.findIndex(s => s.sessionId === sessionId)
    if (idx < 0) return false
    sessions[idx] = {
      ...sessions[idx],
      ...(updates.model !== undefined ? { model: updates.model } : {}),
      ...(updates.effort !== undefined ? { effort: updates.effort } : {}),
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      updatedAt: Date.now() / 1000,
    }
    writeSessions(storePath, sessions)
    return true
  })
}

export async function remove(sessionId, storePath = defaultStorePath(), lockOpts) {
  return withLock(storePath, lockOpts, () => {
    const sessions = readSessions(storePath, true)
    const next = sessions.filter(s => s.sessionId !== sessionId)
    if (next.length === sessions.length) return false
    writeSessions(storePath, next)
    return true
  })
}

export function list(cwd, prefix = 'claude-subagent-', limit = 50, storePath = defaultStorePath()) {
  const targetCwd = normalizeCwd(cwd)
  return readSessions(storePath, false)
    .filter(s => s.cwd === targetCwd && (!prefix || s.name?.startsWith(prefix)))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit)
}
