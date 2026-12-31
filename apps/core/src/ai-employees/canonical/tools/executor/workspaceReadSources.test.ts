import { describe, expect, it } from 'vitest'
import { workspaceReadRecordSources } from './workspaceReadSources'
import { getReferenceStore, hydrateReferenceStore, rememberWorkspaceSource, serializeReferenceStore } from './references'
import { attachAutoSourcesToChatPayload } from '../../runtime/chatSourceAttachment'

describe('background message citations reach the saved reply through its selected sources', () => {
  const thread = '00000000-0000-4000-8000-000000000090'
  function page(count = 2) {
    const records = Array.from({ length: count }, (_, index) => {
      const id = `00000000-0000-4000-8000-${String(index + 1).padStart(12, '0')}`
      const href = `/chat?conversation=${thread}&message=${id}`
      return { ref: `chat_message:${id}`, at: '2026-11-03T13:54:12.083Z', text: 'Eine eigene Hintergrundnotiz.',
        href, citation: `[Meine Hintergrundnachricht vom 03.11.2026, 14:54 (Wien)](${href})` }
    })
    return { result: { records, provenance: { source_refs: [`chat_thread:${thread}`, ...records.map(row => row.ref)] },
      read_adapter_meta: { query_shape: 'my_background_work.messages' } } }
  }
  function register(output: unknown) {
    const input = {} as Parameters<typeof getReferenceStore>[0]
    const store = getReferenceStore(input)
    for (const source of workspaceReadRecordSources(output, 'Europe/Vienna')) rememberWorkspaceSource(input, source)
    return store
  }

  it('preserves the issued link and Vienna time for the cited finding, without adding read-but-uncited findings', () => {
    const output = page(), first = output.result.records[0]!, other = output.result.records[1]!
    const payload = { content: 'Ich habe dazu etwas notiert.',
      sources: [{ ref: first.ref, citation: '[Erfunden](https://foreign.example/)' }] }
    const result = attachAutoSourcesToChatPayload(payload, register(output))
    expect(result.content).toBe(`${payload.content}\n\n${first.citation}`)
    expect(result.content).not.toContain(other.href)
    expect(result.content).not.toContain('foreign.example')
    expect(result.sources).toEqual([expect.objectContaining({ entity_id: first.ref, url: first.href })])
    expect(payload.content).toBe('Ich habe dazu etwas notiert.')
  })

  it('keeps an already included citation unchanged and is idempotent across repeated preparation', () => {
    const output = page(), first = output.result.records[0]!, store = register(output)
    const payload = { content: `Ich habe es notiert. ${first.citation}`, sources: [{ ref: first.ref }] }
    const once = attachAutoSourcesToChatPayload(payload, store)
    expect(once.content).toBe(payload.content)
    expect(attachAutoSourcesToChatPayload(once, store)).toEqual(once)
  })

  it('keeps the issued citation when the same message is also read through its transcript', () => {
    const output = page(1), row = output.result.records[0]!
    const transcript = { result: { ...output.result, read_adapter_meta: { query_shape: 'chat.transcript' } } }
    const input = {} as Parameters<typeof getReferenceStore>[0], store = getReferenceStore(input)
    for (const read of [transcript, output, transcript]) {
      for (const source of workspaceReadRecordSources(read, 'Europe/Vienna')) rememberWorkspaceSource(input, source)
    }
    expect(store.currentTurnWorkspaceSources).toHaveLength(1)
    expect(attachAutoSourcesToChatPayload({ content: 'Meine Notiz.', sources: [{ ref: row.ref }] }, store).content)
      .toBe(`Meine Notiz.\n\n${row.citation}`)
  })

  it('does not invent a citation from foreign, uncited or only historically hydrated sources', () => {
    const output = page(), store = register(output), first = output.result.records[0]!
    expect(attachAutoSourcesToChatPayload({ content: 'Hallo!' }, store)).toEqual({ content: 'Hallo!' })
    expect(attachAutoSourcesToChatPayload({ content: 'Hallo!', sources: [{ ref: 'chat_message:foreign' }] }, store))
      .toEqual({ content: 'Hallo!', source_omission_names: ['1 Chat-Nachricht ohne Titel'],
        source_omissions: [{ family: 'chat_message', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }] })
    const fresh = getReferenceStore({} as Parameters<typeof getReferenceStore>[0])
    hydrateReferenceStore(fresh, [serializeReferenceStore(store)])
    expect(attachAutoSourcesToChatPayload({ content: 'Hallo!', sources: [{ ref: first.ref }] }, fresh))
      .toEqual({ content: 'Hallo!', source_omission_names: ['1 Chat-Nachricht ohne Titel'],
        source_omissions: [{ family: 'chat_message', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }] })
  })

  it.each(['foreign_thread', 'foreign_message', 'external_url', 'unbound_record', 'other_reader', 'different_citation'])(
    'does not turn %s metadata into an issued clickable citation', failure => {
      const output = page(1), row = output.result.records[0]!
      if (failure === 'foreign_thread') output.result.provenance.source_refs = [row.ref]
      if (failure === 'foreign_message') row.href = row.href.replace(/000000000001$/u, '000000000099')
      if (failure === 'external_url') row.href = `https://foreign.example${row.href}`
      if (failure === 'unbound_record') output.result.provenance.source_refs = [`chat_thread:${thread}`]
      if (failure === 'other_reader') output.result.read_adapter_meta.query_shape = 'chat.transcript'
      if (failure === 'different_citation') row.citation = '[Eine andere Quelle](https://foreign.example/)'
      const result = attachAutoSourcesToChatPayload({ content: 'Die Antwort.', sources: [{ ref: row.ref }] }, register(output))
      if (failure === 'unbound_record') {
        expect(result).not.toHaveProperty('sources')
        expect(result.content).toBe('Die Antwort.')
        expect(result.source_omission_names).toEqual(['1 Chat-Nachricht ohne Titel'])
        expect(result.source_omissions).toEqual([expect.objectContaining({ reason: 'no_match' })])
      } else {
        expect(result.content).toBe('Die Antwort.')
      }
      expect(result.sources ?? []).not.toContainEqual(expect.objectContaining({ citation: expect.any(String) }))
      expect(result.sources ?? []).not.toContainEqual(expect.objectContaining({ url: expect.any(String) }))
    }
  )

  it('keeps every selected citation when more than five findings support the reply', () => {
    const output = page(8)
    const result = attachAutoSourcesToChatPayload({ content: 'Meine Notizen.',
      sources: output.result.records.flatMap(row => [{ ref: row.ref }, { ref: row.ref }]) }, register(output))
    expect(result.sources).toHaveLength(8)
    for (const row of output.result.records) expect(String(result.content).split(row.citation)).toHaveLength(2)
  })
})

