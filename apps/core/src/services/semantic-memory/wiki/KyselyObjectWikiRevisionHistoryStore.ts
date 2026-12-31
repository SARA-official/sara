import { readKnowledge } from '../../../db/repositories/knowledgeRead'
import type { Database } from '../../../config/database'
import { executeReadOnlyDatabaseTransaction } from '../../../config/database-query-access'
import { readGovernedWikiCorrectionsPage } from '../../../db/repositories/atomicUnitWikiHistory'
import type { AtomicUnitCurrentResolutionFields, WikiChangeReport, WikiItemAction, WikiRevision } from '@sara/contracts'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import type { JsonValue } from '../../../security/AuthenticatedJsonPayloadCipher'
import { AtomicUnitPayloadCipherAdapter } from '../../atomic-units/AtomicUnitPayloadCipherAdapter'
import { AtomicUnitPayloadRowCodec } from '../../atomic-units/AtomicUnitPayloadRowCodec'
import { AtomicUnitAgentOriginSchema } from '../../atomic-units/AtomicUnitGovernedActionCoordinator'
import { SourceLiteralStructuredValueSchema } from '../../atomic-units/AtomicUnitTypes'
import { getDatabaseTenantContext } from '../../DatabaseTenantContext'
import type { SemanticWikiRevisionPayloadAdapter } from '../security/SemanticWikiRevisionPayloadAdapter'
import type { ObjectWikiRevisionDatabase } from './KyselyObjectWikiRevisionPersistence'
import {
  OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
  type ObjectWikiRevisionSensitivity,
  ObjectWikiRevisionSensitivitySchema,
  TENANT_WIDE_WIKI_WORKSPACE_KEY,
} from './ObjectWikiRevisionContracts'
import { ObjectWikiRevisionRowCodec } from './ObjectWikiRevisionRowCodec'

/**
 * Status settlement and history for `object_wiki_revision`.
 *
 * Kept apart from `KyselyObjectWikiRevisionPersistence` on purpose: that class owns the immutable
 * INSERT and states in its own contract that it owns no status transition. This one owns exactly
 * the transition and the read-back, and touches only the columns
 * `object_wiki_revision_guard_v1` leaves mutable on UPDATE -- any other column raises 55000.
 *
 * Like its sibling it is inert at runtime until `object_wiki_revision` grants privileges to
 * `sara_app`; the table is `REVOKE ALL` today.
 */
const HistoryRowSchema = z
  .object({
    id: z.string(),
    tenant_id: z.string(),
    workspace_key: z.literal(TENANT_WIDE_WIKI_WORKSPACE_KEY),
    object_ref_id: z.string(),
    item_key: z.string(),
    atomic_unit_id: z.string().nullable(),
    edit_mode: z.string(),
    content_sensitivity: ObjectWikiRevisionSensitivitySchema,
    status: z.enum(['interpreting', 'applying', 'applied', 'rejected', 'conflicted', 'failed']),
    editor_user_id: z.string(),
    reverts_revision_id: z.string().nullable(),
    created_at: z.coerce.date(),
    applied_at: z.coerce.date().nullable(),
    submitted_content_json: z.unknown().nullable(),
    submitted_markdown: z.string().nullable(),
    submitted_ciphertext: z.unknown().nullable(),
    submitted_nonce: z.unknown().nullable(),
    submitted_tag: z.unknown().nullable(),
    submitted_key_version: z.unknown().nullable(),
    result_json: z.unknown().nullable(),
    result_ciphertext: z.unknown().nullable(),
    result_nonce: z.unknown().nullable(),
    result_tag: z.unknown().nullable(),
    result_key_version: z.unknown().nullable(),
  })
  .strict()

type HistoryRow = z.infer<typeof HistoryRowSchema>

