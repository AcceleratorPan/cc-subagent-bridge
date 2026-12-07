#!/usr/bin/env node
// Local stdio MCP server for AGY ACP `mcpServers`, exposing only `send_message`
// and forwarding calls to `agy-agent.mjs`'s control Unix socket.

import http from 'node:http'
import { createInterface } from 'node:readline'
import { emit as send } from '../bridge-io.mjs'
import { BRIDGE_MCP_SERVER, SEND_MESSAGE_TOOL } from '../bridge-tools.mjs'
import { VERSION } from '../bridge-version.mjs'

function parseSocketArg(argv) {
  const idx = argv.indexOf('--socket')
  if (idx >= 0 && argv[idx + 1]) return argv[idx + 1]
  return process.env.CC_BRIDGE_SOCKET || ''
}

function postSocket(socketPath, route, payload, timeoutMs = 120_000) {
  return new Promise((resolve, reject) => {
    if (!socketPath) {
      reject(new Error('missing control socket path'))
      return
    }
    const req = http.request(
      {
        socketPath,
        path: route,
        method: 'POST',
        headers: { 'content-type': 'application/json' },
      },
      res => {
        let body = ''
        res.setEncoding('utf8')
        res.once('error', reject)
        res.on('data', chunk => {
          body += chunk
        })
        res.on('end', () => {
          try {
            const parsed = JSON.parse(body || '{}')
            if (res.statusCode && res.statusCode >= 400) {
              reject(new Error(parsed.reason || `bridge returned HTTP ${res.statusCode}`))
            } else {
              resolve(parsed)
            }
          } catch (err) {
            reject(err)
          }
        })
      },
    )
    req.setTimeout(timeoutMs, () => req.destroy(new Error(`bridge call timed out after ${timeoutMs}ms`)))
    req.on('error', reject)
    req.end(JSON.stringify(payload))
  })
}

const socketPath = parseSocketArg(process.argv.slice(2))
const rl = createInterface({ input: process.stdin })
const stop = () => process.exit(0)
process.stdout.on('error', stop)
rl.on('close', stop)
rl.on('line', async line => {
  if (!line.trim()) return
  let msg
  try {
    msg = JSON.parse(line)
  } catch {
    return
  }
  if (msg.id === undefined) return

  const { id, method, params = {} } = msg
  switch (method) {
    case 'initialize':
      send({
        jsonrpc: '2.0',
        id,
        result: {
          protocolVersion: params?.protocolVersion || '2025-11-25',
          capabilities: { tools: {} },
          serverInfo: { name: BRIDGE_MCP_SERVER, version: VERSION },
        },
      })
      break

    case 'ping':
      send({ jsonrpc: '2.0', id, result: {} })
      break

    case 'tools/list':
      send({ jsonrpc: '2.0', id, result: { tools: [SEND_MESSAGE_TOOL] } })
      break

    case 'tools/call': {
      const toolReply = (text, isError) => send({
        jsonrpc: '2.0',
        id,
        result: { content: [{ type: 'text', text }], isError },
      })
      const toolName = params?.name
      if (toolName !== SEND_MESSAGE_TOOL.name) {
        toolReply(`Unknown tool: ${toolName}`, true)
        break
      }
      try {
        const res = await postSocket(socketPath, '/outbound-call', {
          tool: SEND_MESSAGE_TOOL.name,
          arguments: params?.arguments ?? {},
        })
        toolReply(String(res?.text ?? ''), Boolean(res?.isError))
      } catch (err) {
        toolReply(`cc-subagent-bridge error: ${err.message}`, true)
      }
      break
    }

    default:
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      })
  }
})
