import { describe, expect, it } from 'vitest'

import {
  NoteReadAdapter,
  type NoteReadGateway,
  type NoteWorkspaceReadInput,
} from './NoteReadAdapter'
import {
  NOTE_PREVIEW_TEXT_CHARS,
  NOTE_TITLE_CHARS,
  notePreviewRecord,
} from './WorkspaceNoteReadGateway'

/**
 * The note domain's unit tier: shape selection, the envelope the shared rule is handed, and the
 * projection's measured size.
 *
 * The DB-backed acceptance set lives in `WorkspaceReadNotesDocumentsEval.integration.test.ts`;
 * this file pins what can be pinned without a database, including the byte budget the design brief
 * asserted by construction and this measures for real.
 */

const USER = '10000000-0000-4000-8000-000000000001'
const TENANT = '00000000-0000-4000-8000-000000000001'

function input(overrides: Partial<NoteWorkspaceReadInput> = {}): NoteWorkspaceReadInput {
  return {
    domain: 'note',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'list',
    count: 3,
    ...overrides,
  }
}

function gateway(overrides: Partial<Record<'recency' | 'detail' | 'search', unknown>> = {}): NoteReadGateway {
  const result = {
    records: [{ ref: 'note:1' }],
    source_refs: ['note:1'],
    examined_count: 1,
    returned_count: 1,
    has_more: false,
    limitations: ['gateway limitation'],
    stage_timings: { query_ms: 4 },
  }
  return {
    search: async () => ({ ...result }),
    recency: async () => ({ ...result }),
    detail: async () => ({ ...result }),
    ...(overrides as Partial<NoteReadGateway>),
  }
}

/**
 * One row shaped like the measured population: 17 notes, `preview_text` averaging 254 characters
 * and capped at 280 by the writing pipeline, titles a handful of words. The size assertion below is
 * only worth anything against a realistic row.
 */
function noteRow(index: number): Parameters<typeof notePreviewRecord>[0] {
  return {
    id: `2b1d${String(index).padStart(4, '0')}-1111-4111-8111-111111111111`,
    title: `Gespraechsnotiz Wirtschaftsverband Quartalsplanung ${index}`,
    preview_text: 'A'.repeat(254),
    word_count: 412,
    status: 'active',
    pinned: index % 3 === 0,
    note_folder_id: null,
    owner_id: USER,
    created_at: new Date('2026-08-01T09:00:00.000Z'),
    updated_at: new Date('2026-08-27T09:00:00.000Z'),
    current_asset_id: '3c1d0001-1111-4111-8111-111111111111',
    current_asset_version_id: '4d1d0001-1111-4111-8111-111111111111',
  }
}

describe('note read adapter: shape selection', () => {
  it('defaults to the recency shape when the model chooses no read_mode', async () => {
    const result = await new NoteReadAdapter(gateway()).read(input())

    expect(result.meta.query_shape).toBe('note.recency')
    expect(result.meta.answerability.executed_shape).toBe('note.recency')
  })

  it('reads a query without a read_mode as the search it can only be', async () => {
    const calls: string[] = []
    const notes = gateway({ search: async () => (calls.push('search'), { ...(await gateway().recency(input())) }) })
    const found = await new NoteReadAdapter(notes).read(input({ query: 'M&P Marketing' }))
    expect([calls, found.meta.query_shape]).toEqual([['search'], 'note.literal_search'])
    // A chosen mode is never replaced.
    await expect(new NoteReadAdapter(notes).read(input({ query: 'x', readMode: 'recency' }))).rejects.toThrow('recency is not a search')
  })

  it('runs the direct lookup for read_mode=detail', async () => {
    const result = await new NoteReadAdapter(gateway()).read(
      input({ readMode: 'detail', recordRef: 'note:2b1d0001-1111-4111-8111-111111111111' })
    )

    expect(result.meta.query_shape).toBe('note.direct_lookup')
  })

  it('refuses read_mode=detail without a record_ref instead of listing instead', async () => {
    // The failure this guards is silent substitution: a detail request that quietly became a list
    // answers a different question and looks like it worked.
    await expect(
      new NoteReadAdapter(gateway()).read(input({ readMode: 'detail' }))
    ).rejects.toThrow(/read_mode=detail requires record_ref/)
  })
})

