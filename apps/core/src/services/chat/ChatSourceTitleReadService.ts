import { readableSourceTitle, workspaceRecordSourceTitle, type ReadableSourceReference } from '@sara/contracts'
import type { Database } from '../../config/database'
import type { Kysely } from 'kysely'
import { EmailRetrievalGatewayService } from '../retrieval/EmailRetrievalGatewayService'
import { ChatReadGatewayService } from '../retrieval/ChatReadGatewayService'

export interface SourceTitleMetadataReader {
  readSourceTitleMetadata(input: { tenantId: string; userId: string; recordRefs: string[] }): Promise<Array<Record<string, unknown>>>
}

/** Current authorization, headers only. A failed read is an error, never evidence of absence. */
export async function readCurrentChatSourceTitles(input: {
  db: Kysely<Database>; tenantId: string; userId: string; timeZone: string; sources: ReadableSourceReference[]
}, readers?: { mail: SourceTitleMetadataReader; chat: SourceTitleMetadataReader }): Promise<ReadableSourceReference[]> {
  const selected = input.sources.filter(source => ['email_message', 'chat_message'].includes(source.kind))
  if (!selected.length) return []
  const gateways = readers ?? { mail: new EmailRetrievalGatewayService(input.db), chat: new ChatReadGatewayService(input.db) }
  const valid = (source: ReadableSourceReference) => /^(email_message|chat_message):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(source.ref)
  const read = (kind: string, reader: SourceTitleMetadataReader) => {
    const recordRefs = selected.filter(source => source.kind === kind && valid(source)).map(source => source.ref)
    return recordRefs.length ? reader.readSourceTitleMetadata({ tenantId: input.tenantId, userId: input.userId, recordRefs }) : Promise.resolve([])
  }
  const [mail, chat] = await Promise.all([read('email_message', gateways.mail), read('chat_message', gateways.chat)])
  const admitted = new Set(selected.map(source => source.ref))
  const records = new Map([...mail, ...chat].filter(record => typeof record.ref === 'string' && admitted.has(record.ref)).map(record => [record.ref, record]))
  return selected.map((source): ReadableSourceReference => {
    const record = records.get(source.ref)
    if (!record) return { ...source, title: readableSourceTitle(null, source.kind), availability: 'unavailable' }
    const title = workspaceRecordSourceTitle(record, 'de', input.timeZone).slice(0, 240)
    return { ...source, title, availability: title === readableSourceTitle(null, source.kind) ? 'untitled' : 'available' }
  })
}
