const QUOTA_RE = /\b429\b|RESOURCE_EXHAUSTED|quota|rate[- ]?limit|too many requests/i
const AUTH_RE = /\bauth(?:entication)?[ _-](?:required|failed)\b|UNAUTHENTICATED|not authenticated|not logged in|please sign in|login required/i
const NOT_FOUND_RE = /session not found|conversation not found|unknown session/i

export function isSessionNotFoundError(err) {
  const code = err?.rpcError?.code ?? err?.code
  const msg = String(err?.rpcError?.message ?? err?.message ?? '')
  return code === -32002 || NOT_FOUND_RE.test(msg)
}

export function classifyError(err, stderrTail = '') {
  const code = err?.rpcError?.code ?? err?.code
  const status = err?.rpcError?.data?.status ?? err?.status
  const rawMsg = String(err?.rpcError?.message ?? err?.message ?? err ?? 'unknown error')
  const capturedTail = err?.stderrTail?.trim() ?? ''
  const tail = String(stderrTail ?? '').trim() || capturedTail
  const classifyText = text => QUOTA_RE.test(text) ? 'quota' : AUTH_RE.test(text) ? 'auth' : undefined
  const classifyLastLine = stderr => {
    const line = stderr.slice(stderr.lastIndexOf('\n') + 1)
    if (!/\b(?:retrying|will retry|recovered)\b/i.test(line)) return classifyText(line)
  }
  const currentKind = code === 429 || status === 429 || status === 'RESOURCE_EXHAUSTED'
    ? 'quota'
    : status === 'UNAUTHENTICATED' ? 'auth' : classifyText(rawMsg)
  const transportClosed = err?.exitCode !== undefined || err?.transportClosed
  const kind = currentKind ?? (transportClosed
    ? classifyLastLine(tail) ?? classifyLastLine(capturedTail)
    : undefined)
  const detail = tail.slice(-600)
  const withTail = detail && !rawMsg.includes(detail) ? `${rawMsg}\n${detail}` : rawMsg
  const haltDetail = transportClosed ? withTail : rawMsg

  if (kind === 'quota') {
    return {
      kind: 'quota',
      halt: true,
      message: `agy quota or rate limit reached (${haltDetail}). Run \`agy usage\` to check your quota, and do not retry.`,
    }
  }

  if (kind === 'auth') {
    return {
      kind: 'auth',
      halt: true,
      message: `agy is not signed in (${haltDetail}). Run \`agy\` in a terminal to sign in, and do not retry.`,
    }
  }

  return {
    kind: 'other',
    halt: false,
    message: withTail,
  }
}
