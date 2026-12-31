import { findObjectRefId, findVisibleObjectRefVersion } from '../../db/repositories/objectRef'
import { getRelinkClaimedJob } from '../../db/repositories/preparedJob'
import { readMergeRelinkTargetsPage } from '../../db/repositories/atomicUnitRelink'
import { countRetractedRelinkCandidates } from '../../db/repositories/atomicUnitRelink'
import { readRelinkCandidatesPage } from '../../db/repositories/atomicUnitRelink'
import { randomUUID } from 'node:crypto'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { TENANT_WORKSPACE_KEY } from './AtomicUnitStore'
import { AtomicUnitObjectLinkStore } from './AtomicUnitObjectLinkStore'
import type { ChatAtomicUnitAboutKind } from '../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService'

export const ATOMIC_UNIT_RELINK_JOB_VERSION = 'atomic-units-relink-w2.v1'
export type RelinkEvent = {
  kind: ChatAtomicUnitAboutKind
  objectId: string
  operationId?: string
  sourceContactIds?: string[]
}
export interface RelinkDecision {
  unitId: string
  kind: string
  name: string
  targets: string[]
  reason: string
}

/** Real merge event arrival; creating a job never invents a new source timestamp. */
export function preparedAtomicRelinkMergeAfterCutoff(cutoff: Date, alias = 'prepared_job') {
  const col = (name: string) => sql.ref(`${alias}.${name}`)
  return sql<boolean>`(${col('lane')}='prepared.refresh' AND ${col('job_version')}=${ATOMIC_UNIT_RELINK_JOB_VERSION}
    AND EXISTS (SELECT 1 FROM contact_merge_redirect event
      JOIN object_ref target ON target.tenant_id=event.tenant_id AND target.object_type='contact' AND target.object_id=event.target_id
      WHERE event.tenant_id=${col('tenant_id')} AND target.id=${col('object_ref_id')}
        AND event.operation_id::text=${col('metrics_json')}->>'operationId' AND event.created_at > ${cutoff}
        AND target.deleted_at IS NULL AND NOT target.no_ai_usage))`
}

