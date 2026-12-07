import { createRequire } from 'node:module'

export const { version: VERSION } = createRequire(import.meta.url)('../.claude-plugin/plugin.json')
