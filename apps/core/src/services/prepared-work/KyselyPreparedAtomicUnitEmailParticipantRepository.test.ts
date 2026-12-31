import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import { describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { deriveEmailSourceParticipantRef } from '../semantic-memory/sources/EmailSemanticSourceContracts'
import { KyselyPreparedAtomicUnitEmailParticipantRepository } from './KyselyPreparedAtomicUnitEmailParticipantRepository'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const ATTACHMENT_ID = '22222222-2222-4222-8222-222222222222'
const MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const CONTACT_OBJECT_REF_ID = '44444444-4444-4444-8444-444444444444'
const OTHER_CONTACT_REF = '55555555-5555-4555-8555-555555555555'
const message = {
  id: MESSAGE_ID,
  source_provider: 'imap',
  from_email_norm: 'AUTHOR@example.com',
  to_emails_norm: ['recipient@example.com'],
}

function recordingDb(rows: unknown[]) {
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => { queries.push(query); return { rows } },
  }) as never
  return {
    db: new Kysely<Database>({ dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: db => new PostgresIntrospector(db),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    } }), queries,
  }
}

function legacyLink(id = CONTACT_OBJECT_REF_ID, link_role = 'from') {
  return { email_message_id: MESSAGE_ID, link_role, address_norm: null, id }
}

function exactThreadLink(address_norm: string, id = CONTACT_OBJECT_REF_ID) {
  return { email_message_id: MESSAGE_ID, link_role: null, address_norm, id }
}

describe('KyselyPreparedAtomicUnitEmailParticipantRepository', () => {
  it('uses the parent message id from an attachment join and preserves legacy canonical Contact refs', async () => {
    const { db, queries } = recordingDb([legacyLink()])
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(
      TENANT_ID, [{ ...message, id: ATTACHMENT_ID, message_id: MESSAGE_ID }])
    expect(queries).toHaveLength(1)
    expect(queries[0]!.parameters.flat()).toContain(MESSAGE_ID)
    expect(queries[0]!.parameters.flat()).not.toContain(ATTACHMENT_ID)
    expect(participants).toContainEqual({
      sourceParticipantRef: deriveEmailSourceParticipantRef({
        tenantId: TENANT_ID, sourceProvider: 'imap', externalParticipantKey: 'author@example.com',
      }),
      addressNorm: 'author@example.com',
      canonicalContactObjectRefIds: [CONTACT_OBJECT_REF_ID],
    })
    await db.destroy()
  })

  it('resolves every exact participant from the canonical thread when the per-mail link table is empty', async () => {
    const { db, queries } = recordingDb([
      exactThreadLink('author@example.com'),
      exactThreadLink('recipient@example.com', OTHER_CONTACT_REF),
    ])
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(TENANT_ID, [message])
    expect(participants.map(p => [p.addressNorm, p.canonicalContactObjectRefIds])).toEqual([
      ['author@example.com', [CONTACT_OBJECT_REF_ID]],
      ['recipient@example.com', [OTHER_CONTACT_REF]],
    ])
    const sql = queries[0]!.sql.replace(/\s+/g, ' ').toLowerCase()
    expect(sql).toContain('public.thread_participant')
    expect(sql).toContain('thread.tenant_id =')
    expect(sql).toContain('person.tenant_id =')
    expect(sql).toContain('person.deleted_at is null')
    expect(sql).toContain('contact_ref.tenant_id =')
    expect(sql).toContain('contact_ref.no_ai_usage = false')
    expect(sql).toContain('contact_ref.deleted_at is null')
    expect(sql).toContain('contact_source_link')
    expect(queries).toHaveLength(1)
    await db.destroy()
  })

  it('does not assign a same-role contact to every recipient; exact address distinguishes them', async () => {
    const { db } = recordingDb([
      legacyLink(CONTACT_OBJECT_REF_ID, 'to'),
      exactThreadLink('alice@example.com', CONTACT_OBJECT_REF_ID),
      exactThreadLink('bob@example.com', OTHER_CONTACT_REF),
    ])
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(TENANT_ID, [
      { ...message, to_emails_norm: ['alice@example.com', 'bob@example.com'] },
    ])
    expect(participants.find(p => p.addressNorm === 'alice@example.com')?.canonicalContactObjectRefIds).toEqual([CONTACT_OBJECT_REF_ID])
    expect(participants.find(p => p.addressNorm === 'bob@example.com')?.canonicalContactObjectRefIds).toEqual([OTHER_CONTACT_REF])
    await db.destroy()
  })

  it('keeps ambiguity rather than picking a contact, and ignores other addresses/messages', async () => {
    const { db } = recordingDb([
      exactThreadLink('author@example.com', OTHER_CONTACT_REF),
      exactThreadLink('author@example.com'),
      exactThreadLink('author@example.com'),
      exactThreadLink('not-a-participant@example.com'),
      { ...exactThreadLink('recipient@example.com'), email_message_id: ATTACHMENT_ID },
    ])
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(TENANT_ID, [message])
    expect(participants[0]?.canonicalContactObjectRefIds).toEqual([CONTACT_OBJECT_REF_ID, OTHER_CONTACT_REF])
    expect(participants[1]?.canonicalContactObjectRefIds).toEqual([])
    await db.destroy()
  })

  it('keeps a role-only recipient unresolved when no exact address proof is available', async () => {
    const { db } = recordingDb([legacyLink(CONTACT_OBJECT_REF_ID, 'to')])
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(TENANT_ID, [
      { ...message, to_emails_norm: ['alice@example.com', 'bob@example.com'] },
    ])
    expect(participants.every(p => p.canonicalContactObjectRefIds.length === 0)).toBe(true)
    await db.destroy()
  })

  it('does not query for missing message IDs; participant addresses remain available without guessed refs', async () => {
    const { db, queries } = recordingDb([])
    const { id: _id, ...withoutId } = message
    const participants = await new KyselyPreparedAtomicUnitEmailParticipantRepository(db).load(TENANT_ID, [withoutId])
    expect(queries).toHaveLength(0)
    expect(participants).toHaveLength(2)
    expect(participants.every(p => p.canonicalContactObjectRefIds.length === 0)).toBe(true)
    await db.destroy()
  })
})
