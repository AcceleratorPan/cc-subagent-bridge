#!/usr/bin/env node
// Local stdio MCP server for AGY ACP `mcpServers`, exposing only `send_message`
// and forwarding calls to `agy-agent.mjs`'s control Unix socket.

import http from 'node:http'
import { createInterface } from 'node:readline'
import { SEND_MESSAGE_TOOL } from '../bridge-tools.mjs'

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
const send = obj => {
  try {
    process.stdout.write(JSON.stringify(obj) + '\n')
  } catch {}
}

const rl = createInterface({ input: process.stdin })
rl.on('close', () => process.exit(0))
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
          serverInfo: { name: 'cc-bridge', version: '0.4.0' },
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
      const toolName = params?.name
      if (toolName !== 'send_message') {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `Unknown tool: ${toolName}` }],
            isError: true,
          },
        })
        break
      }
      try {
        const res = await postSocket(socketPath, '/outbound-call', {
          tool: 'send_message',
          arguments: params?.arguments ?? {},
        })
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: String(res?.text ?? '') }],
            isError: Boolean(res?.isError),
          },
        })
      } catch (err) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: `cc-subagent-bridge error: ${err.message}` }],
            isError: true,
          },
        })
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
