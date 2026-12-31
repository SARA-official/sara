import { randomUUID } from 'node:crypto'

import { sql, type Kysely } from 'kysely'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'

import type { Database } from '../../config/database'
import { KyselyAtomicContextRepository } from '../../services/atomic-units/AtomicContextService'
import { EvidenceDossierService } from '../../services/evidence/EvidenceDossierService'
import { PreparedSourceChainService } from '../../services/prepared-metadata/PreparedSourceChainService'
import {
  cleanupTenant,
  createEmailMessage,
  createIntegrationAccount,
  createTestDb,
  ensureTenant,
  scopedFixtureWrite,
} from '../heartbeat/test-fixtures'

/**
 * Mail belongs to one workspace member. These reads derive from mail (Atomic Context lineage,
 * source-chain traces, evidence dossiers) and run for an acting user, so another member's copy of
 * the same message, their attachments and their dossiers must stay invisible. Measured against the
 * real schema because every predicate here is hand-written SQL.
 */
const integration =
  process.env.SARA_INTEGRATION_TESTS === '1' && process.env.SARA_TEST_ADMIN_DATABASE_URL
    ? describe.sequential
    : describe.skip

integration('mailbox owner scope on mail-derived reads', () => {
  let db: Kysely<Database>
  const tenantId = randomUUID()
  const alice = randomUUID()
  const bob = randomUUID()
  const carol = randomUUID()
  const internetMessageId = `<shared-${randomUUID()}@example.test>`
  let aliceAccount: string
  let aliceMessage: string
  let bobMessage: string
  let aliceAttachment: string
  let bobAttachment: string
  let legacyDossier: string
  let bobDossier: string
  let aliceAttachmentAsset: string
  let workspaceAsset: string

  async function insertAsset(ownerId: string): Promise<string> {
    const assetId = randomUUID()
    await sql`
      INSERT INTO assets (id, tenant_id, owner_id, original_filename, mime, status)
      VALUES (${assetId}, ${tenantId}, ${ownerId}, 'contract.pdf', 'application/pdf', 'ready')
    `.execute(db)
    return assetId
  }

  async function insertAttachment(input: {
    userId: string
    accountId: string
    messageId: string
  }): Promise<string> {
    const attachmentId = randomUUID()
    await sql`
      INSERT INTO email_attachment (
        id, tenant_id, user_id, email_message_id, source_provider, source_account_id,
        source_object_id, filename, mime_type
      ) VALUES (
        ${attachmentId}, ${tenantId}, ${input.userId}, ${input.messageId}, 'imap',
        ${input.accountId}, ${`att-${attachmentId.slice(0, 8)}`}, 'contract.pdf', 'application/pdf'
      )
    `.execute(db)
    return attachmentId
  }

  async function insertDossier(input: {
    requestedBy: string | null
    workplannerRunId: string | null
  }): Promise<string> {
    const dossierId = randomUUID()
    await sql`
      INSERT INTO evidence_dossier (
        id, tenant_id, requested_by, workplanner_run_id, dossier_key, dossier_version,
        case_type, goal, status
      ) VALUES (
        ${dossierId}, ${tenantId}, ${input.requestedBy}, ${input.workplannerRunId},
        ${`case-research:${dossierId}`}, 'sara.evidence-dossier.v1', 'forensic_evidence',
        'Verify the contract.', 'completed'
      )
    `.execute(db)
    return dossierId
  }

  beforeAll(async () => {
    db = createTestDb()
    await ensureTenant(db, tenantId)
    // Schema V1's auth stub names the confirmation column confirmed_at; hosted GoTrue names it
    // email_confirmed_at. Resolve it the way tenant-db-isolation does rather than assume one.
    const confirmation = await sql<{ column_name: string }>`
      SELECT column_name FROM information_schema.columns
      WHERE table_schema = 'auth' AND table_name = 'users'
        AND column_name IN ('email_confirmed_at', 'confirmed_at')
      ORDER BY CASE column_name WHEN 'email_confirmed_at' THEN 0 ELSE 1 END
      LIMIT 1
    `.execute(db)
    const confirmedColumn = confirmation.rows[0]?.column_name
    if (confirmedColumn !== 'email_confirmed_at' && confirmedColumn !== 'confirmed_at') {
      throw new Error('auth.users must expose email_confirmed_at or confirmed_at')
    }
    for (const userId of [alice, bob]) {
      await sql`
        INSERT INTO auth.users (
          id, aud, role, email, ${sql.ref(confirmedColumn)}, raw_app_meta_data, raw_user_meta_data,
          created_at, updated_at
        ) VALUES (
          ${userId}, 'authenticated', 'authenticated', ${`${userId}@example.test`}, now(),
          '{}'::jsonb, '{}'::jsonb, now(), now()
        )
      `.execute(db)
    }
    aliceAccount = await createIntegrationAccount(db, { tenantId, userId: alice })
    const bobAccount = await createIntegrationAccount(db, { tenantId, userId: bob })
    aliceMessage = await createEmailMessage(db, {
      tenantId,
      userId: alice,
      accountId: aliceAccount,
    })
    bobMessage = await createEmailMessage(db, { tenantId, userId: bob, accountId: bobAccount })
    // The same message delivered to both members: Bob's copy is a deterministic mirror candidate.
    await scopedFixtureWrite(db, tenantId, (trx) =>
      sql`
        UPDATE email_message SET internet_message_id = ${internetMessageId}
        WHERE tenant_id = ${tenantId} AND id IN (${aliceMessage}, ${bobMessage})
      `.execute(trx)
    )
    aliceAttachment = await insertAttachment({
      userId: alice,
      accountId: aliceAccount,
      messageId: aliceMessage,
    })
    bobAttachment = await insertAttachment({
      userId: bob,
      accountId: bobAccount,
      messageId: bobMessage,
    })
    // Alice's attachment was ingested into the DAM; the workspace asset has no mail provenance.
    aliceAttachmentAsset = await insertAsset(alice)
    workspaceAsset = await insertAsset(bob)
    await sql`
      UPDATE email_attachment SET asset_id = ${aliceAttachmentAsset}
      WHERE tenant_id = ${tenantId} AND id = ${aliceAttachment}
    `.execute(db)
    const aliceRun = randomUUID()
    await sql`
      INSERT INTO workplanner_run (
        id, tenant_id, requested_by, idempotency_key, capability_id, capability_version,
        plan_version
      ) VALUES (
        ${aliceRun}, ${tenantId}, ${alice}, ${`case-research:${aliceRun}`}, 'case.research',
        '1.0.0', 'v1'
      )
    `.execute(db)
    // Persisted before requested_by was written: it has no owner, so nobody reads it, not even
    // the requester of the run that built it.
    legacyDossier = await insertDossier({ requestedBy: null, workplannerRunId: aliceRun })
    bobDossier = await insertDossier({ requestedBy: bob, workplannerRunId: null })
  })

  afterAll(async () => {
    await sql`DELETE FROM evidence_dossier WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM workplanner_run WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM email_attachment WHERE tenant_id = ${tenantId}`.execute(db)
    await sql`DELETE FROM assets WHERE tenant_id = ${tenantId}`.execute(db)
    await cleanupTenant(db, tenantId)
    await sql`DELETE FROM auth.users WHERE id IN (${alice}, ${bob})`.execute(db)
    await db.destroy()
  })

  it("resolves Atomic Context mail lineage only inside the acting user's own mailboxes", async () => {
    const repository = new KyselyAtomicContextRepository(db)
    const refs = [
      { objectType: 'email_message' as const, objectId: aliceMessage },
      { objectType: 'email_message' as const, objectId: bobMessage },
      { objectType: 'email_attachment' as const, objectId: aliceAttachment },
      { objectType: 'email_attachment' as const, objectId: bobAttachment },
    ]

    const forAlice = await repository.readActorEmailSourceAccess({ tenantId, userId: alice, refs })
    expect(forAlice.activeMailboxCount).toBe(1)
    expect([...forAlice.readable].sort()).toEqual(
      [`email_attachment:${aliceAttachment}`, `email_message:${aliceMessage}`].sort()
    )

    const forCarol = await repository.readActorEmailSourceAccess({ tenantId, userId: carol, refs })
    expect(forCarol).toEqual({ activeMailboxCount: 0, readable: new Set() })
  })

  it("traces a message without surfacing another member's copy or attachments", async () => {
    const service = new PreparedSourceChainService(db)

    const trace = await service.trace({
      tenantId,
      userId: alice,
      startRef: `email_message:${aliceMessage}`,
    })

    const refs = JSON.stringify(trace)
    expect(trace?.status).toBe('active')
    expect(refs).toContain(`email_attachment:${aliceAttachment}`)
    expect(refs).not.toContain(bobMessage)
    expect(refs).not.toContain(bobAttachment)
  })

  it("answers another member's message or attachment exactly like a missing one", async () => {
    const service = new PreparedSourceChainService(db)

    await expect(
      service.trace({ tenantId, userId: bob, startRef: `email_message:${aliceMessage}` })
    ).resolves.toBeNull()
    await expect(
      service.trace({ tenantId, userId: alice, startRef: `email_attachment:${bobAttachment}` })
    ).resolves.toBeNull()
    await expect(
      service.trace({ tenantId, userId: carol, startRef: `email_message:${aliceMessage}` })
    ).rejects.toMatchObject({ reason: 'no_active_mailbox' })
  })

  it('returns an evidence dossier only to the member it was built for', async () => {
    const dossiers = new EvidenceDossierService(db)
    const policy = { can_access_source: () => true }
    const read = (dossierId: string, requestedBy: string) =>
      dossiers.getByRefForRequester({
        tenant_id: tenantId,
        dossier_ref: `evidence_dossier:${dossierId}`,
        requested_by: requestedBy,
        policy,
      })

    await expect(read(legacyDossier, alice)).resolves.toBeNull()
    await expect(read(legacyDossier, bob)).resolves.toBeNull()
    await expect(read(bobDossier, bob)).resolves.toMatchObject({
      dossier_ref: `evidence_dossier:${bobDossier}`,
    })
    await expect(read(bobDossier, alice)).resolves.toBeNull()
  })

  it("scopes a mail-attachment asset to the parent email's owner and leaves workspace assets open", async () => {
    const repository = new KyselyAtomicContextRepository(db)
    const refs = [
      { objectType: 'asset' as const, objectId: aliceAttachmentAsset },
      { objectType: 'asset' as const, objectId: workspaceAsset },
    ]
    const readable = async (userId: string) =>
      [...(await repository.readActorEmailSourceAccess({ tenantId, userId, refs })).readable].sort()

    expect(await readable(alice)).toEqual(
      [`asset:${aliceAttachmentAsset}`, `asset:${workspaceAsset}`].sort()
    )
    expect(await readable(bob)).toEqual([`asset:${workspaceAsset}`])
    expect(await readable(carol)).toEqual([`asset:${workspaceAsset}`])

    const service = new PreparedSourceChainService(db)
    await expect(
      service.trace({ tenantId, userId: bob, startRef: `asset:${aliceAttachmentAsset}` })
    ).resolves.toBeNull()
    await expect(
      service.trace({ tenantId, userId: null, startRef: `asset:${aliceAttachmentAsset}` })
    ).resolves.toBeNull()
    await expect(
      service.trace({ tenantId, userId: alice, startRef: `asset:${aliceAttachmentAsset}` })
    ).resolves.toMatchObject({ root_ref: `asset:${aliceAttachmentAsset}` })
    await expect(
      service.trace({ tenantId, userId: null, startRef: `asset:${workspaceAsset}` })
    ).resolves.toMatchObject({ root_ref: `asset:${workspaceAsset}` })
  })
})
