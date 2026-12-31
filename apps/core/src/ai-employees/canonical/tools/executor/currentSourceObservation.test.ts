import { describe, expect, it } from 'vitest'
import { getReferenceStore, rememberWorkspaceSource } from './references'
import { workspaceReadRecordSources } from './workspaceReadSources'
import { focusSourcesFromReceipts } from '../../session/knowledgeCitations'

const ref = 'email_message:11111111-2222-4333-8444-555555555555'
function read(measured: string, receipt: string) {
  return workspaceReadRecordSources({
    broker_run_id: receipt,
    result: {
      provenance: { source_refs: [ref] },
      records: [{ ref, title: 'Release notes', subject: 'Release notes' }],
      read_adapter_meta: { index_lag: { measured_at: measured } },
    },
  }, 'Europe/Vienna')[0]!
}

describe('receipt time from the actual mailbox observation', () => {
  const older = '2026-12-23T19:01:39.000Z'
  const newer = '2026-12-23T19:56:44.000Z'
  const before = '11111111-2222-4333-8444-111111111111'
  const after = '11111111-2222-4333-8444-222222222222'
  it.each([true, false])('keeps the newer date and its own read together, newest first %s', newestFirst => {
    const input = {} as Parameters<typeof getReferenceStore>[0]
    const reads = [read(older, before), read(newer, after)]
    for (const source of newestFirst ? reads.reverse() : reads) rememberWorkspaceSource(input, source)
    const sources = getReferenceStore(input).currentTurnWorkspaceSources
    expect(sources).toHaveLength(1)
    expect(sources[0]).toMatchObject({ entity_id: ref, as_of: newer, read_receipt: after })
    expect(focusSourcesFromReceipts(sources)).toEqual([{ reference: sources[0]!.title, as_of: newer }])
  })
  it('discards the older receipt when the newer page has no reusable receipt', () => {
    const input = {} as Parameters<typeof getReferenceStore>[0]
    getReferenceStore(input).currentTurnWorkspaceSources.push({ ...read(older, before), as_of: older, read_receipt: before })
    rememberWorkspaceSource(input, read(newer, 'not-a-broker-id'))
    const [source] = getReferenceStore(input).currentTurnWorkspaceSources
    expect(source?.as_of).toBe(newer)
    expect(source?.read_receipt).toBeUndefined()
  })
})
