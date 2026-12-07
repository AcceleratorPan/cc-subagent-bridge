export function emit(event) {
  try {
    process.stdout.write(JSON.stringify(event) + '\n')
  } catch {}
}

export async function readStdin() {
  process.stdin.setEncoding('utf8')
  let text = ''
  for await (const chunk of process.stdin) text += chunk
  return text
}

export function truncateCommandOutput(text) {
  const limit = 30_000
  return text.length > limit ? text.slice(0, limit) + '\n… (output truncated)' : text
}

export function steerWarnings(notSubmitted, unknown) {
  const warnings = []
  if (notSubmitted) warnings.push(`Accepted steer messages not submitted: ${notSubmitted}.`)
  if (unknown) warnings.push(`Accepted steer messages with unknown submission result: ${unknown}.`)
  return warnings
}
