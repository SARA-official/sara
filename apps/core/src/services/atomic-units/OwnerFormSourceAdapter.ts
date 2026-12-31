import { findObjectRefId, findObjectRefDetail } from '../../db/repositories/objectRef'
import { createHash, randomUUID } from 'node:crypto'
import { sql, type Kysely, type Selectable } from 'kysely'
import type { Database } from '../../config/database'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import type { ResolvedAtomicUnitSourceContext } from './AtomicUnitCandidateRecordFactory'
import type { AtomicEvidenceRefV1 } from './AtomicUnitTypes'

export const OWNER_FORM_OBJECT_TYPE = 'owner_form_input' as const
export const OWNER_FORM_POLICY_REVISION = 'owner-form-input.v1'
export const OWNER_FORM_KEY = 'owner_importance_text' as const
export const OWNER_FORM_KEYS = [OWNER_FORM_KEY, 'wiki_owner_fact'] as const
export type OwnerFormKey = (typeof OWNER_FORM_KEYS)[number]
const isOwnerFormKey = (key: unknown): key is OwnerFormKey =>
  typeof key === 'string' && (OWNER_FORM_KEYS as readonly string[]).includes(key)
export const ownerFormTextHash = (text: string) => createHash('sha256').update(text, 'utf8').digest('hex')
const identityHash = (owner: string, key: string, text: string, revision: number, savedAt: Date) =>
  ownerFormTextHash(JSON.stringify([OWNER_FORM_OBJECT_TYPE, owner, key, text, revision, savedAt.toISOString()]))

export interface OwnerFormCapture {
  refId: string
  id: string
  tenantId: string
  userId: string
  key: OwnerFormKey
  text: string
  revision: number
  savedAt: Date
  sourceHash: string
}

type FormRef = Pick<Selectable<Database['object_ref']>, 'id' | 'object_id' | 'object_type' | 'owner_user_id' |
  'creator_user_id' | 'deleted_at' | 'no_ai_usage' | 'source_provider' | 'source_kind' | 'source_version' |
  'visibility_scope' | 'source_external_id' | 'source_hash'>

function isOwnerForm(ref: FormRef, userId: string) {
  return ref.owner_user_id === userId && ref.creator_user_id === userId
    && ref.object_type === OWNER_FORM_OBJECT_TYPE && !ref.deleted_at && !ref.no_ai_usage
    && ref.source_provider === 'owner_form' && ref.source_kind === 'user_created'
    && Number.isSafeInteger(ref.source_version) && ref.source_version >= 1 && ref.visibility_scope === 'scope'
}

export function projectOwnerForm(tenantId: string, ref: FormRef, capture: Selectable<Database['source_text_segment']>) {
  const actor = getDatabaseTenantContext()
  if (actor?.tenantId !== tenantId || !actor.userId || !isOwnerForm(ref, actor.userId) ||
      capture.tenant_id !== tenantId || capture.id !== ref.object_id || capture.object_ref_id !== ref.id ||
      !isOwnerFormKey(capture.section_label) || capture.source_text_table !== OWNER_FORM_OBJECT_TYPE ||
      capture.source_text_id !== ref.object_id || capture.extraction_method !== 'owner_form' ||
      capture.segment_type !== 'form_section' || capture.text.length > 8192 ||
      capture.text_hash !== ownerFormTextHash(capture.text) || capture.end_char !== capture.text.length ||
      capture.start_char !== 0 || ref.source_external_id !== `${capture.section_label}:${ref.source_version}` ||
      ref.source_hash !== identityHash(actor.userId, capture.section_label, capture.text, ref.source_version, capture.created_at)) return
  return { refId: ref.id, id: ref.object_id, tenantId, userId: actor.userId, key: capture.section_label,
    text: capture.text, revision: ref.source_version, savedAt: capture.created_at, sourceHash: ref.source_hash }
}

/** Immutable settings input stored in the existing literal-source storage.
 * Identity is the particular saved form input, not the user or a fabricated chat message.
 */
export class OwnerFormSourceAdapter {
  constructor(private readonly db: Kysely<Database>) {}

