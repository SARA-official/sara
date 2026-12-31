import { sql, type Kysely } from 'kysely'
import type { Database } from '../../config/database'
import { avatarResidueReady } from './avatarResidueSchema'
import { physicalContactTableOid } from '../../services/contacts/merge/reference-inventory'

export type ContactPurgeClaim = { tenant_id: string; id: string; worker_id: string }
export type ContactPurgeOutcome = 'purged' | 'skipped'

/** Refusal when the avatar handoff of V20260919232000 is not in this database yet. */
export const AVATAR_RESIDUE_SCHEMA_PENDING = 'AVATAR_RESIDUE_SCHEMA_PENDING'

/** What the decision below needs; the row carries more, and the decision must not depend on it. */
type PurgeState = {
  deleted_at: Date | null
  purge_at: Date | null
  purge_claim_owner: string | null
  purge_claim_until: Date | null
}

type LockedContact = PurgeState & {
  id: string
  tenant_id: string
  avatar_storage_bucket: string | null
  avatar_storage_path: string | null
}

export function purgeDecision(
  contact: PurgeState,
  workerId: string,
  dbNow: Date
): 'purge' | 'release' | 'skip' {
  if (
    contact.purge_claim_owner !== workerId ||
    !contact.purge_claim_until ||
    contact.purge_claim_until <= dbNow
  )
    return 'skip'
  if (!contact.deleted_at || !contact.purge_at || contact.purge_at > dbNow) return 'release'
  return 'purge'
}

// A new cascade from contact to a shared table must fail closed until its
// ownership has been reviewed. These are exclusively contact-owned rows or
// detachable links; the target mail, task, asset, and entity rows are not here.
const SAFE_CASCADE_TABLES = new Set([
  'email_contact_link',
  'initiative_stakeholder',
  'interaction_participant',
  'person_company',
  'person_hats',
  'person_project',
  'person_relation',
  // The same four satellites under their canonical names, from V20261005010000 on.
  'contact_company',
  'contact_hats',
  'contact_project',
  'contact_relation',
  'contact_label_membership',
  'contact_favourite',
  // A purged contact leaves the group; the group and its other members stay (V20260919230900).
  'contact_group_membership',
])

async function assertSafeCascades(db: Kysely<Database>): Promise<void> {
  const constraints = await sql<{ schema_name: string; table_name: string }>`
    SELECT namespace.nspname AS schema_name, child.relname AS table_name
    FROM pg_constraint fk
    JOIN pg_class child ON child.oid = fk.conrelid
    JOIN pg_namespace namespace ON namespace.oid = child.relnamespace
    WHERE fk.contype = 'f' AND fk.confrelid = ${physicalContactTableOid}
      AND fk.confdeltype = 'c'
  `.execute(db)
  const unsafe = constraints.rows.find(
    (row) => row.schema_name !== 'public' || !SAFE_CASCADE_TABLES.has(row.table_name)
  )
  if (unsafe)
    throw new Error(`UNREVIEWED_PERSON_CASCADE:${unsafe.schema_name}.${unsafe.table_name}`)
}

