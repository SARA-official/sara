import { sql, type Kysely } from 'kysely'

import type { Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import type { PreparedEmailMaterializationSource } from './PreparedAtomicUnitEmailMaterializationPipelineService'
import {
  mapEmailSourceParticipants,
  type EmailSourceParticipantInput,
} from './PreparedAtomicUnitEmailSourceMapping'

export interface PreparedAtomicUnitEmailParticipantMessage extends EmailSourceParticipantInput {
  readonly id?: string
  readonly message_id?: string
  readonly source_provider: string
}

interface ParticipantContactLink {
  readonly email_message_id: string
  readonly link_role: 'from' | 'to' | 'cc' | 'bcc' | null
  readonly address_norm: string | null
  readonly id: string
}

/** Reads canonical Contact identity for the exact email participants in a prepared source. */
export class KyselyPreparedAtomicUnitEmailParticipantRepository {
  constructor(private readonly db: Kysely<Database>) {}

  async load(
    tenantId: string,
    messages: readonly PreparedAtomicUnitEmailParticipantMessage[]
  ): Promise<PreparedEmailMaterializationSource['context']['participants']> {
    const messageIds = [...new Set(messages.flatMap((message) => {
      const id = message.message_id ?? message.id
      return id ? [id] : []
    }))]
    // email_contact_link is sparse on existing mail. thread_participant is the canonical
    // identity source already used by the contact wiki; an exact address is required below.
    const links = messageIds.length === 0 ? [] : (await sql<ParticipantContactLink>`
      WITH source_messages AS (
        SELECT message.id, message.thread_id
        FROM public.email_message AS message
        WHERE message.tenant_id = ${tenantId}::uuid
          AND message.id = ANY(${messageIds}::uuid[])
          AND message.deleted_at IS NULL
      ), contact_links AS (
        SELECT message.id AS email_message_id, link.link_role,
          NULL::text AS address_norm, link.contact_id
        FROM source_messages AS message
        JOIN public.email_contact_link AS link
          ON link.email_message_id = message.id
          AND link.tenant_id = ${tenantId}::uuid
        UNION ALL
        SELECT message.id, NULL::text, lower(btrim(participant.email_norm)), participant.contact_id
        FROM source_messages AS message
        JOIN public.email_thread AS thread
          ON thread.id = message.thread_id AND thread.tenant_id = ${tenantId}::uuid
        JOIN public.thread_participant AS participant ON participant.thread_id = thread.id
        WHERE participant.contact_id IS NOT NULL
      )
      SELECT link.email_message_id, link.link_role, link.address_norm, contact_ref.id
      FROM contact_links AS link
      JOIN public.contact AS person
        ON person.id = link.contact_id AND person.tenant_id = ${tenantId}::uuid
      JOIN public.object_ref AS contact_ref
        ON contact_ref.tenant_id = person.tenant_id AND contact_ref.object_type = 'contact'
        AND contact_ref.object_id = person.id
      WHERE person.deleted_at IS NULL
        AND contact_ref.deleted_at IS NULL AND contact_ref.no_ai_usage = FALSE
        AND ${connectorContactAiVisibilityPredicate({
          tenantIdColumn: 'person.tenant_id', contactIdColumn: 'person.id',
        })}
    `.execute(this.db)).rows
    const collected = new Map<string, { addressNorm: string; refs: Set<string> }>()
    for (const message of messages) {
      const participants = mapEmailSourceParticipants(tenantId, message.source_provider, message)
      const roleAddresses = new Map<string, Set<string>>()
      for (const participant of participants) {
        const role = participant.role === 'sender' ? 'from' : participant.role
        const addresses = roleAddresses.get(role) ?? new Set<string>()
        addresses.add(participant.addressNorm)
        roleAddresses.set(role, addresses)
      }
      for (const participant of participants) {
        const key = participant.sourceParticipantRef
        const current = collected.get(key) ?? {
          addressNorm: participant.addressNorm,
          refs: new Set<string>(),
        }
        const role = participant.role === 'sender' ? 'from' : participant.role
        for (const link of links) {
          if ((message.message_id ?? message.id) !== link.email_message_id) continue
          const exactAddress = link.address_norm !== null &&
            link.address_norm.trim().toLocaleLowerCase('en-US') === participant.addressNorm
          // A role alone cannot distinguish two To/CC/BCC recipients. Preserve legacy links
          // only for a unique address in that message role; never assign Bob's link to Alice.
          const uniqueRole = link.address_norm === null && link.link_role === role &&
            roleAddresses.get(role)?.size === 1
          if (exactAddress || uniqueRole) current.refs.add(link.id)
        }
        collected.set(key, current)
      }
    }
    return [...collected.entries()].map(([sourceParticipantRef, value]) => ({
      sourceParticipantRef,
      addressNorm: value.addressNorm,
      canonicalContactObjectRefIds: [...value.refs].sort(),
    }))
  }
}