const GovernedCorrectionRowSchema = z
  .object({
    action_id: z.string().uuid(),
    operation_id: z.string().uuid(),
    tenant_id: z.string().uuid(),
    prior_unit_id: z.string().uuid(),
    replacement_unit_id: z.string().uuid(),
    editor_user_id: z.string().uuid(),
    actor_type: z.string(),
    agent_origin: z.unknown().nullable(),
    created_at: z.coerce.date(),
    applied_at: z.coerce.date(),
    prior_schema_version: z.coerce.number().int().positive(),
    prior_qualifier_schema_version: z.coerce.number().int().positive(),
    prior_value_type: z.literal('structured'),
    prior_sensitivity: z.string(),
    prior_value_json: z.unknown().nullable(),
    prior_value_ciphertext: z.instanceof(Buffer).nullable(),
    prior_value_nonce: z.instanceof(Buffer).nullable(),
    prior_value_tag: z.instanceof(Buffer).nullable(),
    prior_value_key_version: z.string().nullable(),
    prior_qualifiers_json: z.unknown().nullable(),
    prior_qualifiers_ciphertext: z.instanceof(Buffer).nullable(),
    prior_qualifiers_nonce: z.instanceof(Buffer).nullable(),
    prior_qualifiers_tag: z.instanceof(Buffer).nullable(),
    prior_qualifiers_key_version: z.string().nullable(),
    replacement_schema_version: z.coerce.number().int().positive(),
    replacement_qualifier_schema_version: z.coerce.number().int().positive(),
    replacement_value_type: z.literal('structured'),
    replacement_sensitivity: z.string(),
    replacement_value_json: z.unknown().nullable(),
    replacement_value_ciphertext: z.instanceof(Buffer).nullable(),
    replacement_value_nonce: z.instanceof(Buffer).nullable(),
    replacement_value_tag: z.instanceof(Buffer).nullable(),
    replacement_value_key_version: z.string().nullable(),
    replacement_qualifiers_json: z.unknown().nullable(),
    replacement_qualifiers_ciphertext: z.instanceof(Buffer).nullable(),
    replacement_qualifiers_nonce: z.instanceof(Buffer).nullable(),
    replacement_qualifiers_tag: z.instanceof(Buffer).nullable(),
    replacement_qualifiers_key_version: z.string().nullable(),
  })
  .strict()

type GovernedCorrectionRow = z.infer<typeof GovernedCorrectionRowSchema>

export interface ObjectWikiRevisionSettleInput {
  readonly tenantId: string
  readonly revisionId: string
  readonly status: 'applied' | 'rejected' | 'conflicted'
  readonly operationId: string | null
  readonly report: WikiChangeReport | null
  readonly errorCode: string | null
  readonly sensitivity: ObjectWikiRevisionSensitivity
}

export class KyselyObjectWikiRevisionHistoryStore {
  private readonly rowCodec: ObjectWikiRevisionRowCodec

  constructor(
    private readonly db: Kysely<ObjectWikiRevisionDatabase>,
    payloadAdapter?: SemanticWikiRevisionPayloadAdapter
  ) {
    this.rowCodec = new ObjectWikiRevisionRowCodec(payloadAdapter)
  }

  /**
   * One `interpreting` revision to its terminal status. Fenced on the source status so a retried
   * action never rewrites a settled row, and never throws when it matches nothing: by the time
   * this runs the semantic mutation has already happened, and a failed bookkeeping write must not
   * be reported to the user as a failed change.
   */
  async settle(input: ObjectWikiRevisionSettleInput): Promise<boolean> {
    const result = this.rowCodec.encodeResult(
      {
        tenantId: input.tenantId,
        workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
        revisionId: input.revisionId,
        sensitivity: input.sensitivity,
        payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
      },
      (input.report as JsonValue | null) ?? null
    )
    const errorJson = input.errorCode ? { code: input.errorCode } : {}
    const updated = await sql<{ id: string }>`
      UPDATE public.object_wiki_revision SET
        operation_id = ${input.operationId}::uuid,
        status = ${input.status},
        result_json = ${jsonParameter(result.result_json)}::jsonb,
        result_ciphertext = ${result.result_ciphertext},
        result_nonce = ${result.result_nonce},
        result_tag = ${result.result_tag},
        result_key_version = ${result.result_key_version},
        error_json = ${jsonParameter(errorJson)}::jsonb,
        applied_at = ${input.status === 'applied' ? sql`transaction_timestamp()` : sql`NULL`}
      WHERE tenant_id = ${input.tenantId}::uuid
        AND workspace_key = ${TENANT_WIDE_WIKI_WORKSPACE_KEY}::uuid
        AND id = ${input.revisionId}::uuid
        AND status = 'interpreting'
      RETURNING id::text AS id
    `.execute(this.db)
    return updated.rows.length === 1
  }

