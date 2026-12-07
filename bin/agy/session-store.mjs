import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { withDirLock } from '../bridge-io.mjs'

export const MAX_SESSIONS = 200
export const DEFAULT_LOCK_OPTS = { staleMs: 30_000, maxWaitMs: 10_000 }

export function defaultStorePath() {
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

function readStore(storePath, backupCorrupt = true) {
  let raw
  try {
    raw = fs.readFileSync(storePath, 'utf8')
  } catch (err) {
    if (err.code === 'ENOENT') return { version: 1, sessions: [] }
    throw err
  }
  try {
    const parsed = JSON.parse(raw)
    if (!parsed || typeof parsed !== 'object' || !Array.isArray(parsed.sessions)) {
      throw new Error('Invalid session store schema')
    }
    return { version: 1, sessions: parsed.sessions }
  } catch {
    if (backupCorrupt) {
      const backupPath = `${storePath}.corrupt-${Date.now()}`
      try {
        fs.renameSync(storePath, backupPath)
      } catch {}
    }
    return { version: 1, sessions: [] }
  }
}

function writeStore(storePath, store) {
  const trimmed = [...store.sessions]
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, MAX_SESSIONS)
  const tmpPath = `${storePath}.${process.pid}.${Math.random().toString(36).slice(2)}.tmp`
  fs.writeFileSync(tmpPath, JSON.stringify({ version: 1, sessions: trimmed }, null, 2) + '\n', { mode: 0o600 })
  fs.renameSync(tmpPath, storePath)
}

export function find(cwd, name, storePath = defaultStorePath()) {
  const targetCwd = normalizeCwd(cwd)
  const store = readStore(storePath, false)
  const matches = store.sessions
    .filter(s => s.cwd === targetCwd && s.name === name)
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
  return matches[0]
}

export function findById(sessionId, storePath = defaultStorePath()) {
  if (!sessionId) return undefined
  const store = readStore(storePath, false)
  return store.sessions.find(s => s.sessionId === sessionId)
}

export async function claimName(cwd, base, sessionId, { model, effort } = {}, storePath = defaultStorePath(), lockOpts) {
  const targetCwd = normalizeCwd(cwd)
  return withLock(storePath, lockOpts, () => {
    const store = readStore(storePath, true)
    const taken = new Set(store.sessions.filter(s => s.cwd === targetCwd && s.sessionId !== sessionId).map(s => s.name))
    let name = base
    for (let n = 2; taken.has(name); n++) name = `${base}-${n}`
    const now = Date.now() / 1000
    const existingIdx = store.sessions.findIndex(s => s.sessionId === sessionId)
    if (existingIdx >= 0) {
      store.sessions[existingIdx] = {
        ...store.sessions[existingIdx],
        name,
        cwd: targetCwd,
        model: model ?? store.sessions[existingIdx].model ?? null,
        ...(effort !== undefined ? { effort } : {}),
        updatedAt: now,
      }
    } else {
      store.sessions.push({
        sessionId,
        name,
        cwd: targetCwd,
        model: model ?? null,
        ...(effort !== undefined ? { effort } : {}),
        createdAt: now,
        updatedAt: now,
      })
    }
    writeStore(storePath, store)
    return name
  })
}

export async function touch(sessionId, updates = {}, storePath = defaultStorePath(), lockOpts) {
  return withLock(storePath, lockOpts, () => {
    const store = readStore(storePath, true)
    const idx = store.sessions.findIndex(s => s.sessionId === sessionId)
    if (idx < 0) return false
    store.sessions[idx] = {
      ...store.sessions[idx],
      ...(updates.model !== undefined ? { model: updates.model } : {}),
      ...(updates.effort !== undefined ? { effort: updates.effort } : {}),
      ...(updates.name !== undefined ? { name: updates.name } : {}),
      updatedAt: Date.now() / 1000,
    }
    writeStore(storePath, store)
    return true
  })
}

export async function remove(sessionId, storePath = defaultStorePath(), lockOpts) {
  return withLock(storePath, lockOpts, () => {
    const store = readStore(storePath, true)
    const next = store.sessions.filter(s => s.sessionId !== sessionId)
    if (next.length === store.sessions.length) return false
    writeStore(storePath, { version: 1, sessions: next })
    return true
  })
}

export function list(cwd, prefix = 'claude-subagent-', limit = 50, storePath = defaultStorePath()) {
  const targetCwd = normalizeCwd(cwd)
  const store = readStore(storePath, false)
  return store.sessions
    .filter(s => s.cwd === targetCwd && (!prefix || s.name?.startsWith(prefix)))
    .sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    .slice(0, limit)
}
