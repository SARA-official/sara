import { describe, expect, it } from 'vitest'

import {
  boardCellDraftFromValue,
  boardCellValueFromDraft,
  isBoardCellEditable,
  sameBoardCellDraft,
  sameBoardCellValue,
} from '@/features/boards/boardCellEditing'
import type { BoardPresentationColumn, BoardPresentationRow } from '@/features/boards/boardPresentation'

const FIELD = '11111111-1111-4111-8111-111111111111'
const COLUMN: BoardPresentationColumn = {
  key: FIELD,
  header: 'Summary',
  field: { scope: 'object', field_id: FIELD },
  fieldType: 'text',
  writable: true,
}
const ROW: BoardPresentationRow = {
  object_ref_id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  cells: { [FIELD]: 'Ship it' },
  membershipId: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
  cellTokens: {
    [FIELD]: { value_id: 'eeeeeeee-0000-4000-8000-000000000001', value_revision: '5' },
  },
}

function omit<T extends object, K extends keyof T>(value: T, key: K): Omit<T, K> {
  const copy = { ...value }
  delete copy[key]
  return copy
}

describe('isBoardCellEditable', () => {
  it('needs the server hint, the membership and a token for this cell — never inferred', () => {
    expect(isBoardCellEditable(ROW, COLUMN)).toBe(true)
    // A `null` token is an observed empty cell: still editable.
    expect(isBoardCellEditable({ ...ROW, cellTokens: { [FIELD]: null } }, COLUMN)).toBe(true)
    expect(isBoardCellEditable(ROW, omit(COLUMN, 'writable'))).toBe(false)
    expect(isBoardCellEditable(omit(ROW, 'membershipId'), COLUMN)).toBe(false)
    expect(isBoardCellEditable(omit(ROW, 'cellTokens'), COLUMN)).toBe(false)
    expect(isBoardCellEditable({ ...ROW, cellTokens: {} }, COLUMN)).toBe(false)
  })

  it('keeps an option column read-only until the schema read supplied its options', () => {
    const stage: BoardPresentationColumn = { ...COLUMN, fieldType: 'status' }
    expect(isBoardCellEditable(ROW, stage)).toBe(false)
    expect(isBoardCellEditable(ROW, { ...stage, options: [] })).toBe(true)
    expect(
      isBoardCellEditable(ROW, {
        ...stage,
        fieldType: 'multi_select',
        options: [{ key: 'red', label: 'Red', archived: false }],
      })
    ).toBe(true)
  })

  it('keeps projected User identities out of the generic text editor', () => {
    expect(isBoardCellEditable(ROW, { ...COLUMN, fieldType: 'user' })).toBe(false)
  })
})

describe('draft conversion', () => {
  it('round-trips a money cell through the existing editor without changing its stored unit', () => {
    const unit = { kind: 'minor_units' as const, scale: 2 }
    expect(boardCellDraftFromValue('number', 125025, undefined, unit)).toBe('1250.25')
    expect(boardCellValueFromDraft('number', '1234.56', { numericUnit: unit })).toEqual({
      ok: true,
      input: { number: 123456 },
      display: 123456,
    })
    expect(boardCellValueFromDraft('number', '', { numericUnit: unit })).toEqual({
      ok: true,
      input: null,
      display: null,
    })
    expect(boardCellValueFromDraft('number', '1.234', { numericUnit: unit })).toEqual({
      ok: false,
      reason: 'number',
    })
  })
  it('turns drafts into the write vocabulary; empty clears', () => {
    expect(boardCellValueFromDraft('text', ' Hi ')).toEqual({
      ok: true,
      input: { text: 'Hi' },
      display: 'Hi',
    })
    expect(boardCellValueFromDraft('text', '')).toEqual({ ok: true, input: null, display: null })
    expect(boardCellValueFromDraft('number', '2.5')).toEqual({
      ok: true,
      input: { number: 2.5 },
      display: 2.5,
    })
    expect(boardCellValueFromDraft('checkbox', true)).toEqual({
      ok: true,
      input: { boolean: true },
      display: true,
    })
    expect(boardCellValueFromDraft('date', '2026-09-25')).toMatchObject({
      input: { date: '2026-09-25' },
    })
    expect(boardCellValueFromDraft('datetime', '2026-09-25T10:30')).toMatchObject({ ok: true })
    expect(boardCellValueFromDraft('url', 'https://example.org/a')).toMatchObject({
      input: { text: 'https://example.org/a' },
    })
    expect(boardCellValueFromDraft('email', 'erika.muster@example.invalid')).toMatchObject({ input: { text: 'erika.muster@example.invalid' } })
  })

  it('refuses malformed formats locally with the reason', () => {
    expect(boardCellValueFromDraft('number', 'abc')).toEqual({ ok: false, reason: 'number' })
    expect(boardCellValueFromDraft('url', 'example')).toEqual({ ok: false, reason: 'url' })
    expect(boardCellValueFromDraft('url', 'javascript:alert(1)')).toEqual({
      ok: false,
      reason: 'url',
    })
    expect(boardCellValueFromDraft('email', 'nope')).toEqual({ ok: false, reason: 'email' })
    expect(boardCellValueFromDraft('date', '2026-9-1')).toEqual({ ok: false, reason: 'date' })
    expect(boardCellValueFromDraft('datetime', 'soon')).toEqual({ ok: false, reason: 'datetime' })
  })

  it('starts the editor from the displayed value', () => {
    expect(boardCellDraftFromValue('checkbox', true)).toBe(true)
    expect(boardCellDraftFromValue('number', 3)).toBe('3')
    expect(boardCellDraftFromValue('text', null)).toBe('')
    expect(boardCellDraftFromValue('date', '2026-09-25')).toBe('2026-09-25')
    expect(boardCellDraftFromValue('datetime', '2026-09-25T10:30:00.000Z')).toMatch(
      /^2026-09-2\dT\d{2}:\d{2}$/
    )
  })

  it('compares instants by time, not by spelling', () => {
    expect(
      sameBoardCellValue('datetime', '2026-09-25T10:00:00.000Z', '2026-09-25T10:00:00+00:00')
    ).toBe(true)
    expect(sameBoardCellValue('text', 'a', 'b')).toBe(false)
    expect(sameBoardCellValue('text', null, undefined)).toBe(true)
  })

  it('writes and reads a date-time draft in the given zone, across a DST change', () => {
    expect(boardCellDraftFromValue('datetime', '2026-09-25T10:30:00.000Z', 'Asia/Tokyo')).toBe(
      '2026-09-25T19:30'
    )
    expect(
      boardCellValueFromDraft('datetime', '2026-09-25T19:30', { timeZone: 'Asia/Tokyo' })
    ).toEqual({
      ok: true,
      input: { datetime: '2026-09-25T10:30:00.000Z' },
      display: '2026-09-25T10:30:00.000Z',
    })
    // Vienna: CET (+1) before 2026-03-29 02:00, CEST (+2) after.
    expect(
      boardCellValueFromDraft('datetime', '2026-03-28T12:00', { timeZone: 'Europe/Vienna' })
    ).toMatchObject({
      display: '2026-03-28T11:00:00.000Z',
    })
    expect(
      boardCellValueFromDraft('datetime', '2026-03-29T12:00', { timeZone: 'Europe/Vienna' })
    ).toMatchObject({
      display: '2026-03-29T10:00:00.000Z',
    })
    expect(boardCellDraftFromValue('datetime', '2026-03-29T10:00:00.000Z', 'Europe/Vienna')).toBe(
      '2026-03-29T12:00'
    )
    expect(
      boardCellValueFromDraft('datetime', '2026-02-31T10:00', { timeZone: 'Europe/Vienna' })
    ).toEqual({
      ok: false,
      reason: 'datetime',
    })
  })
})

