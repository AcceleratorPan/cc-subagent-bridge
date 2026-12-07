import { describe, expect, test } from 'claude-code/testing'
import { movedLast, pluginsAfter } from './order'

const enabled = {
  'helper@builtin': true,
  'my-bridge@my-bridge': true,
  'agent-radar@claude-code-mods': true,
  'old@claude-code-mods': false,
  'mission-control@claude-code-mods': true,
}

describe('plugin order', () => {
  test('names the enabled plugins after the bridge', () => {
    expect(pluginsAfter(enabled, 'my-bridge')).toEqual(['agent-radar@claude-code-mods', 'mission-control@claude-code-mods'])
    expect(pluginsAfter({ 'a@m': true, 'my-bridge@x': true }, 'my-bridge')).toEqual([])
    expect(pluginsAfter({ 'a@m': true }, 'my-bridge')).toEqual([])
  })

  test('moves the bridge last and keeps everything else', () => {
    const text = JSON.stringify({ model: 'opus', enabledPlugins: { 'my-bridge@old': false, ...enabled }, env: { A: '1' } }, null, 2)
    const moved = JSON.parse(movedLast(text, 'my-bridge')!)
    expect(Object.keys(moved.enabledPlugins).at(-1)).toBe('my-bridge@my-bridge')
    expect(Object.keys(moved.enabledPlugins)[0]).toBe('my-bridge@old')
    expect(Object.keys(moved.enabledPlugins)).toHaveLength(6)
    expect(moved.model).toBe('opus')
    expect(moved.env).toEqual({ A: '1' })
  })

  test('leaves a bridge already last alone', () => {
    expect(movedLast(JSON.stringify({ enabledPlugins: { 'a@m': true, 'my-bridge@x': true } }), 'my-bridge')).toBeUndefined()
  })
})