  /** Newest first. A row this build cannot decode is skipped, never rendered as a wrong history. */
  async listRevisions(input: {
    readonly tenantId: string
    readonly objectRefId: string
    readonly itemKey: string | null
    readonly limit: number
  }): Promise<readonly WikiRevision[]> {
    const limit = input.limit === 0 ? null : Math.min(Math.max(Math.trunc(input.limit), 1), 200)
    const read = async (db: Kysely<ObjectWikiRevisionDatabase>) => {
      const [rows, governedRows] = await Promise.all([
        sql<unknown>`
          SELECT ${historyColumns} ${readKnowledge('revision').from}
          WHERE tenant_id = ${input.tenantId}::uuid
            AND workspace_key = ${TENANT_WIDE_WIKI_WORKSPACE_KEY}::uuid
            AND object_ref_id = ${input.objectRefId}::uuid
            AND (${input.itemKey}::text IS NULL OR item_key = ${input.itemKey}::text)
          ORDER BY created_at DESC, id DESC
          ${limit === null ? sql`` : sql`LIMIT ${limit}`}
        `.execute(db),
        this.listGovernedCorrections(db, input, limit ?? 200, limit === null),
      ])
      const decoded = rows.rows.map((row) => this.toRevision(row))
      if (limit === null && decoded.some((revision) => revision === null)) {
        throw new Error('WIKI_REVISION_HISTORY_UNREADABLE')
      }
      const revisions = decoded.filter((revision): revision is WikiRevision => revision !== null)
      const selected = [...revisions, ...governedRows]
        .sort(
          (left, right) =>
            right.created_at.localeCompare(left.created_at) ||
            right.revision_id.localeCompare(left.revision_id)
        )
        .slice(0, limit ?? undefined)
      return this.attachCurrentCorrections(db, input.tenantId, selected)
    }
    return this.db.isTransaction
      ? read(this.db)
      : executeReadOnlyDatabaseTransaction(this.db, read, 'repeatable read')
  }

  private async attachCurrentCorrections(
    db: Kysely<ObjectWikiRevisionDatabase>,
    tenantId: string,
    revisions: WikiRevision[]
  ): Promise<WikiRevision[]> {
    const byRevision = new Map(revisions.flatMap(revision =>
      revision.action === 'correct' && revision.status === 'applied' && revision.unit_id
        ? [[revision.revision_id, `atomic_unit:${revision.unit_id}`] as const]
        : []
    ))
    if (byRevision.size === 0) return revisions

    const actor = getDatabaseTenantContext()
    const byRef = new Map<unknown, Record<string, unknown>>()
    if (actor?.tenantId === tenantId && actor.userId) {
      const { KnowledgeAtomicReadGateway } = await import('../../read-adapters/KnowledgeAtomicReadGateway')
      const page = await new KnowledgeAtomicReadGateway(db as unknown as Kysely<Database>).readUnitVersions({
        tenantId, userId: actor.userId, unitRefs: [...new Set(byRevision.values())],
      })
      for (const record of page?.records ?? []) byRef.set(record.ref, record)
    }
    return revisions.map(revision => {
      const ref = byRevision.get(revision.revision_id)
      if (!ref) return revision
      // Only current-resolution fields from the admitted projection belong to this correction.
      const resolved = byRef.get(ref) as AtomicUnitCurrentResolutionFields | undefined
      if (resolved?.current) return { ...revision, current: resolved.current }
      if (resolved?.current_state) {
        return {
          ...revision,
          current_state: resolved.current_state,
          current_reason: resolved.current_reason,
          ...(resolved.current_state === 'contested' ? { contested_refs: resolved.contested_refs } : {}),
        }
      }
      return { ...revision, current_state: 'withheld', current_reason: 'source_or_privacy_admission' }
    })
  }

