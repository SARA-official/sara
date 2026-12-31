import type { z } from 'zod'
import { coreIntentSchema, type CoreIntent } from './schemas'

export type IntentParseResult =
  | {
      ok: true
      intent: CoreIntent
    }
  | {
      ok: false
      code: 'MISSING_INTENT' | 'INVALID_JSON' | 'VALIDATION_ERROR'
      message: string
      issues?: z.ZodIssue[]
    }

function parseRawIntent(rawIntent: unknown): unknown {
  if (typeof rawIntent === 'string') {
    try {
      return JSON.parse(rawIntent)
    } catch {
      throw new Error('INVALID_JSON')
    }
  }

  return rawIntent
}

function inferIntentFromMessageText(messageText?: string | null): CoreIntent | null {
  const text = messageText?.trim()
  if (!text) {
    return null
  }

  // Only a structured JSON intent in the message text is accepted (agentic todo execution);
  // words never map to an intent. Meaning is decided by the model/Jev, not here.
  if (text.startsWith('{') && text.endsWith('}')) {
    try {
      const parsed = JSON.parse(text)
      const validated = coreIntentSchema.safeParse(parsed)
      if (validated.success) {
        return validated.data
      }
    } catch {
      // Not a structured intent: no natural-language inference exists (an internal task step 1).
    }
  }

  return null
}

export function parseIntent(input: {
  raw_intent?: unknown
  message_text?: string | null
  allow_message_inference?: boolean
}): IntentParseResult {
  const allowMessageInference = input.allow_message_inference ?? true
  if (typeof input.raw_intent === 'undefined' || input.raw_intent === null) {
    const inferredIntent = allowMessageInference
      ? inferIntentFromMessageText(input.message_text)
      : null
    if (inferredIntent) {
      return {
        ok: true,
        intent: inferredIntent,
      }
    }

    return {
      ok: false,
      code: 'MISSING_INTENT',
      message: input.message_text?.trim().length
        ? 'I can handle that as normal chat too. Tell me your goal in one sentence and I will answer directly or ask one precise follow-up.'
        : 'No structured intent supplied for deterministic command execution.',
    }
  }

  let payload: unknown
  try {
    payload = parseRawIntent(input.raw_intent)
  } catch {
    return {
      ok: false,
      code: 'INVALID_JSON',
      message: 'raw_intent must be valid JSON.',
    }
  }

  const parsed = coreIntentSchema.safeParse(payload)
  if (!parsed.success) {
    return {
      ok: false,
      code: 'VALIDATION_ERROR',
      message: 'raw_intent failed schema validation.',
      issues: parsed.error.issues,
    }
  }

  return {
    ok: true,
    intent: parsed.data,
  }
}
