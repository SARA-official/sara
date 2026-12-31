import type { FastifyRequest } from 'fastify'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../../config/database'
import { getRequestActorContext } from '../../../middleware/request-context'
import type {
  CoreEngineCommand,
  CoreEngineRequestContext,
  CoreEngineResult,
} from '../../../coreengine'
import { ContactRelationError } from './ContactRelationWriteService'
import { canWriteRelations } from './ContactRelationshipsReadService'

/**
 * A contact's participation in an initiative, edited from the contact page (C060).
 *
 * The initiative owns its stakeholders, so nothing here writes `initiative_stakeholder` directly:
 * every change goes through the initiative's own intent registry
 * (`initiative.stakeholder.upsert` / `initiative.stakeholder.remove`), executed by CoreEngine with
 * its policy gate, journal and system actions.
 *
 * Why not the existing owner endpoint: `POST /api/initiatives/:id/stakeholders` carries the intent
 * `initiative.stakeholders.set`, which deletes every stakeholder of the initiative and re-inserts
 * the list it was sent. Editing one participant through it means reading the list, changing one
 * entry and writing all of them back — and the table carries neither a row version nor a lock the
 * caller can take, so a second editor's change between the read and the write is silently dropped.
 * The two contact-scoped intents touch exactly the one (initiative, person) row under a lock on
 * the parent initiative, so another stakeholder can never be lost.
 */

export interface ContactInitiativeParticipation {
  initiative_id: string
  person_id: string
  agent_id: null
  initiative_name: string
  role: string | null
  influence: number | null
  note: string | null
  is_current: boolean
}

export interface ParticipationInput {
  role?: string | null
  influence?: number | null
  note?: string | null
}

type Execute = (
  command: CoreEngineCommand,
  context: CoreEngineRequestContext
) => Promise<CoreEngineResult>

export class ContactInitiativeParticipationService {
  constructor(
    private readonly db: Kysely<Database> = getDatabase(),
    /**
     * Imported on first use, not at module load: the contact routes must not pull the whole
     * engine in just by importing this file.
     */
    private readonly execute: Execute = async (command, context) => {
      const { coreEngine } = await import('../../../coreengine')
      return coreEngine.execute(command, context)
    }
  ) {}

  private writer(request: FastifyRequest) {
    const tenantId = request.tenantId
    const userId = request.user?.id
    if (!tenantId || !userId) throw new ContactRelationError('unauthorized')
    if (!canWriteRelations(request)) throw new ContactRelationError('forbidden')
    return { tenantId, userId }
  }

