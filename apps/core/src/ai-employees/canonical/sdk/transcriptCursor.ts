import { isDeepStrictEqual } from 'node:util'
import { object } from './returnedPages'

// The gateway fingerprint binds the actual thread, revision, ordered message
// identities and complete content. Keep it on the host side of the SDK bridge.
export function transcriptPosition(page: unknown) {
  if (!object(page) || !object(page.read_adapter_meta) || page.read_adapter_meta.query_shape !== 'chat.transcript' ||
      !Array.isArray(page.records) || page.records.length !== 1) return
  const row = page.records[0]
  if (!object(row) || !object(row.source_page) || row.source_page.schema !== 'sara.chat.transcript-page.v1' ||
      typeof row.source_page.ref !== 'string' || !/^chat_transcript_page:[a-f0-9]{64}$/.test(row.source_page.ref)) return
  return row.source_page.ref
}

type Entry = { operation: string; scope: unknown; inFlight: boolean; position?: string; brokerCursor: string }

// Only repeated starts of the very same authorized transcript page may
// share an outstanding position. Advancing a cursor always issues a new one.
export function refreshTranscriptStart(cursors: ReadonlyMap<string, Entry>, operation: string,
  scope: unknown, position: string, brokerCursor: string) {
  for (const [cursor, saved] of cursors) {
    if (!saved.inFlight && saved.operation === operation && saved.position === position && isDeepStrictEqual(scope, saved.scope)) {
      saved.brokerCursor = brokerCursor
      return cursor
    }
  }
}