  /**
   * Unit-addressed source-fact corrections do not create `object_wiki_revision` rows. Surface the
   * existing completed AU7 record without copying it into a second history store. Both immutable
   * unit payloads stay behind the canonical visibility predicate, which also requires every
   * derivation/evidence object reference to remain readable under the current request context.
   */
  private async listGovernedCorrections(
    db: Kysely<ObjectWikiRevisionDatabase>,
    input: {
      readonly tenantId: string
      readonly objectRefId: string
      readonly itemKey: string | null
    },
    limit: number,
    requireComplete = false
  ): Promise<readonly WikiRevision[]> {
    const rows = await collectRepositoryPages(after => readGovernedWikiCorrectionsPage(db, input, limit, after))
    const decoded = rows.rows.map((row) => this.toGovernedCorrection(row))
    if (requireComplete && decoded.some((revision) => revision === null)) {
      throw new Error('WIKI_REVISION_HISTORY_UNREADABLE')
    }
    return decoded.filter((revision): revision is WikiRevision => revision !== null)
  }

  private toGovernedCorrection(raw: unknown): WikiRevision | null {
    const parsed = GovernedCorrectionRowSchema.safeParse(raw)
    if (!parsed.success) return null
    const row = parsed.data
    try {
      const codec = requiresAtomicPayloadCipher(row)
        ? new AtomicUnitPayloadRowCodec(new AtomicUnitPayloadCipherAdapter())
        : new AtomicUnitPayloadRowCodec()
      const before = decodeSourceFactStatement(codec, row, 'prior')
      const after = decodeSourceFactStatement(codec, row, 'replacement')
      const agentOrigin = row.actor_type === 'agent_on_behalf_of_user'
        ? AtomicUnitAgentOriginSchema.parse(row.agent_origin)
        : undefined
      return {
        revision_id: row.action_id,
        item_key: `atomic_unit:${row.prior_unit_id}`,
        unit_id: row.prior_unit_id,
        action: 'correct',
        reverts_revision_id: null,
        status: 'applied',
        editor_user_id: row.editor_user_id,
        ...(agentOrigin ? { agent_origin: agentOrigin } : {}),
        created_at: row.created_at.toISOString(),
        applied_at: row.applied_at.toISOString(),
        report: null,
        statement_change: {
          before,
          after,
          replacement_unit_id: row.replacement_unit_id,
        },
      }
    } catch {
      return null
    }
  }

  async findRevision(input: {
    readonly tenantId: string
    readonly revisionId: string
  }): Promise<(WikiRevision & { readonly object_ref_id: string }) | null> {
    const rows = await sql<unknown>`
      SELECT ${historyColumns} ${readKnowledge('revision').from}
      WHERE tenant_id = ${input.tenantId}::uuid
        AND workspace_key = ${TENANT_WIDE_WIKI_WORKSPACE_KEY}::uuid
        AND id = ${input.revisionId}::uuid
    `.execute(this.db)
    const raw = rows.rows[0]
    if (!raw) return null
    const parsed = HistoryRowSchema.safeParse(raw)
    const revision = this.toRevision(raw)
    if (!parsed.success || !revision) return null
    return { ...revision, object_ref_id: parsed.data.object_ref_id }
  }

  private toRevision(raw: unknown): WikiRevision | null {
    const parsed = HistoryRowSchema.safeParse(raw)
    if (!parsed.success) return null
    const row = parsed.data
    const context = {
      tenantId: row.tenant_id,
      workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
      revisionId: row.id,
      sensitivity: row.content_sensitivity,
      payloadSchemaVersion: OBJECT_WIKI_REVISION_PAYLOAD_SCHEMA_VERSION,
    } as const
    try {
      return {
        revision_id: row.id,
        item_key: row.item_key,
        unit_id: row.atomic_unit_id,
        action: this.actionOf(row, context),
        reverts_revision_id: row.reverts_revision_id,
        status: row.status,
        editor_user_id: row.editor_user_id,
        created_at: row.created_at.toISOString(),
        applied_at: row.applied_at?.toISOString() ?? null,
        report: (this.rowCodec.decodeResult(context, row) as WikiChangeReport | null) ?? null,
      }
    } catch {
      return null
    }
  }

