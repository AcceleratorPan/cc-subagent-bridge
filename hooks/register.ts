import type { Register } from 'claude-code'
import { agyBackend } from './backends/agy/adapter'
import { codexBackend } from './backends/codex/adapter'
import { registerBridge } from './core/bridge'

export const register: Register = (on, rawOptions) => registerBridge(on, rawOptions, [codexBackend, agyBackend])
