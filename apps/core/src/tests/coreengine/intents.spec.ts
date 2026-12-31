import { expect, test } from 'vitest'
import { BoardManifestApplyConfirmedRequestSchema } from '@sara/contracts'
import { parseIntent } from '../../coreengine/intents/parseIntent'
import {
  coreIntentSchema,
  validateBoardManifestApplyIntent,
} from '../../coreengine/intents/schemas'
import { buildPlanFromIntent } from '../../coreengine/planner/buildPlan'
import { coreActionSchema } from '../../coreengine/planner/actionSchemas'

test('shared confirmed manifest Apply schema accepts the exact strict payload', () => {
  const payload = {
    target: { mode: 'new' as const },
    manifest: { schema: 'board-manifest.v1' },
    expected_current_hash: null,
    confirmed: true as const,
  }

  expect(BoardManifestApplyConfirmedRequestSchema.safeParse(payload).success).toBe(true)
  expect(coreIntentSchema.safeParse({ intent: 'boards.import_manifest', payload }).success).toBe(
    true
  )
  expect(coreActionSchema.safeParse({ type: 'boards.import_manifest', payload }).success).toBe(true)

  const withUnknownTenant = { ...payload, tenant_id: 'forbidden' }
  expect(
    BoardManifestApplyConfirmedRequestSchema.safeParse({ ...payload, confirmed: false }).success
  ).toBe(false)
  expect(BoardManifestApplyConfirmedRequestSchema.safeParse(withUnknownTenant).success).toBe(false)
  expect(
    coreIntentSchema.safeParse({ intent: 'boards.import_manifest', payload: withUnknownTenant })
      .success
  ).toBe(false)
  expect(
    coreActionSchema.safeParse({ type: 'boards.import_manifest', payload: withUnknownTenant })
      .success
  ).toBe(false)
})

test('parseIntent accepts tasks.create raw intent object', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'tasks.create',
      payload: {
        title: 'Phase 7 intent smoke',
      },
    },
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent.intent).toBe('tasks.create')
  }
})

test('parseIntent accepts only a confirmed manifest Apply using the shared request contract', () => {
  const rawIntent = {
    intent: 'boards.import_manifest',
    payload: {
      target: { mode: 'new' },
      manifest: {},
      expected_current_hash: null,
      confirmed: true,
    },
  }

  const accepted = parseIntent({ raw_intent: rawIntent })
  expect(accepted.ok).toBe(true)
  if (accepted.ok) {
    expect(accepted.intent.intent).toBe('boards.import_manifest')
    expect(buildPlanFromIntent(accepted.intent).actions).toEqual([
      { type: 'boards.import_manifest', payload: rawIntent.payload },
    ])
  }

  expect(
    parseIntent({
      raw_intent: {
        ...rawIntent,
        payload: { ...rawIntent.payload, confirmed: undefined },
      },
    }).ok
  ).toBe(false)
  expect(
    parseIntent({
      raw_intent: {
        ...rawIntent,
        payload: { ...rawIntent.payload, expected_current_hash: 'not-a-hash' },
      },
    }).ok
  ).toBe(false)
})

