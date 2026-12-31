import { readKnowledge } from '../../db/repositories/knowledgeRead'
import { readCurrentProjectionEvidencePage } from '../../db/repositories/atomicUnitProjectionEvidence'
import { withKnowledgeProjectionHint } from '../../db/repositories/atomicUnitProjectionLineage'
import { sql, type Kysely } from 'kysely'
import { z } from 'zod'

import { parsePersistedAtomicUnitProjection } from './AtomicUnitPersistedProjection'
import type {
  AtomicUnitCurrentProjection,
  AtomicUnitCurrentProjectionProvider,
} from './AtomicUnitPersistedCompatibilityWriter'
import type { AtomicUnitKnowledgeCompatibilityWriteRequest } from './AtomicUnitKnowledgeCompatibilityWriter'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'

const CurrentRowSchema = z
  .object({
    projection_row_id: z.string().uuid(),
    content_json: z.unknown(),
    writer_decision_id: z.string().uuid(),
    writer_decision_revision: z.string().min(1),
  })
  .strict()

const UnitRowSchema = z.object({ unit_id: z.string().uuid() }).strict()
const EvidenceRowSchema = z
  .object({
    unit_id: z.string().uuid(),
    object_type: z.string().min(1),
    object_id: z.string().min(1),
    evidence_role: z.enum([
      'supporting',
      'contradicting',
      'contextual',
      'independent_confirmation',
      'visual_confirmation',
    ]),
    source_hash: z.string().regex(/^[a-f0-9]{64}$/),
    source_version: z.string().min(1),
  })
  .strict()

function compatibilityEvidenceRole(
  role: z.infer<typeof EvidenceRowSchema>['evidence_role']
): 'primary' | 'supporting' | 'contextual' {
  switch (role) {
    case 'supporting':
    case 'independent_confirmation':
    case 'visual_confirmation':
      return 'supporting'
    case 'contradicting':
    case 'contextual':
      return 'contextual'
  }
}

export class KyselyAtomicUnitCurrentProjectionProvider implements AtomicUnitCurrentProjectionProvider {
  constructor(private readonly db: Kysely<AtomicUnitProjectionDatabase>) {}

  async loadCurrent(
    request: Readonly<AtomicUnitKnowledgeCompatibilityWriteRequest>
  ): Promise<AtomicUnitCurrentProjection | null> {
    const currentResult = await sql<unknown>`
      SELECT projection_record.id::text AS projection_row_id,
             projection_record.content_json,
             projection_record.writer_decision_id::text,
             projection_record.writer_decision_revision
      FROM public.object_projection_head AS head_record
      JOIN public.object_ref AS target_ref
        ON target_ref.tenant_id = head_record.tenant_id
       AND target_ref.id = head_record.object_ref_id
      JOIN public.object_projection AS projection_record
        ON projection_record.tenant_id = head_record.tenant_id
       AND projection_record.workspace_key = head_record.workspace_key
       AND projection_record.id = head_record.current_projection_id
      WHERE head_record.tenant_id = ${request.tenantId}::uuid
        AND head_record.exposure_state = 'current'
        AND projection_record.projection_type = 'knowledge_compatibility'
        AND target_ref.object_type = ${request.objectFamily}
        AND target_ref.object_id = ${request.primaryEntityId}
      ORDER BY projection_record.generated_at DESC LIMIT 1
    `.execute(this.db)
    const currentValue = currentResult.rows[0]
    if (!currentValue) return null
    const current = CurrentRowSchema.parse(currentValue)

    return withKnowledgeProjectionHint(this.db, request.tenantId, current.projection_row_id, async executor => {
      const unitResult = await sql<unknown>`
        SELECT unit_id::text ${readKnowledge('projection').from}
        WHERE tenant_id = ${request.tenantId}::uuid
          AND projection_id = ${current.projection_row_id}::uuid
        ORDER BY rank, unit_id
      `.execute({ getExecutor: () => executor })
      const includedUnitIds = unitResult.rows.map((row) => UnitRowSchema.parse(row).unit_id)

      const evidenceResult = await collectRepositoryPages(after =>
        readCurrentProjectionEvidencePage(this.db, request, current, after, executor)
      )
      const evidence = evidenceResult.rows.map(({ sort_hash: _hash, sort_id: _id, ...row }) => EvidenceRowSchema.parse(row))

      return {
        projectionRowId: current.projection_row_id,
        projection: parsePersistedAtomicUnitProjection(current.content_json),
        includedUnitIds,
        writerDecisionId: current.writer_decision_id,
        writerDecisionRevision: current.writer_decision_revision,
        links: [
          {
            entityType: request.objectFamily,
            entityId: request.primaryEntityId,
            relationType: 'primary_scope',
            isPrimary: true,
            metadata: { projection_origin: 'atomic_units' },
          },
        ],
        evidence: evidence.map((item) => ({
          sourceEntityType: item.object_type,
          sourceEntityId: item.object_id,
          evidenceRole: compatibilityEvidenceRole(item.evidence_role),
          sourceHash: item.source_hash,
          snippetPreview: null,
          metadata: {
            atomic_unit_id: item.unit_id,
            source_version: item.source_version,
          },
        })),
      }
    })
  }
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