/** Append links to active assertions only. Neither a subject nor a lifecycle row is rewritten. */
export class AtomicUnitRelinkService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  async decisions(
    tenantId: string,
    kind?: ChatAtomicUnitAboutKind
  ): Promise<{ decisions: RelinkDecision[]; skippedRetracted: number }> {
    const { createChatAtomicUnitSubjectResolverDependencies, resolveChatAtomicUnitSubject } =
      await import('../prepared-work/PreparedAtomicUnitChatMaterializationPipelineService')
    const dependencies = createChatAtomicUnitSubjectResolverDependencies(this.db)
    const units = await collectRepositoryPages(after => readRelinkCandidatesPage(this.db, tenantId, kind, after))
    const decisions: RelinkDecision[] = []
    for (const unit of units.rows) {
      const text = `${JSON.stringify(unit.value_json)} ${unit.quote ?? ''}`
      const resolved = await resolveChatAtomicUnitSubject(dependencies, tenantId, unit.qualifier, {
        text,
        ...(unit.actor_id ? { userId: unit.actor_id } : {}),
      })
      const targets: string[] = []
      if (resolved.subject) {
        const target = await dependencies.resolveObjectRef(resolved.subject)
        if (target) targets.push(target.objectRefId)
        // The parked source owner is the authenticated speaker. Explicit own-family statements
        // retain this second attribution (a statement can name the speaker as somebody's husband or wife).
        if (statementNamesSpeaker(text, unit.actor_name)) targets.push(unit.subject_object_ref_id)
      }
      decisions.push({
        unitId: unit.id,
        kind: unit.qualifier.kind,
        name: unit.qualifier.name,
        targets: [...new Set(targets)],
        reason: targets.length ? 'resolved' : (resolved.limitation?.detail ?? 'unresolved'),
      })
    }
    const skipped = await countRetractedRelinkCandidates(this.db, tenantId)
    return { decisions, skippedRetracted: skipped.rows[0]?.count ?? 0 }
  }

  async relinkParked(
    tenantId: string,
    options: {
      kind?: ChatAtomicUnitAboutKind
      operationId?: string
      apply?: boolean
      objectId?: string
      approvedLinks?: readonly { unitId: string; objectRefId: string }[]
    } = {}
  ) {
    const report = await this.decisions(tenantId, options.kind)
    let inserted = 0
    const target =
      options.objectId && options.kind
        ? await findObjectRefId(this.db, tenantId, options.kind, options.objectId)
        : null
    const objectEligible = options.objectId
      ? report.decisions.filter((decision) => target && decision.targets.includes(target.id))
      : report.decisions
    const approvedLinks = options.approvedLinks
    const eligible = approvedLinks
      ? objectEligible.filter(decision => approvedLinks.some(link => link.unitId === decision.unitId))
      : objectEligible
    if (options.apply)
      for (const decision of eligible) {
        const result = await new AtomicUnitObjectLinkStore(this.db).link(
          decision.targets.filter(objectRefId => !approvedLinks || approvedLinks.some(link =>
            link.unitId === decision.unitId && link.objectRefId === objectRefId)).map((objectRefId) => ({
            tenantId,
            workspaceKey: TENANT_WORKSPACE_KEY,
            unitId: decision.unitId,
            objectRefId,
            role: 'about' as const,
          })),
          { origin: 'relink', operationId: options.operationId }
        )
        inserted += result.inserted
      }
    return { ...report, inserted }
  }

  async merge(
    tenantId: string,
    targetContactId: string,
    sourceContactIds: readonly string[],
    operationId: string
  ) {
    const rows = await collectRepositoryPages(after => readMergeRelinkTargetsPage(this.db, tenantId, targetContactId, sourceContactIds, after))
    const links = await new AtomicUnitObjectLinkStore(this.db).link(
      rows.rows.map((row) => ({
        tenantId,
        workspaceKey: TENANT_WORKSPACE_KEY,
        unitId: row.unit_id,
        objectRefId: row.target_id,
        role: 'about' as const,
      })),
      { origin: 'merge', operationId }
    )
    const parked = await this.relinkParked(tenantId, {
      kind: 'contact',
      objectId: targetContactId,
      operationId,
      apply: true,
    })
    return { inserted: links.inserted + parked.inserted, transferred: rows.rows.length }
  }

  async enqueue(tenantId: string, event: RelinkEvent) {
    const ref = await findVisibleObjectRefVersion(this.db, tenantId, event.kind, event.objectId)
    if (!ref) return null
    const { PreparedWorkLedgerService } = await import('../prepared-work/PreparedWorkLedgerService')
    const identity = event.operationId ?? ref.source_hash
    return new PreparedWorkLedgerService(this.db).ensure({
      tenantId,
      objectRefId: ref.id,
      lane: 'prepared.refresh',
      requirementKey: null,
      sourceHash: ref.source_hash,
      sourceVersion: Number(ref.source_version),
      processingRevision: ATOMIC_UNIT_RELINK_JOB_VERSION,
      jobVersion: ATOMIC_UNIT_RELINK_JOB_VERSION,
      idempotencyKey: `atomic-relink:${tenantId}:${event.kind}:${event.objectId}:${identity}`,
      priorityClass: 'p1',
      metrics: { ...event, operationId: event.operationId ?? randomUUID() },
    })
  }

  async executeClaimed(input: {
    tenantId: string
    preparedJobId: string
    workerId: string
    leaseGeneration: number
  }) {
    const { PreparedWorkLedgerService } = await import('../prepared-work/PreparedWorkLedgerService')
    const ledger = new PreparedWorkLedgerService(this.db)
    const job = await getRelinkClaimedJob(this.db, input, ATOMIC_UNIT_RELINK_JOB_VERSION)
    const event = job.metrics_json as unknown as RelinkEvent
    try {
      const result =
        event.sourceContactIds?.length && event.operationId
          ? await this.merge(
              input.tenantId,
              event.objectId,
              event.sourceContactIds,
              event.operationId
            )
          : await this.relinkParked(input.tenantId, {
              kind: event.kind,
              objectId: event.objectId,
              operationId: event.operationId,
              apply: true,
            })
      const metrics = { inserted: result.inserted }
      const completed = await ledger.complete({ ...input, metrics })
      if (!completed) throw new Error('ATOMIC_RELINK_LEASE_LOST')
      return {
        preparedJobId: input.preparedJobId,
        lane: 'prepared.refresh' as const,
        completed: true,
        nextPreparedJobId: null,
        metrics,
      }
    } catch (error) {
      await ledger.fail({
        ...input,
        cause: error,
        error: {
          code: 'ATOMIC_RELINK_FAILED',
          message: error instanceof Error ? error.message : String(error),
        },
      })
      throw error
    }
  }
}

/** Own pronouns or a possessive of the actual speaker's recorded name; never any spouse. */
function statementNamesSpeaker(text: string, actorName: string | null): boolean {
  const prose = text.replace(/[A-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[A-Z0-9.-]+\.[A-Z]{2,}/giu, '')
  if (/\b(?:ich|mein(?:e|en|em|er|es)?|my)\b/iu.test(prose)) return true
  if (!actorName) return false
  const names = [actorName.trim(), actorName.trim().split(/\s+/u)[0]].filter(Boolean)
  return names.some((name) => {
    const escaped = name.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')
    return new RegExp(
      `(?:^|[^\\p{L}])${escaped}(?:s|['’]s|['’])\\s+(?:Ehefrau|Ehemann|Frau|Mann|Papa|Vater|Mutter|wife|husband|father|mother)\\b`,
      'iu'
    ).test(text)
  })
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