describe('workspace source title mapping', () => {
  it('resolves native names only for provenance-bound records and preserves exact identities', () => {
    const asset = 'asset:00000000-0000-4000-8000-000000000101'
    const person = 'person:00000000-0000-4000-8000-000000000102'
    const mail = 'email_message:00000000-0000-4000-8000-000000000103'
    const output = { result: { provenance: { source_refs: [asset, person, mail] }, records: [
      { ref: asset, original_filename: 'Vertrag.pdf' },
      { ref: person, display_name: 'Ada Beispiel' },
      { ref: mail, subject: 'Rückfrage', sender: { name: 'Ada' }, timestamp: '2026-10-24T06:00:00Z' },
      { ref: person, display_name: 'Duplicate must not be a new citation' },
      { ref: 'person:not-authorized', display_name: 'Must not become a citation' },
    ] } }
    const sources = workspaceReadRecordSources(output, 'Europe/Vienna')
    expect(sources.map(source => source.title)).toEqual(['Vertrag.pdf', 'Ada Beispiel', 'Rückfrage (Ada, 24.10.2026)'])
    expect(sources.map(source => source.entity_id)).toEqual([asset, person, mail])
    expect(sources.map(source => source.evidence_ids)).toEqual([[asset], [person], [mail]])
  })

  it('retains a typed citation when no readable native title is available', () => {
    const ref = 'asset:00000000-0000-4000-8000-000000000101'
    expect(workspaceReadRecordSources({ result: { provenance: { source_refs: [ref] }, records: [{ ref }] } }, 'UTC'))
      .toEqual([expect.objectContaining({ title: 'Dokument', entity_id: ref, evidence_ids: [ref] })])
    expect(workspaceReadRecordSources({ result: { records: [{ ref, original_filename: 'Not admitted.pdf' }] } }, 'UTC')).toEqual([])
  })
})


