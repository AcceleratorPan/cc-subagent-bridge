import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  claimName,
  DEFAULT_LOCK_OPTS,
  find,
  findById,
  list,
  MAX_SESSIONS,
  normalizeCwd,
  remove,
  touch,
} from './session-store.mjs'

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-store-test-'))
}

describe('session-store', () => {
  it('6 concurrent child processes claiming the same base receive 6 distinct names', async () => {
    const dir = makeTempDir()
    const storePath = path.join(dir, 'agy-sessions.json')
    const storeModuleUrl = pathToFileURL(path.resolve(import.meta.dirname, 'session-store.mjs')).href
    try {
      const script = `
        import { claimName } from ${JSON.stringify(storeModuleUrl)};
        const [cwd, storePath, sid] = process.argv.slice(1);
        const name = await claimName(cwd, 'claude-subagent-fix', sid, { model: 'gemini-4-neon' }, storePath);
        process.stdout.write(name);
      `
      const names = await Promise.all(
        Array.from({ length: 6 }, (_, i) =>
          new Promise((resolve, reject) => {
            const child = spawn(process.execPath, ['--input-type=module', '-e', script, dir, storePath, `sid-${i}`], {
              stdio: ['ignore', 'pipe', 'pipe'],
            })
            let out = ''
            let err = ''
            child.stdout.on('data', d => { out += d })
            child.stderr.on('data', d => { err += d })
            child.on('exit', code => {
              if (code === 0) resolve(out.trim())
              else reject(new Error(`child ${i} exited ${code}: ${err}`))
            })
          }),
        ),
      )
      assert.equal(new Set(names).size, 6)
      assert.deepEqual([...names].sort(), [
        'claude-subagent-fix',
        'claude-subagent-fix-2',
        'claude-subagent-fix-3',
        'claude-subagent-fix-4',
        'claude-subagent-fix-5',
        'claude-subagent-fix-6',
      ])
      assert.equal(list(dir, 'claude-subagent-', 50, storePath).length, 6)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('cleans up stale locks older than staleMs', async () => {
    const dir = makeTempDir()
    const storePath = path.join(dir, 'agy-sessions.json')
    const lockDir = `${storePath}.lock`
    try {
      fs.mkdirSync(lockDir, { recursive: true })
      const past = new Date(Date.now() - 35_000)
      fs.utimesSync(lockDir, past, past)
      const name = await claimName(dir, 'claude-subagent-stale', 'sid-stale', { model: 'm1' }, storePath)
      assert.equal(name, 'claude-subagent-stale')
      assert.equal(fs.existsSync(lockDir), false)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('throws on lock wait timeout instead of hanging', async () => {
    assert.equal(DEFAULT_LOCK_OPTS.staleMs, 30_000)
    assert.equal(DEFAULT_LOCK_OPTS.maxWaitMs, 10_000)
    const dir = makeTempDir()
    const storePath = path.join(dir, 'agy-sessions.json')
    const lockDir = `${storePath}.lock`
    try {
      fs.mkdirSync(lockDir, { recursive: true })
      await assert.rejects(
        () => claimName(dir, 'claude-subagent-wait', 'sid-wait', {}, storePath, { staleMs: 30_000, maxWaitMs: 250 }),
        /Timed out waiting for agy session store lock/,
      )
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('recovers from corrupt JSON by backing up the corrupt file', async () => {
    const dir = makeTempDir()
    const storePath = path.join(dir, 'agy-sessions.json')
    try {
      fs.writeFileSync(storePath, '{not valid json!!!', 'utf8')
      const name = await claimName(dir, 'claude-subagent-recover', 'sid-1', { model: 'm1' }, storePath)
      assert.equal(name, 'claude-subagent-recover')
      const files = fs.readdirSync(dir)
      assert.equal(files.some(f => f.startsWith('agy-sessions.json.corrupt-')), true)
      assert.equal(find(dir, 'claude-subagent-recover', storePath)?.sessionId, 'sid-1')
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('normalizes symlinked cwd paths (/tmp vs /private/tmp)', async () => {
    const dir = makeTempDir()
    const realTarget = path.join(dir, 'real-ws')
    const linkTarget = path.join(dir, 'link-ws')
    fs.mkdirSync(realTarget)
    fs.symlinkSync(realTarget, linkTarget)
    const storePath = path.join(dir, 'agy-sessions.json')
    try {
      assert.equal(normalizeCwd('/tmp'), fs.realpathSync('/tmp'))
      assert.equal(normalizeCwd(linkTarget), normalizeCwd(realTarget))
      await claimName(linkTarget, 'claude-subagent-sym', 'sid-sym', { model: 'm1' }, storePath)
      assert.equal(find(realTarget, 'claude-subagent-sym', storePath)?.sessionId, 'sid-sym')
      assert.equal(list(realTarget, 'claude-subagent-', 50, storePath).length, 1)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports touch, remove, and trims to MAX_SESSIONS (200)', async () => {
    const dir = makeTempDir()
    const storePath = path.join(dir, 'agy-sessions.json')
    try {
      const sessions = Array.from({ length: MAX_SESSIONS + 5 }, (_, i) => ({
        sessionId: `sid-${i}`,
        name: `claude-subagent-item-${i}`,
        cwd: normalizeCwd(dir),
        model: 'm1',
        createdAt: i,
        updatedAt: i,
      }))
      fs.writeFileSync(storePath, JSON.stringify({ version: 1, sessions }))
      await claimName(dir, 'claude-subagent-newest', 'sid-newest', { model: 'm2' }, storePath)
      const saved = JSON.parse(fs.readFileSync(storePath, 'utf8'))
      assert.equal(saved.sessions.length, MAX_SESSIONS)
      assert.equal(saved.sessions[0].sessionId, 'sid-newest')
      assert.equal(await touch('sid-newest', { model: 'm3' }, storePath), true)
      assert.equal(find(dir, 'claude-subagent-newest', storePath)?.model, 'm3')
      assert.equal(findById('sid-newest', storePath)?.name, 'claude-subagent-newest')
      assert.equal(findById('sid-nonexistent', storePath), undefined)
      assert.equal(await remove('sid-newest', storePath), true)
      assert.equal(find(dir, 'claude-subagent-newest', storePath), undefined)
    } finally {
      fs.rmSync(dir, { recursive: true, force: true })
    }
  })
})
