const QUOTA_RE = /\b429\b|RESOURCE_EXHAUSTED|quota|rate[- ]?limit|too many requests|exhausted/i
const AUTH_RE = /authentication required|auth_required|UNAUTHENTICATED|not authenticated|not logged in|please sign in|login required/i
const NOT_FOUND_RE = /session not found|conversation not found|unknown session/i

export function isSessionNotFoundError(err) {
  const code = err?.rpcError?.code ?? err?.code
  const msg = String(err?.rpcError?.message ?? err?.message ?? '')
  return code === -32002 || NOT_FOUND_RE.test(msg)
}

export function classifyError(err, stderrTail = '') {
  const code = err?.rpcError?.code ?? err?.code
  const rawMsg = String(err?.rpcError?.message ?? err?.message ?? err ?? 'unknown error')
  const combined = `${rawMsg}\n${stderrTail}`

  if (QUOTA_RE.test(combined)) {
    return {
      kind: 'quota',
      halt: true,
      message: `agy quota or rate limit reached (${rawMsg}). Run \`agy usage\` to check your quota, and do not retry.`,
    }
  }

  if ((code === -32000 && /auth/i.test(combined)) || AUTH_RE.test(combined)) {
    return {
      kind: 'auth',
      halt: true,
      message: `agy is not signed in (${rawMsg}). Run \`agy\` in a terminal to sign in, and do not retry.`,
    }
  }

  const tail = String(stderrTail ?? '').trim()
  return {
    kind: 'other',
    halt: false,
    message: tail && !rawMsg.includes(tail) ? `${rawMsg}\n${tail}` : rawMsg,
  }
}
