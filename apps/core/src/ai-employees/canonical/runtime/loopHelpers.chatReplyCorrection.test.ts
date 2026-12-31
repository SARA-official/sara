import { describe, expect, it } from 'vitest'
import { validationError } from '../tools/executor/errors'
import {
  buildChatReplyRejectionDiagnostic,
  chatReplyRejectionMessage,
  chatReplyRejectionReason,
  isCorrectableChatReplyRejection,
  isKnownPreDispatchChatReplySchemaFailure,
} from './loopHelpers'
import { parseToolResultError } from './loopToolSupport'

interface RejectedChatReplyEnvelope {
  readonly error_code: string
  readonly message: string
  readonly detected: {
    readonly provider_argument_error_code: string
    readonly source_error_code: string
  }
}

const envelopeOf = (result: string): RejectedChatReplyEnvelope =>
  JSON.parse(result) as RejectedChatReplyEnvelope

// The rejected chat_message_create envelopes. The standard one carries the English message the
// runtime emits now; the legacy one is the unchanged German receipt observed on Demo and stays a
// separate, readable input.
const standardRejection = JSON.stringify({
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'The operation is not loaded or currently not authorized.',
  detected: {
    provider_argument_error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
    source_error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED: This broker reference is unavailable for the current authorized turn. Re-read the source and use its newly issued reference; nothing was executed.',
  },
  runtime_retryable: false,
  planner_retryable: true,
  schema: 'canonical_agent_tool_error.v1',
  source_error_shape: 'legacy_structured',
})
const legacyGermanDemoReceipt = JSON.stringify({
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'Die Operation ist nicht geladen oder derzeit nicht freigegeben.',
  detected: {
    provider_argument_error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED',
    source_error_code: 'CAPABILITY_NOT_LOADED_OR_AUTHORIZED: This broker reference is unavailable for the current authorized turn. Re-read the source and use its newly issued reference; nothing was executed.',
  },
  runtime_retryable: false,
  planner_retryable: true,
  schema: 'canonical_agent_tool_error.v1',
  source_error_shape: 'legacy_structured',
})
const missingContent = JSON.stringify({
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'content: received missing; expected string.; arguments: received string; expected a declared field.',
  runtime_retryable: false,
  planner_retryable: true,
  schema: 'canonical_agent_tool_error.v1',
  source_error_shape: 'canonical_agent_tool_error.v1',
})
const emptyResponseChoices = JSON.stringify({
  error_code: 'SCHEMA_VALIDATION_FAILED',
  message: 'response_choices: received array; expected Too small: expected array to have >=1 items.',
  runtime_retryable: false,
  planner_retryable: true,
  schema: 'canonical_agent_tool_error.v1',
  source_error_shape: 'canonical_agent_tool_error.v1',
})

function providerArgumentRefusal(code: string) {
  return {
    toolName: 'chat_message_create',
    toolResultIsError: true,
    parsedToolError: parseToolResultError(
      validationError(code, { provider_argument_error_code: code })
    ),
    stepId: null,
    refusalKind: 'invalid_provider_arguments',
    actionLogId: null,
  }
}

describe('chat reply schema correction', () => {
  const unavailableReference = providerArgumentRefusal('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')

  it('allows correction of an unavailable reference refused before dispatch', () => {
    expect(isKnownPreDispatchChatReplySchemaFailure('chat', 0, unavailableReference)).toBe(true)
  })

  it('rejects correction after a chat message was created', () => {
    expect(isKnownPreDispatchChatReplySchemaFailure('chat', 1, unavailableReference)).toBe(false)
  })

  it('rejects correction when a tool action was recorded', () => {
    expect(isKnownPreDispatchChatReplySchemaFailure('chat', 0, {
      ...unavailableReference,
      actionLogId: 'recorded-action',
    })).toBe(false)
  })

  it('still allows correction of invalid JSON arguments', () => {
    const invalidJson = providerArgumentRefusal('TOOL_ARGUMENTS_INVALID_JSON')
    expect(isKnownPreDispatchChatReplySchemaFailure('chat', 0, invalidJson)).toBe(true)
  })
})

