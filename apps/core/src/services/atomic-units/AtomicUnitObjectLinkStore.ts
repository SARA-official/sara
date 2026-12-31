import { insertAtomicObjectLinks, readAtomicObjectLinksPage, readAtomicLinkedUnitsPage } from '../../db/repositories/atomicUnitObjectLinks'
import { type Kysely, type Transaction } from 'kysely'

import {
  getDatabase,
  type Database,
  type AtomicUnitObjectLinkOrigin,
  type AtomicUnitObjectLinkRole,
} from '../../config/database'

export type { AtomicUnitObjectLinkOrigin, AtomicUnitObjectLinkRole }

export interface AtomicUnitObjectLinkInput {
  tenantId: string
  workspaceKey: string
  unitId: string
  objectRefId?: string | null
  participantEmailNorm?: string | null
  role: AtomicUnitObjectLinkRole
}

export interface AtomicUnitObjectLinkRow {
  id: string
  tenant_id: string
  workspace_key: string
  unit_id: string
  object_ref_id: string | null
  participant_email_norm: string | null
  role: AtomicUnitObjectLinkRole
  origin: AtomicUnitObjectLinkOrigin
  operation_id: string | null
  created_at: Date
  object_active: boolean
}

interface LinkScope {
  tenantId: string
  workspaceKey: string
}

/** Additional immutable object assignments. Unit policy stays with the existing visibility rules. */
export class AtomicUnitObjectLinkStore {
  constructor(private readonly db: Kysely<Database> | Transaction<Database> = getDatabase()) {}

  async link(
    rows: readonly AtomicUnitObjectLinkInput[],
    options: { origin: AtomicUnitObjectLinkOrigin; operationId?: string | null }
  ): Promise<{ inserted: number; existing: number }> {
    if (rows.length === 0) return { inserted: 0, existing: 0 }
    const values = rows.map((row) => {
      const email = row.participantEmailNorm?.trim().toLowerCase() || null
      const objectId = row.objectRefId || null
      if ((objectId !== null) === (email !== null)) {
        throw new Error('Atomic Unit link requires exactly one target')
      }
      return {
        tenant_id: row.tenantId,
        workspace_key: row.workspaceKey,
        unit_id: row.unitId,
        object_ref_id: objectId,
        participant_email_norm: email,
        role: row.role,
        origin: options.origin,
        operation_id: options.operationId ?? null,
      }
    })
    const inserted = await insertAtomicObjectLinks(this.db, rows[0]!.tenantId, values)
    return { inserted: inserted.length, existing: rows.length - inserted.length }
  }

  async objectsForUnits(
    input: LinkScope & {
      unitIds: readonly string[]
      includeInactiveObjects?: boolean
      roles?: readonly AtomicUnitObjectLinkRole[]
      objectRefsOnly?: boolean
      rlsEnforced?: boolean
    }
  ): Promise<AtomicUnitObjectLinkRow[]> {
    if (input.unitIds.length === 0 || input.roles?.length === 0) return []
    const rows: AtomicUnitObjectLinkRow[] = []
    let after: string | null = null
    do {
      const page = await readAtomicObjectLinksPage(this.db, input, after)
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  }

  async unitsForObject(
    objectRefId: string,
    input: LinkScope & {
      roles?: readonly AtomicUnitObjectLinkRole[]
      cursor?: string | null
      limit?: number
    }
  ): Promise<{ links: AtomicUnitObjectLinkRow[]; unitIds: string[]; nextCursor: string | null }> {
    const limit = input.limit ?? 100
    if (!Number.isSafeInteger(limit) || limit < 1)
      throw new Error('Link page limit must be a positive integer')
    if (input.cursor && !/^[0-9a-f-]{36}$/iu.test(input.cursor))
      throw new Error('Invalid link cursor')
    const roles = input.roles
    if (roles?.length === 0) return { links: [], unitIds: [], nextCursor: null }
    const links: AtomicUnitObjectLinkRow[] = []
    let after: string | null = null
    do {
      const page = await readAtomicLinkedUnitsPage(this.db, objectRefId, input, Math.min(500, limit - links.length), after)
      links.push(...page.rows)
      after = page.next
    } while (after && links.length < limit)
    return {
      links,
      unitIds: [...new Set(links.map(link => link.unit_id))],
      nextCursor: after ? links[links.length - 1]!.id : null,
    }
  }
}