  async capture(input: { tenantId: string; userId: string; key: OwnerFormKey;
    text: string; revision: number }): Promise<OwnerFormCapture> {
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== input.tenantId || actor.userId !== input.userId ||
        !isOwnerFormKey(input.key) || typeof input.text !== 'string' || input.text.length > 8192 ||
        !Number.isSafeInteger(input.revision) || input.revision < 1) throw new Error('OWNER_FORM_ACTOR_OR_INPUT_INVALID')
    const { saved_at: savedAt } = (await sql<{ saved_at: Date }>`SELECT transaction_timestamp() AS saved_at`.execute(this.db)).rows[0]!
    const id = randomUUID(), refId = randomUUID()
    const sourceHash = identityHash(input.userId, input.key, input.text, input.revision, savedAt)
    await this.db.insertInto('object_ref').values({
      id: refId, tenant_id: input.tenantId, object_type: OWNER_FORM_OBJECT_TYPE,
      object_id: id, source_kind: 'user_created', source_provider: 'owner_form',
      source_external_id: `${input.key}:${input.revision}`,
      owner_user_id: input.userId, creator_user_id: input.userId,
      source_hash: sourceHash, source_version: input.revision, visibility_scope: 'scope',
      privacy_flags: { owner_statement_key: input.key }, ai_enrichment_state: 'completed',
      created_at: savedAt, updated_at: savedAt,
    }).execute()
    await this.db.insertInto('source_text_segment').values({
      id, tenant_id: input.tenantId, object_ref_id: refId, object_source_id: null,
      source_text_table: OWNER_FORM_OBJECT_TYPE, source_text_id: id,
      segment_type: 'form_section', segment_index: 0, page_number: null, section_label: input.key,
      start_char: 0, end_char: input.text.length, text: input.text, text_hash: ownerFormTextHash(input.text),
      language: null, extraction_method: 'owner_form', quality_state: 'usable', created_at: savedAt,
    }).execute()
    return { ...input, refId, id, sourceHash, savedAt }
  }

  async read(tenantId: string, refId: string): Promise<OwnerFormCapture | undefined> {
    return (await this.readMany(tenantId, [refId])).get(refId)
  }

  async readMany(tenantId: string, ids: readonly string[]) {
    const result = new Map<string, OwnerFormCapture>()
    const actor = getDatabaseTenantContext()
    if (actor?.tenantId !== tenantId || !actor.userId || !ids.length) return result
    const refs = ids.length === 1 ? [await findObjectRefDetail(this.db, tenantId, ids[0]!)]
      : await this.db.selectFrom('object_ref').selectAll().where('tenant_id', '=', tenantId)
        .where('id', 'in', ids).where('object_type', '=', OWNER_FORM_OBJECT_TYPE)
        .where('owner_user_id', '=', actor.userId).where('creator_user_id', '=', actor.userId)
        .where('deleted_at', 'is', null).where('no_ai_usage', '=', false).execute()
    const admitted = refs.filter((ref): ref is NonNullable<typeof ref> => !!ref && isOwnerForm(ref, actor.userId!))
    if (!admitted.length) return result
    const segments = await this.db.selectFrom('source_text_segment').selectAll()
      .where('tenant_id', '=', tenantId).where('object_ref_id', 'in', admitted.map(ref => ref.id))
      .where('id', 'in', admitted.map(ref => ref.object_id)).execute()
    const byId = new Map(segments.map(segment => [segment.id, segment]))
    for (const ref of admitted) {
      const capture = byId.get(ref.object_id)
      const form = capture && projectOwnerForm(tenantId, ref, capture)
      if (form) result.set(ref.id, form)
    }
    return result
  }

  async readObject(tenantId: string, id: string): Promise<OwnerFormCapture | undefined> {
    const ref = await findObjectRefId(this.db, tenantId, OWNER_FORM_OBJECT_TYPE, id)
    return ref ? this.read(tenantId, ref.id) : undefined
  }

  context(capture: OwnerFormCapture): ResolvedAtomicUnitSourceContext {
    return { sourceVersion: String(capture.revision), sourceHash: capture.sourceHash,
      observedAt: capture.savedAt, sourceRole: 'origin', policyVersion: 1,
      policySnapshot: { provenance: { source: 'owner', form: 'literal', origin: 'owner_form',
        object_type: OWNER_FORM_OBJECT_TYPE, field_key: capture.key, saved_at: capture.savedAt.toISOString() },
        owner_user_id: capture.userId },
      exists: true, visible: true, deleted: false, noAiUsage: false, sensitivity: 'internal',
      trustTier: 'first_party', visibilityScope: 'scope', allowedUse: ['candidate_generation', 'context', 'memory'] }
  }

  evidence(capture: OwnerFormCapture): AtomicEvidenceRefV1 {
    const object = { tenant_id: capture.tenantId, object_type: OWNER_FORM_OBJECT_TYPE, object_id: capture.id }
    return { object, quote: capture.text, source_version: String(capture.revision), source_hash: capture.sourceHash,
      provenance: { source: 'owner', form: 'literal', origin: 'owner_form', object_type: OWNER_FORM_OBJECT_TYPE,
        field_key: capture.key, saved_at: capture.savedAt.toISOString() },
      locator: { type: 'text_span', segment_ref: object, start_offset: 0, end_offset: capture.text.length },
      role: 'supporting', observed_at: capture.savedAt.toISOString(), visibility_scope: 'scope',
      sensitivity: 'normal', trust_tier: 'first_party', allowed_use: ['candidate_generation', 'context', 'memory'] }
  }
}