describe('stored Wiki statement citations', () => {
  const mail = 'email_message:00000000-0000-4000-8000-000000000103'
  function page(indexes: unknown[], sources = [{ index: 0, source_ref: mail, label: 'Original mail' }]) {
    return { result: {
      provenance: { source_refs: [mail] },
      records: [{ ref: 'wiki_item:one', statement: 'Saved statement', source_index: indexes }],
      read_adapter_meta: { knowledge_citations: { sources } },
    } }
  }

  it('registers the returned Wiki item and only its cited provenance-bound originals', () => {
    const output = page([0, 0], [
      { index: 0, source_ref: mail, label: 'Original mail' },
      { index: 1, source_ref: 'email_message:unread', label: 'Not part of this statement' },
    ])
    expect(workspaceReadRecordSources(output, 'UTC')).toEqual([
      expect.objectContaining({ entity_id: 'wiki_item:one', title: 'Saved statement', evidence_ids: ['wiki_item:one'] }),
      expect.objectContaining({ entity_id: mail, title: 'Original mail', evidence_ids: [mail] }),
    ])
  })

  it('rejects unknown, malformed or unbound citation indexes without granting a Wiki identity', () => {
    for (const indexes of [[-1], [0.5], ['0'], [1], [0, 1]]) {
      expect(workspaceReadRecordSources(page(indexes), 'UTC')).toEqual([])
    }
    expect(workspaceReadRecordSources(page([0], [
      { index: 0, source_ref: 'email_message:foreign', label: 'Not in authorized provenance' },
    ]), 'UTC')).toEqual([])
    expect(workspaceReadRecordSources(page([0], [
      { index: 1, source_ref: mail, label: 'Wrong table index' },
    ]), 'UTC')).toEqual([])
  })

  it('keeps every one of 72 statement and original-mail citations resolvable through the real turn store', () => {
    const entries = Array.from({ length: 72 }, (_, index) => ({ index,
      source_ref: `email_message:mail-${index}`, label: `Mail ${index}` }))
    const records = entries.map(source => ({ ref: `wiki_item:statement-${source.index}`,
      statement: `Statement ${source.index}`, source_index: [source.index] }))
    const input = {} as Parameters<typeof getReferenceStore>[0]
    const store = getReferenceStore(input)
    for (const source of workspaceReadRecordSources({ result: {
      provenance: { source_refs: entries.map(source => source.source_ref) }, records,
      read_adapter_meta: { knowledge_citations: { sources: entries } },
    } }, 'UTC')) rememberWorkspaceSource(input, source)
    const refs = [...records.map(record => record.ref), ...entries.map(source => source.source_ref)]
    const out = attachAutoSourcesToChatPayload({ sources: refs.map(ref => ({ ref })) }, store)
    expect(store.currentTurnWorkspaceSources).toHaveLength(144)
    expect((out.sources as Array<{ entity_id: string }>).map(source => source.entity_id)).toEqual(refs)
    expect(store.workspaceSources).toHaveLength(96) // Historical ring stays bounded.
    expect(attachAutoSourcesToChatPayload({ sources: [{ ref: 'email_message:foreign' }] }, store))
      .toEqual({ source_omission_names: [expect.any(String)], source_omissions: [{ family: 'email_message', reason: 'no_match', receipt_key: expect.stringMatching(/^[0-9a-f]{64}$/u) }] })
  })
})