/** Purge is serialized with restore by the same physical person row lock. */
export async function executeContactPurge(
  db: Kysely<Database>,
  claim: ContactPurgeClaim
): Promise<ContactPurgeOutcome> {
  return db.transaction().execute(async (trx) => {
    const rows = await sql<LockedContact>`
      SELECT id, tenant_id, deleted_at, purge_at, purge_claim_owner, purge_claim_until,
        avatar_storage_bucket, avatar_storage_path
      FROM public.contact
      WHERE tenant_id = ${claim.tenant_id}::uuid AND id = ${claim.id}::uuid
      FOR UPDATE
    `.execute(trx)
    const contact = rows.rows[0]
    if (!contact) return 'skipped'
    const time = await sql<{ db_now: Date }>`SELECT clock_timestamp() AS db_now`.execute(trx)
    const dbNow = time.rows[0]!.db_now
    const decision = purgeDecision(contact, claim.worker_id, dbNow)
    if (decision === 'skip') return 'skipped'
    if (decision === 'release') {
      await sql`UPDATE public.contact SET purge_claim_owner = NULL, purge_claim_until = NULL
        WHERE tenant_id = ${claim.tenant_id}::uuid AND id = ${claim.id}::uuid`.execute(trx)
      return 'skipped'
    }

    await assertSafeCascades(trx)

    // Independent records keep their own lifecycle; only their optional
    // person pointer is detached. The task FK is changed to SET NULL by W06.
    await sql`UPDATE public.task SET person_id = NULL
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`UPDATE public.ai_proposal SET person_id = NULL
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`UPDATE public.initiative SET owner_person_id = NULL
      WHERE tenant_id = ${claim.tenant_id}::uuid AND owner_person_id = ${claim.id}::uuid`.execute(
      trx
    )

    // Contact-owned projections and channel links are removed explicitly.
    // The shared contact_point, external_contact, mail, task, asset and note
    // tables are never deleted here.
    await sql`DELETE FROM public.contact_field_observation
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`DELETE FROM public.contact_channel_link
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`DELETE FROM public.contact_postal_address
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`DELETE FROM public.contact_source_link
      WHERE tenant_id = ${claim.tenant_id}::uuid AND person_id = ${claim.id}::uuid`.execute(trx)
    await sql`DELETE FROM public.contact_waiting_assessment
      WHERE tenant_id = ${claim.tenant_id}::uuid AND contact_id = ${claim.id}::uuid`.execute(trx)
    await sql`DELETE FROM public.contact_snapshot
      WHERE tenant_id = ${claim.tenant_id}::uuid AND contact_id = ${claim.id}::uuid`.execute(trx)
    // The waiting assessor's run record points at the contact without a delete rule
    // (V20260919230800), so it has to go before the person row can. Asking the catalog first
    // keeps this correct on a database that does not have that table yet: a statement naming a
    // missing relation cannot even be prepared, so it must not be sent at all.
    const runTable = await sql<{ present: boolean }>`
      SELECT to_regclass('public.contact_waiting_assessment_run') IS NOT NULL AS present
    `.execute(trx)
    if (runTable.rows[0]?.present)
      await sql`DELETE FROM public.contact_waiting_assessment_run
        WHERE tenant_id = ${claim.tenant_id}::uuid AND contact_id = ${claim.id}::uuid`.execute(trx)

    // The avatar is not a row: it is an object in a private bucket, and its only reference
    // disappears with the person. The tombstone survives the purge, so the reference is handed
    // over there for the storage owner to remove with proof (V20260919232000). Without those
    // columns the reference would be lost silently, so the purge refuses instead and the lane
    // retries it -- but only for a contact that actually has an avatar.
    if (contact.avatar_storage_path) {
      if (!(await avatarResidueReady(trx))) throw new Error(AVATAR_RESIDUE_SCHEMA_PENDING)
      await sql`UPDATE public.contact_lifecycle_tombstone
        SET purged_at = ${dbNow}, avatar_storage_bucket = ${contact.avatar_storage_bucket},
          avatar_storage_path = ${contact.avatar_storage_path}
        WHERE tenant_id = ${claim.tenant_id}::uuid AND contact_id = ${claim.id}::uuid`.execute(trx)
    } else {
      await sql`UPDATE public.contact_lifecycle_tombstone SET purged_at = ${dbNow}
        WHERE tenant_id = ${claim.tenant_id}::uuid AND contact_id = ${claim.id}::uuid`.execute(trx)
    }
    const deleted = await sql<{ id: string }>`DELETE FROM public.contact
      WHERE tenant_id = ${claim.tenant_id}::uuid AND id = ${claim.id}::uuid
      RETURNING id`.execute(trx)
    if (deleted.rows.length !== 1) throw new Error('CONTACT_PURGE_LOST_ROW')
    return 'purged'
  })
}
