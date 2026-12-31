const MAX_EVENT_LINES = 128
const MAX_EVENT_LINE_BYTES = 16 * 1024
const MAX_IDENTIFIER_BYTES = 300

export type ClaudeNormalizedEventV1 =
  | {
      readonly type: 'session.started'
      readonly sessionId: string
      readonly cwd: string
      readonly model: string
      readonly engineVersion: string
    }
  | {
      readonly type: 'turn.observed'
      readonly sessionId: string
      readonly messageId: string
      readonly stopReason: 'end_turn'
    }
  | {
      readonly type: 'session.completed'
      readonly sessionId: string
      readonly durationMs: number
      readonly turnCount: number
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
    throw new Error(`Claude structured ${label} is invalid`)
  }
  return value
}

const boundedText = (value: unknown, label: string): string => {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    Buffer.byteLength(value, 'utf8') > 4 * 1024 ||
    value.includes('\0') ||
    /[\r\n]/u.test(value)
  ) {
    throw new Error(`Claude structured ${label} is invalid`)
  }
  return value
}

const boundedInteger = (value: unknown, maximum: number, label: string): number => {
  if (!Number.isSafeInteger(value) || (value as number) < 0 || (value as number) > maximum) {
    throw new Error(`Claude structured ${label} is invalid`)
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
  const parseValue = (): void => {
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
        parseValue()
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
        parseValue()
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
  parseValue()
  skipWhitespace()
  if (cursor !== text.length) throw new Error('trailing JSON data')
}

const parseLine = (line: string): Record<string, unknown> => {
  let parsed: unknown
  try {
    rejectDuplicateJsonMembers(line)
    parsed = JSON.parse(line) as unknown
  } catch {
    throw new Error('Claude structured output is not valid NDJSON')
  }
  if (!isRecord(parsed) || Object.getPrototypeOf(parsed) !== Object.prototype) {
    throw new Error('Claude structured event is invalid')
  }
  return parsed
}

/**
 * Parses only the package-recorded Claude structured-stream profile. Assistant prose and content
 * are deliberately not part of this grammar: the resulting events are lifecycle observations,
 * never a projection derived from terminal text.
 */
export function parseClaudeStructuredStreamV1(
  stdout: string,
  expected: {
    readonly engineVersion: string
    readonly cwd: string
    readonly sessionId?: string
  }
): readonly ClaudeNormalizedEventV1[] {
  if (stdout.length === 0 || !stdout.endsWith('\n') || stdout.includes('\r')) {
    throw new Error('Claude structured output must be LF-terminated NDJSON')
  }
  const lines = stdout.slice(0, -1).split('\n')
  if (lines.length === 0 || lines.length > MAX_EVENT_LINES || lines.some((line) => line === '')) {
    throw new Error('Claude structured event count is invalid')
  }
  if (lines.some((line) => Buffer.byteLength(line, 'utf8') > MAX_EVENT_LINE_BYTES)) {
    throw new Error('Claude structured event exceeded its byte limit')
  }

  const normalized: ClaudeNormalizedEventV1[] = []
  const observedMessageIds = new Set<string>()
  let sessionId: string | undefined
  let completed = false

  for (const [index, line] of lines.entries()) {
    if (completed) throw new Error('Claude structured output continued after its terminal event')
    const event = parseLine(line)
    if (event.type === 'system') {
      if (
        index !== 0 ||
        !exactKeys(event, [
          'claude_code_version',
          'cwd',
          'model',
          'session_id',
          'subtype',
          'type',
        ]) ||
        event.subtype !== 'init'
      ) {
        throw new Error('Claude structured system event is unsupported')
      }
      const observedSessionId = boundedIdentifier(event.session_id, 'session identifier')
      const cwd = boundedText(event.cwd, 'working directory')
      const model = boundedIdentifier(event.model, 'model identifier')
      const engineVersion = boundedIdentifier(event.claude_code_version, 'engine version')
      if (
        cwd !== expected.cwd ||
        engineVersion !== expected.engineVersion ||
        (expected.sessionId !== undefined && observedSessionId !== expected.sessionId)
      ) {
        throw new Error('Claude structured initialization does not match the invocation')
      }
      sessionId = observedSessionId
      normalized.push(
        Object.freeze({
          type: 'session.started',
          sessionId,
          cwd,
          model,
          engineVersion,
        })
      )
      continue
    }

    if (event.type === 'assistant') {
      if (
        sessionId === undefined ||
        !exactKeys(event, ['message', 'session_id', 'type']) ||
        event.session_id !== sessionId ||
        !isRecord(event.message) ||
        !exactKeys(event.message, ['id', 'role', 'stop_reason']) ||
        event.message.role !== 'assistant' ||
        event.message.stop_reason !== 'end_turn'
      ) {
        throw new Error('Claude structured assistant event is unsupported')
      }
      const messageId = boundedIdentifier(event.message.id, 'message identifier')
      if (observedMessageIds.has(messageId)) {
        throw new Error('Claude structured assistant message identifier is duplicated')
      }
      observedMessageIds.add(messageId)
      normalized.push(
        Object.freeze({
          type: 'turn.observed',
          sessionId,
          messageId,
          stopReason: 'end_turn',
        })
      )
      continue
    }

    if (event.type === 'result') {
      if (
        sessionId === undefined ||
        !exactKeys(event, [
          'duration_ms',
          'is_error',
          'num_turns',
          'session_id',
          'subtype',
          'type',
        ]) ||
        event.subtype !== 'success' ||
        event.is_error !== false ||
        event.session_id !== sessionId ||
        index !== lines.length - 1
      ) {
        throw new Error('Claude structured result event is unsupported')
      }
      const turnCount = boundedInteger(event.num_turns, 10_000, 'turn count')
      if (turnCount !== observedMessageIds.size) {
        throw new Error('Claude structured turn count does not match observed turns')
      }
      normalized.push(
        Object.freeze({
          type: 'session.completed',
          sessionId,
          durationMs: boundedInteger(event.duration_ms, 24 * 60 * 60_000, 'duration'),
          turnCount,
        })
      )
      completed = true
      continue
    }

    throw new Error('Claude structured event type is unsupported')
  }

  if (sessionId === undefined || !completed) {
    throw new Error('Claude structured output is incomplete')
  }
  return Object.freeze(normalized)
}