  /**
   * `edit_mode` names a revert directly; every other revision carries its gesture in the submitted
   * envelope this service wrote. An envelope that does not name one of the three is reported as
   * `confirm`-shaped nothing: it is skipped by returning null from the caller instead.
   */
  private actionOf(
    row: HistoryRow,
    context: Parameters<ObjectWikiRevisionRowCodec['decodeSubmitted']>[0]
  ): WikiItemAction | 'revert' {
    if (row.edit_mode === 'revert') return 'revert'
    const submitted = this.rowCodec.decodeSubmitted(context, row)
    const content = submitted.contentJson
    const action =
      content && typeof content === 'object' && !Array.isArray(content) ? content['action'] : null
    if (action === 'confirm' || action === 'correct' || action === 'withdraw') return action
    throw new Error('WIKI_REVISION_ACTION_UNREADABLE')
  }
}

const historyColumns = sql`
  id::text AS id, tenant_id::text AS tenant_id, workspace_key::text AS workspace_key,
  object_ref_id::text AS object_ref_id, item_key, atomic_unit_id::text AS atomic_unit_id,
  edit_mode, content_sensitivity, status, editor_user_id::text AS editor_user_id,
  reverts_revision_id::text AS reverts_revision_id, created_at, applied_at,
  submitted_content_json, submitted_markdown, submitted_ciphertext, submitted_nonce,
  submitted_tag, submitted_key_version, result_json, result_ciphertext, result_nonce,
  result_tag, result_key_version
`

function requiresAtomicPayloadCipher(row: GovernedCorrectionRow): boolean {
  return [row.prior_sensitivity, row.replacement_sensitivity].some(
    (sensitivity) => sensitivity === 'sensitive' || sensitivity === 'restricted'
  )
}

function decodeSourceFactStatement(
  codec: AtomicUnitPayloadRowCodec,
  row: GovernedCorrectionRow,
  side: 'prior' | 'replacement'
): string {
  const decoded = codec.decodePayload({
    tenantId: row.tenant_id,
    workspaceKey: TENANT_WIDE_WIKI_WORKSPACE_KEY,
    recordId: side === 'prior' ? row.prior_unit_id : row.replacement_unit_id,
    recordKind: 'unit',
    schemaVersion: String(
      side === 'prior' ? row.prior_schema_version : row.replacement_schema_version
    ),
    qualifierSchemaVersion: String(
      side === 'prior'
        ? row.prior_qualifier_schema_version
        : row.replacement_qualifier_schema_version
    ),
    valueType: side === 'prior' ? row.prior_value_type : row.replacement_value_type,
    sensitivity: side === 'prior' ? row.prior_sensitivity : row.replacement_sensitivity,
    hasObjectReference: false,
    row:
      side === 'prior'
        ? {
            value_json: row.prior_value_json,
            value_ciphertext: row.prior_value_ciphertext,
            value_nonce: row.prior_value_nonce,
            value_tag: row.prior_value_tag,
            value_key_version: row.prior_value_key_version,
            qualifiers_json: row.prior_qualifiers_json,
            qualifiers_ciphertext: row.prior_qualifiers_ciphertext,
            qualifiers_nonce: row.prior_qualifiers_nonce,
            qualifiers_tag: row.prior_qualifiers_tag,
            qualifiers_key_version: row.prior_qualifiers_key_version,
          }
        : {
            value_json: row.replacement_value_json,
            value_ciphertext: row.replacement_value_ciphertext,
            value_nonce: row.replacement_value_nonce,
            value_tag: row.replacement_value_tag,
            value_key_version: row.replacement_value_key_version,
            qualifiers_json: row.replacement_qualifiers_json,
            qualifiers_ciphertext: row.replacement_qualifiers_ciphertext,
            qualifiers_nonce: row.replacement_qualifiers_nonce,
            qualifiers_tag: row.replacement_qualifiers_tag,
            qualifiers_key_version: row.replacement_qualifiers_key_version,
          },
  })
  const sourceLiteral = SourceLiteralStructuredValueSchema.safeParse(decoded.value)
  if (!sourceLiteral.success) throw new Error('WIKI_HISTORY_SOURCE_FACT_VALUE_INVALID')
  return sourceLiteral.data.fields.quote
}

function jsonParameter(value: unknown): string | null {
  return value === null || value === undefined ? null : JSON.stringify(value)
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}
