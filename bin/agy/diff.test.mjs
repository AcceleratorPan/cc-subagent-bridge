import { describe, it } from 'node:test'
import assert from 'node:assert/strict'
import { mirrorPatch, parseHunks } from '../../hooks/core/mirror.ts'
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

  it('returns empty string for identical or nullish-empty texts', () => {
    assert.equal(unifiedHunk('same\n', 'same\n'), '')
    assert.equal(unifiedHunk(null, ''), '')
    assert.equal(unifiedHunk(undefined, ''), '')
  })
})

describe('buildPatchChanges', () => {
  it('mirrors both directions of a trailing newline edit, including an empty file', () => {
    for (const text of ['', 'hello', 'alpha\nhello', 'hello\r']) {
      const withNewline = text + '\n'
      for (const [oldText, newText] of [[text, withNewline], [withNewline, text]]) {
        const path = '/repo/a.txt'
        const changes = buildPatchChanges({ kind: 'edit', content: [{ type: 'diff', path, oldText, newText }] })
        const calls = mirrorPatch({ type: 'patch', status: 'completed', changes }, 'agy')
        assert.equal(calls.length, 1)
        assert.equal(calls[0].name, 'Edit')
        assert.deepEqual(calls[0].input, { file_path: path, old_string: oldText, new_string: newText })
        assert.equal(calls[0].answer.result.oldString, oldText)
        assert.equal(calls[0].answer.result.newString, newText)
        if (text) assert.match(changes[0].diff, /\\ No newline at end of file/)
      }
    }
  })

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

  it('mirrors an unchanged file move as a move alone', () => {
    const changes = buildPatchChanges({
      kind: 'move',
      content: [{ type: 'diff', path: '/repo/a.txt', newPath: '/repo/b.txt', oldText: 'same', newText: 'same' }],
    })
    const calls = mirrorPatch({ type: 'patch', status: 'completed', changes }, 'agy')
    assert.deepEqual(calls.map(call => call.name), ['Bash'])
  })

  it('mirrors distant replacements as separate edits before moving the file', () => {
    const lines = Array.from({ length: 128 }, (_, i) => `line ${i + 1}`)
    const revised = [...lines]
    revised[4] = 'early replacement'
    revised[127] = 'last replacement'
    const path = '/repo/a.txt'
    const changes = buildPatchChanges({
      kind: 'move',
      content: [{ type: 'diff', path, newPath: '/repo/b.txt', oldText: lines.join('\n'), newText: revised.join('\n') }],
    })
    assert.doesNotMatch(changes[0].diff, /line 64/)
    const calls = mirrorPatch({ type: 'patch', status: 'completed', changes }, 'agy')
    assert.deepEqual(calls.map(call => call.name), ['Edit', 'Edit', 'Bash'])
    for (const [call, start, end] of [[calls[0], 1, 8], [calls[1], 124, 128]]) {
      assert.deepEqual(call.input, {
        file_path: path,
        old_string: lines.slice(start, end).join('\n'),
        new_string: revised.slice(start, end).join('\n'),
      })
      assert.equal(call.answer.result.structuredPatch[0].oldStart, start + 1)
    }

    const changesWithNewline = buildPatchChanges({
      kind: 'edit',
      content: [{ type: 'diff', path, oldText: lines.join('\n'), newText: revised.join('\n') + '\n' }],
    })
    const [call, extra] = mirrorPatch({ type: 'patch', status: 'completed', changes: changesWithNewline }, 'agy')
    assert.equal(extra, undefined)
    assert.equal(call.input.old_string, lines.slice(1).join('\n'))
    assert.equal(call.input.new_string, revised.slice(1).join('\n') + '\n')
  })
})
