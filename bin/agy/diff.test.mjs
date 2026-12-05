import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { parseHunks } from '../../hooks/core/mirror.ts'
import { buildPatchChanges, unifiedHunk } from './diff.mjs'

describe('unifiedHunk', () => {
  it('trims common prefix and suffix and keeps 3 context lines parseable by parseHunks', () => {
    const oldText = ['1', '2', '3', '4', 'old', '6', '7', '8', '9'].join('\n') + '\n'
    const newText = ['1', '2', '3', '4', 'NEW', '6', '7', '8', '9'].join('\n') + '\n'
    const diff = unifiedHunk(oldText, newText)
    assert.equal(diff, '@@ -2,7 +2,7 @@\n 2\n 3\n 4\n-old\n+NEW\n 6\n 7\n 8')
    const hunks = parseHunks(diff)
    assert.equal(hunks.length, 1)
    assert.equal(hunks[0].oldStart, 2)
    assert.equal(hunks[0].oldLines, 7)
    assert.equal(hunks[0].newStart, 2)
    assert.equal(hunks[0].newLines, 7)
  })

  it('handles T0.3 hello.txt edit cleanly', () => {
    const diff = unifiedHunk('alpha\nbeta\ngamma\n', 'alpha\nBETA\ngamma\n')
    assert.equal(diff, '@@ -1,3 +1,3 @@\n alpha\n-beta\n+BETA\n gamma')
    const hunks = parseHunks(diff)
    assert.equal(hunks.length, 1)
    assert.deepEqual(hunks[0].lines, [' alpha', '-beta', '+BETA', ' gamma'])
  })

  it('returns empty string for identical texts', () => {
    assert.equal(unifiedHunk('same\n', 'same\n'), '')
  })
})

describe('buildPatchChanges', () => {
  it('handles added files (oldText == null), updates, deletes, and moves', () => {
    const add = buildPatchChanges({
      kind: 'edit',
      content: [{ type: 'diff', path: '/repo/new.txt', newText: 'hi\n' }],
    })
    assert.deepEqual(add, [{ path: '/repo/new.txt', kind: 'add', movePath: null, diff: 'hi\n' }])

    const update = buildPatchChanges({
      kind: 'edit',
      content: [{ type: 'diff', path: '/repo/a.txt', oldText: 'one\n', newText: 'ONE\n' }],
    })
    assert.equal(update[0].kind, 'update')
    assert.equal(parseHunks(update[0].diff).length, 1)

    const del = buildPatchChanges({
      kind: 'delete',
      locations: [{ path: '/repo/old.txt' }],
      content: [],
    })
    assert.deepEqual(del, [{ path: '/repo/old.txt', kind: 'delete', movePath: null, diff: '' }])

    const moved = buildPatchChanges({
      kind: 'move',
      rawInput: { Destination: '/repo/b.txt' },
      content: [{ type: 'diff', path: '/repo/a.txt', oldText: 'x\n', newText: 'y\n' }],
    })
    assert.equal(moved[0].movePath, '/repo/b.txt')
  })
})
