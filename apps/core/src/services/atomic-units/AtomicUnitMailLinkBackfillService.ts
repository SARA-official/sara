import { readMailBackfillLinksPage } from '../../db/repositories/atomicUnitMailBackfill'
import { readMailBackfillUnitsPage } from '../../db/repositories/atomicUnitMailBackfill'
import { type Kysely } from 'kysely'

import { getDatabase, type Database } from '../../config/database'
import {
  KyselyEmailAtomicUnitLinkPlanLoader,
  type LoadEmailAtomicUnitLinkPlanInput,
} from '../prepared-work/KyselyEmailAtomicUnitLinkPlanLoader'
import type { ObjectRef } from './AtomicUnitTypes'
import { listAtomicLabelDefinitions } from './AtomicLabelRegistry'
import {
  AtomicUnitObjectLinkStore,
  type AtomicUnitObjectLinkInput,
  type AtomicUnitObjectLinkRole,
} from './AtomicUnitObjectLinkStore'

const WINFRED_TENANT = 'c830922a-2cb2-41da-ab54-719f8d09bc07'
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu

export function assertMailLinkBackfillTenant(tenantId: string): void {
  if (!UUID.test(tenantId)) throw new Error('--tenant UUID is required')
  if (tenantId.toLowerCase() === WINFRED_TENANT) throw new Error('WINFRED_TENANT_DENIED')
}

export interface MailUnit {
  unit_id: string
  workspace_key: string
  subject_object_ref_id: string | null
  subject_address_norm: string | null
  evidence_objects: ObjectRef[]
  eligible: boolean
}

export interface AtomicUnitMailLinkBackfillDecision {
  unitId: string
  reason: 'planned' | 'already_linked' | 'excluded' | 'inactive_or_invisible' | 'source_unavailable'
  links: readonly {
    role: AtomicUnitObjectLinkRole
    objectRefId: string | null
    participantEmailNorm: string | null
    exists: boolean
  }[]
}

interface BackfillPorts {
  plan(input: LoadEmailAtomicUnitLinkPlanInput): Promise<AtomicUnitObjectLinkInput[]>
  link: AtomicUnitObjectLinkStore['link']
}

/** Link existing assertions only. Dry-run performs reads only and has no model/provider path. */
export class AtomicUnitMailLinkBackfillService {
  private readonly ports: BackfillPorts
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    ports?: BackfillPorts
  ) {
    const loader = new KyselyEmailAtomicUnitLinkPlanLoader(db)
    const store = new AtomicUnitObjectLinkStore(db)
    this.ports = ports ?? {
      plan: (input) => loader.plan(input),
      link: (rows, options) => store.link(rows, options),
    }
  }

  async run(
    tenantId: string,
    options: { apply?: boolean; excludeUnitIds?: readonly string[] } = {}
  ) {
    assertMailLinkBackfillTenant(tenantId)
    if (options.excludeUnitIds?.some((id) => !UUID.test(id)))
      throw new Error('Invalid excluded unit UUID')
    const excluded = new Set(options.excludeUnitIds ?? [])
    const historicalLabels = listAtomicLabelDefinitions().filter(
      (definition) =>
        definition.authority_policy_id === 'email-semantic-v1' &&
        definition.cardinality.kind === 'historical_event'
    )
    // Group by unit before planning: multiple spans or mails never duplicate a decision. No LIMIT.
    // Attachment evidence points at asset_version; its canonical derivation retains email_attachment.
    const units = (
      await collectRepositoryPages(after => readMailBackfillUnitsPage(this.db, tenantId, historicalLabels, after))
    ).rows
    const decisions: AtomicUnitMailLinkBackfillDecision[] = []
    const countsByRole: Partial<Record<AtomicUnitObjectLinkRole, number>> = {}
    const missingByRole: Partial<Record<AtomicUnitObjectLinkRole, number>> = {}
    let inserted = 0
    let existing = 0
    for (const unit of units) {
      if (excluded.has(unit.unit_id) || !unit.eligible) {
        decisions.push({
          unitId: unit.unit_id,
          reason: excluded.has(unit.unit_id) ? 'excluded' : 'inactive_or_invisible',
          links: [],
        })
        continue
      }
      let rows: AtomicUnitObjectLinkInput[]
      try {
        rows = await this.ports.plan({
          tenantId,
          workspaceKey: unit.workspace_key,
          unitId: unit.unit_id,
          evidenceObjects: unit.evidence_objects,
          subjectObjectRefId: unit.subject_object_ref_id,
          subjectAddressNorm: unit.subject_address_norm,
        })
      } catch (error) {
        if (
          !(error instanceof Error) ||
          error.message !== 'EMAIL_ATOMIC_UNIT_LINK_SOURCE_UNAVAILABLE'
        )
          throw error
        decisions.push({ unitId: unit.unit_id, reason: 'source_unavailable', links: [] })
        continue
      }
      const stored = (
        await collectRepositoryPages(after => readMailBackfillLinksPage(this.db, tenantId, unit, after))
      ).rows
      const keys = new Set(
        stored.map((row) => linkKey(row.role, row.object_ref_id, row.participant_email_norm))
      )
      const links = rows.map((row) => {
        const exists = keys.has(
          linkKey(row.role, row.objectRefId ?? null, row.participantEmailNorm ?? null)
        )
        countsByRole[row.role] = (countsByRole[row.role] ?? 0) + 1
        if (!exists) missingByRole[row.role] = (missingByRole[row.role] ?? 0) + 1
        else existing += 1
        return {
          role: row.role,
          objectRefId: row.objectRefId ?? null,
          participantEmailNorm: row.participantEmailNorm ?? null,
          exists,
        }
      })
      decisions.push({
        unitId: unit.unit_id,
        reason: links.every((link) => link.exists) ? 'already_linked' : 'planned',
        links,
      })
      if (options.apply) inserted += (await this.ports.link(rows, { origin: 'backfill' })).inserted
    }
    return {
      mode: options.apply ? ('apply' as const) : ('dry-run' as const),
      units: decisions.length,
      decisions,
      countsByRole,
      missingByRole,
      existing,
      inserted,
    }
  }
}

function linkKey(role: string, ref: string | null, address: string | null) {
  return `${role}:${ref ? `ref:${ref}` : `address:${address?.trim().toLowerCase()}`}`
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
