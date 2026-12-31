import { describe, expect, it, vi } from 'vitest'
import { convertMicrosoftCalendarIdentityRows, immutableMicrosoftCalendarCursor, microsoftCalendarIdsToTranslate,
  microsoftCalendarIdType, microsoftCalendarPreferHeader, translateMicrosoftCalendarIds } from './microsoftCalendarIdentity'

const row = { id: 'local-uuid', source_object_id: 'event', series_master_source_object_id: 'master', raw: { id: 'event', seriesMasterId: 'master', type: 'occurrence', isCancelled: false }, knowledge: ['linked-local-uuid'] }

describe('Microsoft calendar identity conversion', () => {
  it('uses only the committed account marker to activate one combined header', () => {
    expect(microsoftCalendarPreferHeader(microsoftCalendarIdType({}))).toBe('outlook.timezone="UTC"')
    expect(microsoftCalendarPreferHeader(microsoftCalendarIdType({ delta_cursor: { calendar: { _sara_microsoft_id_type: 'restImmutableEntryId' } } })))
      .toBe('outlook.timezone="UTC", IdType="ImmutableId"')
    expect(() => microsoftCalendarIdType({ delta_cursor: { calendar: { _sara_microsoft_id_type: 'unknown' } } })).toThrow('Unknown')
  })
  it('translates every unique event and master reference across all1000-input batches', async () => {
    const ids = Array.from({ length: 2001 }, (_, i) => `id-${i}`)
    const translate = vi.fn(async (batch: string[]) => ({ value: batch.map(sourceId => ({ sourceId, targetId: `immutable-${sourceId}` })) }))
    const converted = await translateMicrosoftCalendarIds([...ids, ids[0]!], translate)
    expect(translate.mock.calls.map(([batch]) => batch.length)).toEqual([1000, 1000, 1])
    expect(converted.size).toBe(2001)
    expect(converted.get(ids[2000]!)).toBe('immutable-id-2000')
  })
  it.each([
    {}, { value: [] }, { value: [{ sourceId: 'event', errorDetails: { code: 'notFound' } }] },
    { value: [{ sourceId: 'event', targetId: '' }] },
    { value: [{ sourceId: 'unexpected', targetId: 'immutable' }] },
    { value: [{ sourceId: 'event', targetId: 'a' }, { sourceId: 'event', targetId: 'b' }] },
  ])('refuses missing or ambiguous translation %j', async response => {
    await expect(translateMicrosoftCalendarIds(['event'], async () => response)).rejects.toThrow()
  })
  it('provides no partial plan after a later batch fails', async () => {
    const translate = vi.fn().mockResolvedValueOnce({ value: Array.from({ length: 1000 }, (_, i) => ({ sourceId: `id-${i}`, targetId: `immutable-${i}` })) }).mockRejectedValueOnce(new Error('429'))
    await expect(translateMicrosoftCalendarIds(Array.from({ length: 1001 }, (_, i) => `id-${i}`), translate)).rejects.toThrow('429')
  })
  it('preserves local IDs, knowledge links and provider metadata while rewriting exact identity fields', () => {
    expect(microsoftCalendarIdsToTranslate([row])).toEqual(['event', 'master'])
    const converted = convertMicrosoftCalendarIdentityRows([row], new Map([['event', 'immutable-event'], ['master', 'immutable-master']]))[0]!
    expect(converted).toEqual({ ...row, source_object_id: 'immutable-event', series_master_source_object_id: 'immutable-master', raw: { ...row.raw, id: 'immutable-event', seriesMasterId: 'immutable-master' } })
    expect(row.raw.id).toBe('event')
    expect(converted.id).toBe(row.id)
    expect(converted.knowledge).toBe(row.knowledge)
  })
  it('does not merge local events when different old IDs convert to one target', () => {
    const second = { ...row, id: 'second-local', source_object_id: 'second', raw: null }
    expect(() => convertMicrosoftCalendarIdentityRows([row, second], new Map([['event', 'same'], ['second', 'same'], ['master', 'master-new']]))).toThrow('collides')
  })
  it('preserves canonical window/mode, invalidates every cursor and requests a fresh series pass', () => {
    const cursor = { a: { strategy: 'calendar_view_delta', window_start: '2025-10-23', window_end: '2028-04-23', deltaLink: 'old', series_reconcile_enqueued_day: '2026-10-22' }, b: 'legacy-link' }
    expect(immutableMicrosoftCalendarCursor(cursor)).toEqual({ _sara_microsoft_id_type: 'restImmutableEntryId', a: { ...cursor.a, deltaLink: null, series_reconcile_enqueued_day: null }, b: { strategy: 'events_delta', deltaLink: null } })
    expect(cursor.a.deltaLink).toBe('old')
  })
})
