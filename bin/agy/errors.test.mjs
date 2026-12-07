import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { classifyError, isSessionNotFoundError } from './errors.mjs'

describe('classifyError', () => {
  it('classifies quota and 429 rate-limit errors with halt=true', () => {
    for (const err of [
      { code: 429, message: 'Too Many Requests' },
      { rpcError: { code: 429, message: 'Too busy' } },
      { rpcError: { code: -32000, message: 'Too busy', data: { status: 'RESOURCE_EXHAUSTED' } } },
      new Error('HTTP 429 RESOURCE_EXHAUSTED'),
      new Error('You have exceeded your quota'),
      new Error('Rate limit hit'),
    ]) {
      const c = classifyError(err)
      assert.equal(c.kind, 'quota')
      assert.equal(c.halt, true)
      assert.match(c.message, /agy usage/)
    }
  })

  it('classifies P0-calibrated -32000 Authentication required and auth errors with halt=true', () => {
    for (const err of [
      { rpcError: { code: -32000, message: 'Authentication required' } },
      new Error('auth_required'),
      new Error('UNAUTHENTICATED: please sign in'),
      new Error('User is not logged in'),
    ]) {
      const c = classifyError(err)
      assert.equal(c.kind, 'auth')
      assert.equal(c.halt, true)
      assert.match(c.message, /sign in/i)
    }
  })

  it('classifies other errors with halt=false and appends stderr tail', () => {
    const c = classifyError(new Error('network reset'), 'connection dropped')
    assert.equal(c.kind, 'other')
    assert.equal(c.halt, false)
    assert.match(c.message, /network reset/)
    assert.match(c.message, /connection dropped/)
  })

  it('uses the full captured stderr for auth and quota even if the latest tail differs', () => {
    for (const [signal, kind] of [['UNAUTHENTICATED', 'auth'], ['HTTP 429', 'quota']]) {
      const error = Object.assign(new Error('agy acp exited (1)'), {
        exitCode: 1,
        stderrTail: signal + ' background'.repeat(100),
      })
      const result = classifyError(error, 'latest diagnostic')
      assert.equal(result.kind, kind)
      assert.equal(result.halt, true)
      assert.match(result.message, /latest diagnostic/)
    }
  })
})

describe('isSessionNotFoundError', () => {
  it('matches P0-calibrated -32002 and Session not found messages', () => {
    assert.equal(isSessionNotFoundError({ rpcError: { code: -32002, message: 'Session not found: abc' } }), true)
    assert.equal(isSessionNotFoundError(new Error('Unknown session id')), true)
    assert.equal(isSessionNotFoundError(new Error('timeout')), false)
  })
})
