import { expect, test } from 'vitest'
import { buildPlanFromIntent } from '../planner/buildPlan'
import { parseIntent, type IntentParseResult } from './parseIntent'

function isParseError(
  result: IntentParseResult
): result is Extract<IntentParseResult, { ok: false }> {
  return result.ok === false
}

test('parseIntent returns success for valid tasks.create raw_intent object', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'tasks.create',
      payload: {
        title: 'Create integration checklist',
      },
    },
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent.intent).toBe('tasks.create')
    if (result.intent.intent === 'tasks.create') {
      expect(result.intent.payload.title).toBe('Create integration checklist')
    }
  }
})

test('parseIntent returns INVALID_JSON for malformed JSON string', () => {
  const result = parseIntent({
    raw_intent: '{"intent":"tasks.create","payload":{"title":"missing-close"}',
  })

  expect(result.ok).toBe(false)
  if (isParseError(result)) {
    expect(result.code).toBe('INVALID_JSON')
  }
})

test('parseIntent returns VALIDATION_ERROR for wrong payload shape', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'tasks.move_status',
      payload: {
        task_ids: [],
        status: 'todo',
      },
    },
  })

  expect(result.ok).toBe(false)
  if (isParseError(result)) {
    expect(result.code).toBe('VALIDATION_ERROR')
    expect(Array.isArray(result.issues)).toBe(true)
    expect(result.issues?.length ?? 0).toBeGreaterThan(0)
  }
})

test('parseIntent requires explicit initiative archive confirmation and version', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'initiative.archive',
      payload: {
        initiative_id: '11111111-1111-4111-8111-111111111111',
      },
    },
  })

  expect(result.ok).toBe(false)
  if (isParseError(result)) expect(result.code).toBe('VALIDATION_ERROR')
})

test('parseIntent accepts the confirmed initiative archive contract', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'initiative.archive',
      payload: {
        initiative_id: '11111111-1111-4111-8111-111111111111',
        confirmed: true,
        expected_updated_at: '2026-07-21T12:00:00.000Z',
      },
    },
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent).toMatchObject({ intent: 'initiative.archive' })
    expect(buildPlanFromIntent(result.intent).actions[0]).toEqual({
      type: 'initiative.archive',
      payload: {
        initiative_id: '11111111-1111-4111-8111-111111111111',
        confirmed: true,
        expected_updated_at: '2026-07-21T12:00:00.000Z',
      },
    })
  }
})

test('parseIntent does not infer an intent from words: calendar.entries_recent from natural language message text', () => {
  const result = parseIntent({
    message_text: 'What ere the last 5 new calendar entries?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: calendar.entries_recent from next/upcoming calendar query', () => {
  const result = parseIntent({
    message_text: 'What are the next 3 calendar entries?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent supports system.ask_user intent payload', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'system.ask_user',
      payload: {
        question: 'Should I proceed?',
        options: ['yes', 'no'],
        timeout_ms: 60000,
      },
    },
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent.intent).toBe('system.ask_user')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for mixed task/mail recency query', () => {
  const result = parseIntent({
    message_text: 'What are the latest tasks and mails?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for mail-only recency query', () => {
  const result = parseIntent({
    message_text: "What are the latest mails about? What's important?",
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for mail/schedule recency query', () => {
  const result = parseIntent({
    message_text: "What's the latest emails and schedules?",
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for broad recency prompt', () => {
  const result = parseIntent({
    message_text: "What's up today?",
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for short task follow-up prompt', () => {
  const result = parseIntent({
    message_text: 'tasks?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: workspace.latest_brief for short mail follow-up prompt', () => {
  const result = parseIntent({
    message_text: 'emails?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: email.thread_quick_info from quoted subject follow-up query', () => {
  const result = parseIntent({
    message_text: '"ihre unternehmensleistung für januar 2026" quick info please',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: email.thread_body_excerpt from generic email body query', () => {
  const result = parseIntent({
    message_text: 'What IS WRITTEN IN the email?',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent does not infer an intent from words: email.thread_body_excerpt from quoted subject body query', () => {
  const result = parseIntent({
    message_text: '"ihre unternehmensleistung für januar 2026" show full content',
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent blocks message inference when allow_message_inference is false', () => {
  const result = parseIntent({
    message_text: 'What are the latest mails?',
    allow_message_inference: false,
  })

  expect(result.ok).toBe(false)
  if (isParseError(result)) {
    expect(result.code).toBe('MISSING_INTENT')
  }
})

test('parseIntent accepts structured JSON intent in message_text', () => {
  const result = parseIntent({
    message_text: JSON.stringify({
      intent: 'tasks.create',
      payload: {
        title: 'Follow up with design team',
      },
    }),
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent.intent).toBe('tasks.create')
    if (result.intent.intent === 'tasks.create') {
      expect(result.intent.payload.title).toBe('Follow up with design team')
    }
  }
})