describe('option drafts', () => {
  const options = [
    { key: 'lead', label: 'Lead', archived: false },
    { key: 'won', label: 'Won', archived: false },
    { key: 'old', label: 'Old', archived: true },
  ]

  it('writes option_key for select/status and clears with null unless required', () => {
    expect(boardCellValueFromDraft('status', 'won', { options })).toEqual({
      ok: true,
      input: { option_key: 'won' },
      display: 'won',
    })
    expect(boardCellValueFromDraft('select', '', { options })).toEqual({
      ok: true,
      input: null,
      display: null,
    })
    expect(boardCellValueFromDraft('select', '', { options, required: true })).toEqual({
      ok: false,
      reason: 'required',
    })
    expect(boardCellValueFromDraft('select', 'old', { options })).toEqual({
      ok: false,
      reason: 'archived',
    })
  })

  it('writes option_keys in the order picked and refuses a kept archived key', () => {
    expect(boardCellValueFromDraft('multi_select', ['won', 'lead'], { options })).toEqual({
      ok: true,
      input: { option_keys: ['won', 'lead'] },
      display: ['won', 'lead'],
    })
    expect(boardCellValueFromDraft('multi_select', [], { options })).toEqual({
      ok: true,
      input: null,
      display: null,
    })
    expect(boardCellValueFromDraft('multi_select', ['old', 'lead'], { options })).toEqual({
      ok: false,
      reason: 'archived',
    })
    expect(boardCellDraftFromValue('multi_select', ['b', 'a'])).toEqual(['b', 'a'])
    expect(sameBoardCellValue('multi_select', ['a', 'b'], ['b', 'a'])).toBe(false)
    expect(sameBoardCellValue('multi_select', ['a'], ['a'])).toBe(true)
  })
})

describe('required fields and draft identity', () => {
  it('refuses clearing a required field of any type with the same reason', () => {
    for (const fieldType of ['text', 'number', 'date', 'datetime', 'url', 'email'] as const) {
      expect(boardCellValueFromDraft(fieldType, '  ', { required: true })).toEqual({
        ok: false,
        reason: 'required',
      })
      expect(boardCellValueFromDraft(fieldType, '')).toEqual({
        ok: true,
        input: null,
        display: null,
      })
    }
    expect(boardCellValueFromDraft('select', '', { required: true })).toEqual({
      ok: false,
      reason: 'required',
    })
    // A checkbox always holds a value.
    expect(boardCellValueFromDraft('checkbox', false, { required: true })).toMatchObject({
      ok: true,
    })
  })

  it('compares drafts as drafts: wall-clock strings as written, option keys in pick order', () => {
    // In a zone that springs forward at 02:00 both read as one instant; as drafts they differ.
    expect(sameBoardCellDraft('2026-03-29T02:30', '2026-03-29T03:30')).toBe(false)
    expect(sameBoardCellDraft('2026-03-29T02:30', '2026-03-29T02:30')).toBe(true)
    expect(sameBoardCellDraft(['red', 'blue'], ['red', 'blue'])).toBe(true)
    expect(sameBoardCellDraft(['red', 'blue'], ['blue', 'red'])).toBe(false)
    expect(sameBoardCellDraft([], '')).toBe(false)
    expect(sameBoardCellDraft(false, false)).toBe(true)
  })
})
