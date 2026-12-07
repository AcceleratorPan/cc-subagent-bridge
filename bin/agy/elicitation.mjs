const isObject = value => value !== null && typeof value === 'object' && !Array.isArray(value)

function choices(field) {
  if (field?.enum !== undefined) return field.enum
  const options = field?.oneOf ?? field?.anyOf
  return Array.isArray(options) ? options.map(option => option?.const) : undefined
}

function matches(field, value) {
  switch (field.type) {
    case 'string': {
      if (typeof value !== 'string') return false
      const length = [...value].length
      const options = choices(field)
      // shortcut: leave pattern and format validation to the agent until a bounded validator is available.
      return !(length < field.minLength || length > field.maxLength) && (!options || options.includes(value))
    }
    case 'number':
    case 'integer':
      return Number.isFinite(value) &&
        (field.type !== 'integer' || Number.isInteger(value)) &&
        !(value < field.minimum || value > field.maximum)
    case 'boolean':
      return typeof value === 'boolean'
    case 'array': {
      const options = choices(field.items)
      return Array.isArray(value) && options &&
        !(value.length < field.minItems || value.length > field.maxItems) &&
        value.every(item => typeof item === 'string' && options.includes(item))
    }
    default:
      return false
  }
}

function exampleValue(field) {
  if (field.default !== undefined) return field.default
  switch (field.type) {
    case 'string':
      return choices(field)?.[0] ?? 'Your answer'
    case 'number':
    case 'integer':
      return field.minimum ?? Math.min(0, field.maximum ?? 0)
    case 'boolean':
      return true
    case 'array':
      return (choices(field.items) ?? []).slice(0, field.minItems ?? 1)
  }
}

export function elicitationQuestion({ message, requestedSchema: schema }) {
  if (typeof message !== 'string' || schema?.type !== 'object' || !isObject(schema.properties)) return
  const fields = Object.entries(schema.properties)
  const required = schema.required ?? []
  const supportsChoices = field => {
    const options = choices(field)
    return Array.isArray(options) && options.every(value => typeof value === 'string')
  }
  if (!Array.isArray(required) || required.some(name => typeof name !== 'string' || !Object.hasOwn(schema.properties, name))) return
  if (fields.some(([, field]) =>
    !isObject(field) ||
    !['string', 'number', 'integer', 'boolean', 'array'].includes(field.type) ||
    (field.type === 'array' && ((field.items?.type !== undefined && field.items.type !== 'string') || !supportsChoices(field.items))) ||
    (field.type === 'string' && (field.enum !== undefined || field.oneOf !== undefined || field.anyOf !== undefined) && !supportsChoices(field))
  )) return

  const exampleFields = required.length ? fields.filter(([key]) => required.includes(key)) : fields.slice(0, 1)
  const example = JSON.stringify(Object.fromEntries(exampleFields.map(([key, field]) => [key, exampleValue(field)])))
  const text = [
    message,
    `AGY form fields and constraints:\n${JSON.stringify(schema)}`,
    `Example response shape: ${example}`,
  ].join('\n\n')

  return {
    text,
    summary: 'AGY needs an answer',
    cancelled: { action: 'cancel' },
    parse(answer) {
      if (answer === null) return { result: { action: 'decline' } }
      if (!isObject(answer)) return { reason: 'Answer with an AGY form JSON object or null.' }
      const missing = required.find(name => !Object.hasOwn(answer, name))
      if (missing !== undefined) return { reason: `Missing AGY form field ${JSON.stringify(missing)}.` }
      for (const [key, value] of Object.entries(answer)) {
        if (!Object.hasOwn(schema.properties, key) || !matches(schema.properties[key], value)) {
          return { reason: `Unexpected or invalid AGY form field ${JSON.stringify(key)}.` }
        }
      }
      return { result: { action: 'accept', content: answer } }
    },
  }
}