describe('Atomic Unit window source citations', () => {
  const mail = 'email_message:00000000-0000-4000-8000-000000000103'
  const atomic = 'atomic_unit:00000000-0000-4000-8000-000000000104'
  function page(labels: unknown[], source = mail) {
    return { result: { provenance: { source_refs: [mail] },
      records: [{ ref: atomic, assertion_json: '{"value":{"value":"Read fact"}}', source_refs: labels }],
      read_adapter_meta: { atomic_window: { sources: { S1: { source_ref: source,
        domain: 'email', subject: 'Beratung und Support', sent_at: '2025-09-26T12:44:22.000Z' } } } },
    } }
  }
  it('registers the returned Atomic Unit and its exact original source with the original mail date', () => {
    expect(workspaceReadRecordSources(page(['S1']), 'Europe/Vienna')).toEqual([
      expect.objectContaining({ entity_id: atomic, kind: 'atomic_unit', title: 'Wissen' }),
      expect.objectContaining({ entity_id: mail, title: 'Beratung und Support (26.09.2025)', evidence_ids: [mail] }),
    ])
  })
  it('rejects unknown labels, incomplete bindings and foreign sources without inventing a citation', () => {
    for (const labels of [['unknown'], ['S1', 'unknown'], [0], ['__proto__'], []]) {
      expect(workspaceReadRecordSources(page(labels), 'UTC')).toEqual([])
    }
    expect(workspaceReadRecordSources(page(['S1'], 'email_message:foreign'), 'UTC')).toEqual([])
    const output = page(['S1']) as any
    delete output.result.read_adapter_meta.atomic_window
    expect(workspaceReadRecordSources(output, 'UTC')).toEqual([])
  })
  it('keeps all 41 Unit identities and 37 cited originals available without claiming uncited sources were used', () => {
    const entries = Array.from({ length: 37 }, (_, index) => ({ source_ref: `email_message:source-${index}`, subject: `Mail ${index}` }))
    const records = Array.from({ length: 41 }, (_, index) => ({ ref: `atomic_unit:unit-${index}`, source_refs: [`S${index % 37 + 1}`] }))
    const input = {} as Parameters<typeof getReferenceStore>[0]
    const refs = getReferenceStore(input)
    const sources = workspaceReadRecordSources({ result: { records,
      provenance: { source_refs: entries.map(source => source.source_ref) },
      read_adapter_meta: { atomic_window: { sources: Object.fromEntries(entries.map((source, index) => [`S${index + 1}`, source])) } },
    } }, 'UTC')
    for (const source of sources) rememberWorkspaceSource(input, source)
    expect(refs.currentTurnWorkspaceSources).toHaveLength(78)
    const selected = [...records.map(record => record.ref), ...entries.map(source => source.source_ref)]
    expect((attachAutoSourcesToChatPayload({ sources: selected.map(reference => ({ reference })) }, refs).sources as any[])
      .map(source => source.entity_id)).toEqual(selected)
    expect(attachAutoSourcesToChatPayload({ content: 'No claimed sources.' }, refs)).toEqual({ content: 'No claimed sources.' })
  })
})


it('keeps only the returned provenance-bound invoice refs and their actual broker origin', () => {
  const output = { result: { records: [
    { ref: 'moco:invoice:1', title: 'AR-2026-0451', date: '2026-10-12', provider: 'moco', entity: 'invoice' },
    { ref: 'moco:invoice:invented', title: 'Not in provenance', provider: 'moco', entity: 'invoice' },
  ], provenance: { source_refs: ['moco:invoice:1', 'moco:invoice:2'] } } }
  expect(workspaceReadRecordSources(output, 'Europe/Vienna', 'connected_system_read')).toEqual([
    expect.objectContaining({ entity_id: 'moco:invoice:1', evidence_ids: ['moco:invoice:1'], tool: 'connected_system_read' }),
  ])
})