describe('note read adapter: what the envelope claims', () => {
  it('is authoritative for a complete window and refuses the negative claim for an incomplete one', async () => {
    const complete = await new NoteReadAdapter(gateway()).read(input())
    const partial = await new NoteReadAdapter(
      gateway({
        recency: async () => ({
          records: [{ ref: 'note:1' }],
          source_refs: ['note:1'],
          examined_count: 2,
          returned_count: 1,
          has_more: true,
          limitations: [],
          stage_timings: { query_ms: 4 },
        }),
      })
    ).read(input({ count: 1 }))

    expect(complete.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(complete.meta.coverage.negative_claims_allowed).toBe(true)
    expect(partial.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(partial.meta.coverage.negative_claims_allowed).toBe(false)
  })

  it('carries the gateway limitations and the stage timings through unchanged', async () => {
    const result = await new NoteReadAdapter(gateway()).read(input())

    expect(result.meta.limitations).toContain('gateway limitation')
    expect(result.meta.stage_timings).toEqual({ query_ms: 4 })
    expect(result.meta.authority.entity).toBe('note')
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })
})

describe('note preview projection', () => {
  it('carries exactly the allow-listed fields and no storage addresses', () => {
    const record = notePreviewRecord(noteRow(1), USER)

    expect(Object.keys(record).sort()).toEqual(
      [
        'created_at',
        'folder_ref',
        'owned_by_me',
        'pinned',
        'preview_text',
        'ref',
        'status',
        'title',
        'updated_at',
        'word_count',
      ].sort()
    )
    // The DAM addresses are the two fields the row carries and the model must not: it can do
    // nothing with them, and a ref that leads nowhere is disclosure mass with no use.
    expect(JSON.stringify(record)).not.toContain('3c1d0001')
    expect(JSON.stringify(record)).not.toContain('4d1d0001')
  })

  it('marks a foreign note as not owned by the caller', () => {
    const record = notePreviewRecord(
      { ...noteRow(1), owner_id: '99999999-9999-4999-8999-999999999999' },
      USER
    )

    expect(record.owned_by_me).toBe(false)
  })

  it('cuts an overlong title and leaves a stored preview alone', () => {
    const record = notePreviewRecord({ ...noteRow(1), title: 'T'.repeat(400) }, USER)

    expect(String(record.title)).toHaveLength(NOTE_TITLE_CHARS)
    expect(String(record.title).endsWith('...')).toBe(true)
    expect(String(record.preview_text)).toHaveLength(254)
    expect(String(record.preview_text).length).toBeLessThanOrEqual(NOTE_PREVIEW_TEXT_CHARS)
  })

  /**
   * The measured size, not the estimated one.
   *
   * The design brief predicted "20 notes much less than 8 KB by construction". Measured here
   * against a row shaped like the real population: **11,084 bytes for 20 notes, 554 bytes per
   * note** — 1.4x the estimate, because the estimate did not count the 5,080 characters that 20
   * average-length stored previews are on their own. Nothing is over-carried; the estimate was
   * simply low, and the honest number is the one that belongs in a budget.
   *
   * 12 KB is that measurement plus room for roughly two more fields, so adding one to the
   * allow-list has to move this number deliberately rather than by accident.
   */
  it('keeps 20 notes inside the measured preview budget', () => {
    const records = Array.from({ length: 20 }, (_, index) =>
      notePreviewRecord(noteRow(index), USER)
    )
    const bytes = Buffer.byteLength(JSON.stringify(records), 'utf8')

    expect(bytes).toBeLessThan(12 * 1024)
  })
})
