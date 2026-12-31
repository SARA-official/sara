const MAX_EVENT_LINES = 128
const MAX_EVENT_LINE_BYTES = 16 * 1024
const MAX_JSON_DEPTH = 16
const MAX_IDENTIFIER_BYTES = 300

export type CodexNormalizedEventV1 =
  | {
      readonly type: 'session.started'
      readonly sessionId: string
      readonly engineVersion: string
      readonly cwd: string
    }
  | {
      readonly type: 'turn.started'
      readonly sessionId: string
    }
  | {
      readonly type: 'turn.completed'
      readonly sessionId: string
      readonly usage: {
        readonly inputTokens: number
        readonly cachedInputTokens: number
        readonly outputTokens: number
      }
    }

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value)

const exactKeys = (value: Record<string, unknown>, expected: readonly string[]): boolean => {
  const actual = Object.keys(value).sort()
  const sortedExpected = [...expected].sort()
  return (
    actual.length === sortedExpected.length &&
    actual.every((key, index) => key === sortedExpected[index])
  )
}

const boundedIdentifier = (value: unknown, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > MAX_IDENTIFIER_BYTES ||
    !/^[A-Za-z0-9][A-Za-z0-9._:/-]*$/u.test(value)
  ) {
    throw new Error(`Codex structured ${label} is invalid`)
  }
  return value
}

const boundedSessionIdentifier = (value: unknown): string => {
  const identifier = boundedIdentifier(value, 'session identifier')
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u.test(identifier)) {
    throw new Error('Codex structured session identifier is invalid')
  }
  return identifier
}

const boundedText = (value: unknown, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 8 * 1024 ||
    value.includes('\0')
  ) {
    throw new Error(`Codex structured ${label} is invalid`)
  }
  return value
}

const boundedInteger = (value: unknown, label: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > 1_000_000_000) {
    throw new Error(`Codex structured ${label} is invalid`)
  }
  return value as number
}

const rejectDuplicateJsonMembers = (text: string): void => {
  let cursor = 0
  const skipWhitespace = () => {
    while (/\s/u.test(text[cursor] ?? '')) cursor += 1
  }
  const parseString = (): string => {
    const start = cursor
    cursor += 1
    while (cursor < text.length) {
      if (text[cursor] === '\\') {
        cursor += 2
        continue
      }
      if (text[cursor] === '"') {
        cursor += 1
        return JSON.parse(text.slice(start, cursor)) as string
      }
      cursor += 1
    }
    throw new Error('unterminated JSON string')
  }
  const parseValue = (depth: number): void => {
    if (depth > MAX_JSON_DEPTH) throw new Error('JSON nesting is too deep')
    skipWhitespace()
    if (text[cursor] === '{') {
      cursor += 1
      skipWhitespace()
      const keys = new Set<string>()
      if (text[cursor] === '}') {
        cursor += 1
        return
      }
      while (cursor < text.length) {
        if (text[cursor] !== '"') throw new Error('invalid JSON object key')
        const key = parseString()
        if (keys.has(key)) throw new Error('duplicate JSON object key')
        keys.add(key)
        skipWhitespace()
        if (text[cursor] !== ':') throw new Error('invalid JSON object separator')
        cursor += 1
        parseValue(depth + 1)
        skipWhitespace()
        if (text[cursor] === '}') {
          cursor += 1
          return
        }
        if (text[cursor] !== ',') throw new Error('invalid JSON object delimiter')
        cursor += 1
        skipWhitespace()
      }
      throw new Error('unterminated JSON object')
    }
    if (text[cursor] === '[') {
      cursor += 1
      skipWhitespace()
      if (text[cursor] === ']') {
        cursor += 1
        return
      }
      while (cursor < text.length) {
        parseValue(depth + 1)
        skipWhitespace()
        if (text[cursor] === ']') {
          cursor += 1
          return
        }
        if (text[cursor] !== ',') throw new Error('invalid JSON array delimiter')
        cursor += 1
      }
      throw new Error('unterminated JSON array')
    }
    if (text[cursor] === '"') {
      parseString()
      return
    }
    const start = cursor
    while (cursor < text.length && !/[\s,\]}]/u.test(text[cursor] ?? '')) cursor += 1
    if (cursor === start) throw new Error('invalid JSON value')
  }
  parseValue(0)
  skipWhitespace()
  if (cursor !== text.length) throw new Error('trailing JSON data')
}

