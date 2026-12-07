import assert from 'node:assert/strict'
import { setTimeout as delay } from 'node:timers/promises'
import { test } from 'node:test'
import { AcpClient } from './acp-client.mjs'
import { classifyError } from './errors.mjs'

test('ACP drains the final diagnostic before failing a pending request on exit', async () => {
  const client = new AcpClient(process.execPath, ['-e', `
    process.stdin.once('data', () => process.stderr.write('429 RESOURCE_EXHAUSTED\\n', () => process.exit(1)))
  `], process.cwd())
  client.child.stderr.pause()
  client.child.once('exit', () => client.child.stderr.resume())
  try {
    await assert.rejects(client.request('session/prompt', {}, 1000), err => {
      assert.match(err.stderrTail, /429 RESOURCE_EXHAUSTED/)
      const { kind, halt } = classifyError(err)
      assert.deepEqual({ kind, halt }, { kind: 'quota', halt: true })
      return true
    })
  } finally {
    await client.close()
  }
})

test('ACP settles long requests when stdin is unwritable or reports an asynchronous write error', async () => {
  for (const asyncWrite of [false, true]) {
    const client = new AcpClient(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], process.cwd())
    try {
      if (asyncWrite) {
        client.child.stdin._write = (_chunk, _encoding, callback) => setImmediate(callback, new Error('broken test pipe'))
      } else {
        client.child.stdin.destroy()
      }
      const request = client.request('session/prompt', {}, null)
      await assert.rejects(Promise.race([request, delay(1000, undefined, { ref: false })]), /not writable|broken test pipe/)
      assert.equal(client.pending.size, 0)
    } finally {
      await client.close(500)
    }
  }
})
