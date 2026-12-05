import type { Register } from 'claude-code'
import { codexBackend } from './backends/codex/adapter'
import { registerBridge } from './core/bridge'

export const register: Register = (on, rawOptions) => registerBridge(on, rawOptions, [codexBackend])