const parseLine = (line: string): Record<string, unknown> => {
  let parsed: unknown
  try {
    rejectDuplicateJsonMembers(line)
    parsed = JSON.parse(line) as unknown
  } catch {
    throw new Error('Codex structured output is not valid NDJSON')
  }
  if (!isRecord(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw new Error('Codex structured event is invalid')
  }
  return parsed
}

const validateDiscardedItem = (value: unknown): string => {
  if (!isRecord(value) || Object.getPrototypeOf(value) !== Object.prototype) {
    throw new Error('Codex structured item is invalid')
  }
  if (value.type === 'agent_message') {
    if (!exactKeys(value, ['id', 'text', 'type'])) {
      throw new Error('Codex structured agent message is unsupported')
    }
    const itemId = boundedIdentifier(value.id, 'item identifier')
    boundedText(value.text, 'agent message')
    return itemId
  }
  throw new Error('Codex structured item type is unsupported')
}

/**
 * Parses only the package-recorded `codex exec --json` profile. Agent prose is validated only as
 * bounded framing and deliberately discarded; normalized lifecycle observations are canonical.
 */
export function parseCodexExecJsonlV1(
  stdout: string,
  expected: {
    readonly engineVersion: string
    readonly cwd: string
    readonly sessionId?: string
  }
): readonly CodexNormalizedEventV1[] {
  if (stdout.length === 0 || !stdout.endsWith('\n') || stdout.includes('\r')) {
    throw new Error('Codex structured output must be LF-terminated NDJSON')
  }
  const lines = stdout.slice(0, -1).split('\n')
  if (lines.length < 3 || lines.length > MAX_EVENT_LINES || lines.some((line) => line === '')) {
    throw new Error('Codex structured event count is invalid')
  }
  if (lines.some((line) => Buffer.byteLength(line, 'utf8') > MAX_EVENT_LINE_BYTES)) {
    throw new Error('Codex structured event exceeded its byte limit')
  }

  const normalized: CodexNormalizedEventV1[] = []
  const observedItemIds = new Set<string>()
  let sessionId: string | undefined
  let turnStarted = false
  let completed = false

  for (const [index, line] of lines.entries()) {
    if (completed) throw new Error('Codex structured output continued after its terminal event')
    const event = parseLine(line)
    if (event.type === 'thread.started') {
      if (index !== 0 || !exactKeys(event, ['thread_id', 'type'])) {
        throw new Error('Codex structured thread event is unsupported')
      }
      sessionId = boundedSessionIdentifier(event.thread_id)
      if (expected.sessionId !== undefined && sessionId !== expected.sessionId) {
        throw new Error('Codex structured session does not match the invocation')
      }
      normalized.push(
        Object.freeze({
          type: 'session.started',
          sessionId,
          engineVersion: expected.engineVersion,
          cwd: expected.cwd,
        })
      )
      continue
    }
    if (event.type === 'turn.started') {
      if (sessionId === undefined || turnStarted || index !== 1 || !exactKeys(event, ['type'])) {
        throw new Error('Codex structured turn start is unsupported')
      }
      turnStarted = true
      normalized.push(Object.freeze({ type: 'turn.started', sessionId }))
      continue
    }
    if (event.type === 'item.completed') {
      if (sessionId === undefined || !turnStarted || !exactKeys(event, ['item', 'type'])) {
        throw new Error('Codex structured item event is unsupported')
      }
      const itemId = validateDiscardedItem(event.item)
      if (observedItemIds.has(itemId)) {
        throw new Error('Codex structured item identifier is duplicated')
      }
      observedItemIds.add(itemId)
      continue
    }
    if (event.type === 'turn.completed') {
      if (
        sessionId === undefined ||
        !turnStarted ||
        index !== lines.length - 1 ||
        !exactKeys(event, ['type', 'usage']) ||
        !isRecord(event.usage) ||
        !exactKeys(event.usage, ['cached_input_tokens', 'input_tokens', 'output_tokens'])
      ) {
        throw new Error('Codex structured turn completion is unsupported')
      }
      const inputTokens = boundedInteger(event.usage.input_tokens, 'input tokens')
      const cachedInputTokens = boundedInteger(
        event.usage.cached_input_tokens,
        'cached input tokens'
      )
      const outputTokens = boundedInteger(event.usage.output_tokens, 'output tokens')
      if (cachedInputTokens > inputTokens) {
        throw new Error('Codex structured cached input tokens exceed total input tokens')
      }
      normalized.push(
        Object.freeze({
          type: 'turn.completed',
          sessionId,
          usage: Object.freeze({
            inputTokens,
            cachedInputTokens,
            outputTokens,
          }),
        })
      )
      completed = true
      continue
    }
    throw new Error('Codex structured event type is unsupported')
  }

  if (sessionId === undefined || !turnStarted || !completed) {
    throw new Error('Codex structured output is incomplete')
  }
  return Object.freeze(normalized)
}