  /**
   * A trashed contact is read-only and a merged one is history; an initiative of another tenant
   * does not exist for this caller. An archived initiative still accepts an edit or a removal —
   * only joining one is refused, so a past participation can still be corrected.
   */
  private async assertScope(
    tenantId: string,
    contactId: string,
    initiativeId: string,
    joining: boolean
  ): Promise<{ name: string; archived: boolean }> {
    const contact = (
      await sql<{ id: string; deleted_at: Date | null; merged: boolean }>`select p.id, p.deleted_at,
        exists (select 1 from public.contact_merge_redirect r
          where r.tenant_id = p.tenant_id and r.source_id = p.id) as merged
        from public.contact p
        where p.tenant_id = ${tenantId}::uuid and p.id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!contact) throw new ContactRelationError('not_found', 'Contact not found')
    if (contact.deleted_at)
      throw new ContactRelationError('contact_in_trash', 'The contact is in Trash')
    if (contact.merged)
      throw new ContactRelationError(
        'not_found',
        'The contact was merged; its participation lives on the contact it was merged into'
      )
    const initiative = (
      await sql<{ name: string; archived_at: Date | null }>`select name, archived_at
        from public.initiative
        where tenant_id = ${tenantId}::uuid and id = ${initiativeId}::uuid`.execute(this.db)
    ).rows[0]
    if (!initiative) throw new ContactRelationError('not_found', 'Initiative not found')
    if (joining && initiative.archived_at)
      throw new ContactRelationError('initiative_archived', 'The initiative is archived')
    return { name: initiative.name, archived: initiative.archived_at !== null }
  }

  private async run(
    request: FastifyRequest,
    tenantId: string,
    userId: string,
    intent: Record<string, unknown>
  ): Promise<CoreEngineResult> {
    const actorContext = getRequestActorContext(request, 'api')
    const result = await this.execute(
      {
        source: 'ui',
        lane: 'execution',
        tenant_id: tenantId,
        actor: { type: 'user', id: userId },
        raw_intent: intent,
      },
      {
        traceId: actorContext.traceId,
        authenticatedTenantId: tenantId,
        actorContext,
      }
    )
    if (result.execution.status === 'error') {
      const first = result.errors[0]
      const code = String(first?.code ?? '')
      if (code === 'NOT_FOUND')
        throw new ContactRelationError('not_found', first?.message ?? 'Not found')
      if (code === 'VALIDATION_ERROR')
        throw new ContactRelationError('invalid_request', first?.message ?? 'Invalid request')
      throw new ContactRelationError(
        'invalid_request',
        first?.message ?? 'The initiative refused the change'
      )
    }
    return result
  }

  /**
   * Adds this contact to an initiative, or changes the role, influence and note it is in it with.
   * `refuseExisting` keeps the legacy join route's meaning: joining something the contact is
   * already part of is a conflict, not a silent overwrite of what is recorded there.
   */
  async upsert(
    request: FastifyRequest,
    contactId: string,
    initiativeId: string,
    input: ParticipationInput,
    options: { refuseExisting?: boolean } = {}
  ): Promise<ContactInitiativeParticipation> {
    const { tenantId, userId } = this.writer(request)
    const existing = await this.read(tenantId, contactId, initiativeId)
    if (existing && options.refuseExisting)
      throw new ContactRelationError(
        'already_linked',
        'This contact already takes part in that initiative'
      )
    const initiative = await this.assertScope(tenantId, contactId, initiativeId, existing === null)
    await this.run(request, tenantId, userId, {
      intent: 'initiative.stakeholder.upsert',
      payload: {
        initiative_id: initiativeId,
        person_id: contactId,
        role: input.role ?? null,
        influence: input.influence ?? null,
        note: input.note ?? null,
      },
    })
    const stored = await this.read(tenantId, contactId, initiativeId)
    if (!stored) throw new ContactRelationError('not_found', 'The participation was not stored')
    return { ...stored, initiative_name: initiative.name, is_current: !initiative.archived }
  }

  /** Removes only this contact from the initiative; every other stakeholder stays untouched. */
  async remove(request: FastifyRequest, contactId: string, initiativeId: string): Promise<void> {
    const { tenantId, userId } = this.writer(request)
    await this.assertScope(tenantId, contactId, initiativeId, false)
    if (!(await this.read(tenantId, contactId, initiativeId)))
      throw new ContactRelationError('not_found', 'Initiative participation not found')
    await this.run(request, tenantId, userId, {
      intent: 'initiative.stakeholder.remove',
      payload: { initiative_id: initiativeId, person_id: contactId },
    })
  }

  private async read(
    tenantId: string,
    contactId: string,
    initiativeId: string
  ): Promise<Omit<ContactInitiativeParticipation, 'initiative_name' | 'is_current'> | null> {
    const row = (
      await sql<{
        role: string | null
        influence: number | null
        note: string | null
      }>`select s.role, s.influence, s.note
        from public.initiative_stakeholder s
        join public.initiative i on i.id = s.initiative_id and i.tenant_id = ${tenantId}::uuid
        where s.initiative_id = ${initiativeId}::uuid
          and s.person_id = ${contactId}::uuid`.execute(this.db)
    ).rows[0]
    if (!row) return null
    return {
      initiative_id: initiativeId,
      person_id: contactId,
      agent_id: null,
      role: row.role,
      influence: row.influence,
      note: row.note,
    }
  }
}

let shared: ContactInitiativeParticipationService | null = null

export function getContactInitiativeParticipationService(): ContactInitiativeParticipationService {
  shared ??= new ContactInitiativeParticipationService()
  return shared
}