describe('rejected proactive reply correction', () => {
  const parsed = (result: string) => parseToolResultError(result)

  it.each([
    ['english standard rejection', standardRejection, 'capability_not_loaded'],
    ['legacy german demo receipt', legacyGermanDemoReceipt, 'capability_not_loaded'],
    ['missing content', missingContent, 'schema_validation_failed'],
    ['empty response_choices', emptyResponseChoices, 'schema_validation_failed'],
  ] as const)('reports the real reason for a rejected reply: %s', (_label, result, reason) => {
    expect(chatReplyRejectionReason(parsed(result))).toBe(reason)
  })

  it('keeps the persistence reason for a genuine writer failure', () => {
    expect(chatReplyRejectionReason(null)).toBe('chat_reply_persistence_failed')
    expect(chatReplyRejectionReason(parsed(JSON.stringify({
      error_code: 'UPSTREAM_UNAVAILABLE', message: 'writer down', runtime_retryable: true, planner_retryable: false,
    })))).toBe('chat_reply_persistence_failed')
  })

  it.each([
    ['english standard rejection', standardRejection],
    ['legacy german demo receipt', legacyGermanDemoReceipt],
    ['missing content', missingContent],
    ['empty response_choices', emptyResponseChoices],
  ] as const)('keeps a rejected reply correctable in the same run: %s', (_label, result) => {
    expect(isCorrectableChatReplyRejection(0, { actionLogId: null, parsedToolError: parsed(result) })).toBe(true)
  })

  it('does not reopen correction after a stored message or a recorded action', () => {
    expect(isCorrectableChatReplyRejection(1, {
      actionLogId: null, parsedToolError: parsed(missingContent),
    })).toBe(false)
    expect(isCorrectableChatReplyRejection(0, {
      actionLogId: 'recorded-action', parsedToolError: parsed(missingContent),
    })).toBe(false)
  })

  it('does not treat a non-retryable rejection as correctable', () => {
    const terminal = parsed(JSON.stringify({
      error_code: 'SCHEMA_VALIDATION_FAILED', message: 'terminal', runtime_retryable: false, planner_retryable: false,
    }))
    expect(isCorrectableChatReplyRejection(0, { actionLogId: null, parsedToolError: terminal })).toBe(false)
  })

  it('matches the durable notice to the reason', () => {
    expect(chatReplyRejectionMessage('chat_reply_persistence_failed')).toContain('could not persist')
    expect(chatReplyRejectionMessage('schema_validation_failed'))
      .toContain('rejected the write before any message existed')
    expect(chatReplyRejectionMessage('capability_not_loaded'))
      .toContain('rejected the write before any message existed')
  })

  it('keeps the english standard rejection on the documented codes', () => {
    const envelope = envelopeOf(standardRejection)
    expect(envelope.error_code).toBe('SCHEMA_VALIDATION_FAILED')
    expect(envelope.detected.provider_argument_error_code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
  })

  it('keeps the unchanged german demo receipt readable as a separate input', () => {
    expect(envelopeOf(legacyGermanDemoReceipt).message)
      .toBe('Die Operation ist nicht geladen oder derzeit nicht freigegeben.')
  })

  it('forwards only the real reason and no raw provider message', () => {
    const leaked: string[] = []
    for (const result of [standardRejection, legacyGermanDemoReceipt]) {
      const envelope = envelopeOf(result)
      const diagnostic = buildChatReplyRejectionDiagnostic(parsed(result)!)
      expect(diagnostic).toContain('This broker reference is unavailable for the current authorized turn.')
      expect(diagnostic).toContain('in this same run')
      if (diagnostic.includes(envelope.message)) leaked.push(envelope.message)
    }
    expect(leaked).toEqual([])
    const runId = `${process.pid}-${Date.now().toString(36)}`
    const vienna = new Date().toLocaleString('sv-SE', { timeZone: 'Europe/Vienna' })
    // P5 probe line: an internal task rejection: english=passed legacy=passed raw_messages=0 | Run <id> <time>
    console.log(
      `9.15 F1 rejection: english=passed legacy=passed raw_messages=${leaked.length} | Run ${runId} ${vienna} Vienna`
    )
  })

  it('names the stale reference instead of the capability definition text', () => {
    const diagnostic = buildChatReplyRejectionDiagnostic(parsed(legacyGermanDemoReceipt)!)
    expect(diagnostic).toContain('This broker reference is unavailable for the current authorized turn.')
    expect(diagnostic).toContain('in this same run')
    expect(diagnostic).not.toContain('Die Operation ist nicht geladen oder derzeit nicht freigegeben.')
  })
})

it('does not request another model action for an unresolved citation', () => {
  const error = parseToolResultError(validationError('Unlinked source', {
    field: 'sources', provider_argument_error_code: 'CHAT_SOURCE_REF_UNRESOLVED',
  }))
  expect(isKnownPreDispatchChatReplySchemaFailure('chat', 0, {
    toolName: 'chat_message_create', toolResultIsError: true, parsedToolError: error,
    stepId: null, refusalKind: 'invalid_provider_arguments', actionLogId: null,
  })).toBe(false)
})