test('structured manifest Apply validator matches the legacy classifier path exactly', () => {
  const hash = 'a'.repeat(64)
  const validPayload = {
    target: { mode: 'new' },
    manifest: { schema: 'board-manifest.v1', nested: { keep: [1, 'two', null] } },
    expected_current_hash: null,
    confirmed: true,
  }
  const valid = { intent: 'boards.import_manifest', payload: validPayload }
  const existingTarget = {
    intent: 'boards.import_manifest',
    payload: {
      ...validPayload,
      target: { mode: 'existing', board_id: '11111111-1111-4111-8111-111111111111' },
      expected_current_hash: hash,
    },
  }

  /** What both production call sites derived from the legacy classifier. */
  const legacy = (rawIntent: unknown) => {
    const parsed = parseIntent({ raw_intent: rawIntent, allow_message_inference: false })
    return parsed.ok && parsed.intent.intent === 'boards.import_manifest' ? parsed.intent : null
  }

  const accepted: unknown[] = [
    valid,
    existingTarget,
    JSON.stringify(valid),
    // Unknown top-level keys are stripped by both paths; payload stays strict.
    { ...valid, tenant_id: 'ignored', extra: { a: 1 } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, manifest: null } },
  ]
  for (const rawIntent of accepted) {
    const expected = legacy(rawIntent)
    expect(expected).not.toBeNull()
    expect(validateBoardManifestApplyIntent(rawIntent)).toStrictEqual(expected)
  }
  expect(validateBoardManifestApplyIntent(valid)).toStrictEqual(valid)
  expect(validateBoardManifestApplyIntent({ ...valid, tenant_id: 'ignored' })).toStrictEqual(valid)

  const malformed: unknown[] = [
    undefined,
    null,
    '',
    '{not json',
    'null',
    '[]',
    42,
    [],
    {},
    { intent: 'boards.import_manifest' },
    { intent: 'boards.import_manifest', payload: null },
    { intent: 'boards.import_manifest', payload: 'text' },
    { intent: 'boards.import_manifest', payload: {} },
    { intent: 'boards.import_manifest', payload: { ...validPayload, confirmed: false } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, confirmed: undefined } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, manifest: undefined } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, tenant_id: 'forbidden' } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, target: { mode: 'other' } } },
    { intent: 'boards.import_manifest', payload: { ...validPayload, target: undefined } },
    {
      intent: 'boards.import_manifest',
      payload: { ...validPayload, expected_current_hash: 'not-a-hash' },
    },
    {
      intent: 'boards.import_manifest',
      payload: { ...validPayload, expected_current_hash: undefined },
    },
    { intent: 'Boards.Import_Manifest', payload: validPayload },
    { type: 'boards.import_manifest', payload: validPayload },
  ]
  for (const rawIntent of malformed) {
    expect(legacy(rawIntent)).toBeNull()
    expect(validateBoardManifestApplyIntent(rawIntent)).toBeNull()
  }

  // A different, individually valid intent is not a manifest Apply on either path.
  const wrongIntent = { intent: 'tasks.create', payload: { title: 'Not a manifest' } }
  expect(parseIntent({ raw_intent: wrongIntent, allow_message_inference: false }).ok).toBe(true)
  for (const rawIntent of [
    wrongIntent,
    JSON.stringify(wrongIntent),
    { intent: 'tasks.create', payload: validPayload },
    { intent: 'boards.create', payload: validPayload },
  ]) {
    expect(legacy(rawIntent)).toBeNull()
    expect(validateBoardManifestApplyIntent(rawIntent)).toBeNull()
  }
})

test('parseIntent accepts tasks.assign JSON string payload', () => {
  const result = parseIntent({
    raw_intent: JSON.stringify({
      intent: 'tasks.assign',
      payload: {
        task_id: '11111111-1111-4111-8111-111111111111',
        assignee_id: null,
      },
    }),
  })

  expect(result.ok).toBe(true)
  if (result.ok) {
    expect(result.intent.intent).toBe('tasks.assign')
  }
})

test('parseIntent rejects unknown intent', () => {
  const result = parseIntent({
    raw_intent: {
      intent: 'tasks.unknown',
      payload: {},
    },
  })

  expect(result.ok).toBe(false)
  if (!result.ok) {
    expect(result.code).toBe('VALIDATION_ERROR')
  }
})

test('parseIntent never infers an intent from message words', () => {
  for (const message_text of ['What ere the last 5 new calendar entries?', 'What are the latest tasks and mails?']) {
    const result = parseIntent({ message_text })
    expect(result.ok).toBe(false)
    if (!result.ok) {
      expect(result.code).toBe('MISSING_INTENT')
    }
  }
})
