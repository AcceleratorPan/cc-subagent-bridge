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
  const status = err?.rpcError?.data?.status ?? err?.status
  const rawMsg = String(err?.rpcError?.message ?? err?.message ?? err ?? 'unknown error')
  const capturedTail = err?.stderrTail?.trim() ?? ''
  const tail = String(stderrTail ?? '').trim() || capturedTail
  const combined = `${rawMsg}\n${tail}${tail.includes(capturedTail) ? '' : `\n${capturedTail}`}`
  const haltDetail = err?.exitCode !== undefined && tail ? `${rawMsg}: ${tail.slice(-400)}` : rawMsg

  if (code === 429 || status === 429 || status === 'RESOURCE_EXHAUSTED' || QUOTA_RE.test(combined)) {
    return {
      kind: 'quota',
      halt: true,
      message: `agy quota or rate limit reached (${haltDetail}). Run \`agy usage\` to check your quota, and do not retry.`,
    }
  }

  if ((code === -32000 && /auth/i.test(combined)) || AUTH_RE.test(combined)) {
    return {
      kind: 'auth',
      halt: true,
      message: `agy is not signed in (${haltDetail}). Run \`agy\` in a terminal to sign in, and do not retry.`,
    }
  }

  return {
    kind: 'other',
    halt: false,
    message: tail && !rawMsg.includes(tail) ? `${rawMsg}\n${tail}` : rawMsg,
  }
}
