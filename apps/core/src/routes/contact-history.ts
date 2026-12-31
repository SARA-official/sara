import type { FastifyInstance } from 'fastify'
import { z } from 'zod'
import { sql } from 'kysely'
import { getDatabase } from '../config/database'
import { getRequestActorContext } from '../middleware/request-context'
import { requireContactWriter } from '../services/contacts/identity/access'
import { ContactChannelWriter } from '../services/contacts/channels/writer'
import { TenantAccessService } from '../services/TenantAccessService'
import { auditLogService } from '../services/logging/AuditLogService'
import { resolveMutationContext } from '../services/logging/types'
import { preparedObjectRegistrationService } from '../services/prepared-metadata'
import { getKnowledgeJobService } from '../services/KnowledgeJobService'
import { requireAuth } from '../middleware/auth'
import { resolveAuthorizedContactScope, ContactScopeError } from '../services/contacts/read/scope/AuthorizedContactScope'
import {
  ContactHistoryReadService,
  HistoryCursorError,
  readContactEnrichmentUndoState,
} from '../services/contacts/provenance/ContactHistoryReadService'

class EnrichmentUndoConflict extends Error {}
const undoParamsSchema = z.strictObject({id: z.string().uuid(), historyId: z.string().uuid()})

const paramsSchema = z.strictObject({ id: z.string().uuid() })
const querySchema = z.strictObject({
  limit: z.coerce.number().int().min(1).max(100).optional(),
  cursor: z.string().min(1).max(512).optional(),
})

export async function contactHistoryRoutes(server: FastifyInstance): Promise<void> {
  const reader = new ContactHistoryReadService()
  server.get('/:id/history', { preHandler: [requireAuth] }, async (request, reply) => {
    const params = paramsSchema.safeParse(request.params)
    const query = querySchema.safeParse(request.query)
    if (!params.success || !query.success) return reply.code(400).send({ error: 'invalid_query' })
    if (!request.tenantId || !request.user?.id)
      return reply.code(401).send({ error: 'unauthorized' })
    try {
      return await reader.read(request, params.data.id, query.data)
    } catch (error) {
      if (error instanceof ContactScopeError)
        return reply
          .code(error.code === 'not_found' ? 404 : error.code === 'unauthorized' ? 401 : 403)
          .send({ error: error.code })
      if (error instanceof HistoryCursorError) return reply.code(400).send({ error: error.message })
      request.log.error({ error }, 'Contact history read failed')
      return reply.code(500).send({ error: 'history_unavailable' })
    }
  })
  server.post('/:id/history/:historyId/undo', {preHandler: [requireAuth, requireContactWriter]}, async (request, reply) => {
    const params = undoParamsSchema.safeParse(request.params)
    if (!params.success || request.body !== undefined && request.body !== null)
      return reply.code(400).send({error: 'invalid_request'})
    if (!request.tenantId || !request.user?.id) return reply.code(401).send({error: 'unauthorized'})
    const tenantId = request.tenantId
    const principalId = request.user.id
    const contactId = params.data.id
    const historyId = params.data.historyId
    try {
      const result = await getDatabase().transaction().setIsolationLevel('serializable').execute(async trx => {
        const person = (await sql<Record<string, unknown> & {contacts: Record<string, unknown>; record_version: number}>`
          SELECT p.* FROM contact p WHERE p.tenant_id=${tenantId}::uuid AND p.id=${contactId}::uuid
          FOR UPDATE OF p`.execute(trx)).rows[0]
        if (!person) throw new ContactScopeError('not_found')
        const scope = await resolveAuthorizedContactScope(trx, request, contactId)
        if (scope.tenantId !== tenantId || scope.principalId !== principalId) throw new ContactScopeError('forbidden')
        const access = await new TenantAccessService({db: trx as never}).resolveTenantContextFresh({
          userId: principalId, requestedTenantId: tenantId,
        })
        if (access.tenantId !== tenantId || !['admin', 'user'].includes(access.tenantRole ?? ''))
          throw new ContactScopeError('forbidden')
        const state = await readContactEnrichmentUndoState(trx, tenantId, contactId, historyId)
        if (!state) throw new ContactScopeError('not_found')
        const response = {contactId, undoneField: state.metadata.field, historyId}
        if (state.alreadyUndone) return {...response, status: 'already_undone' as const}
        if (!state.available) throw new EnrichmentUndoConflict()
        const target = state.metadata.target
        const revisions: Parameters<typeof auditLogService.logMutation>[2]['revisions'] = []
        const actor = {...getRequestActorContext(request), actorType: 'user' as const, actorId: principalId,
          source: 'sara.contact_mail_enrichment.undo'}
        const channels = new ContactChannelWriter(trx)
        const channelContext = {tenantId, principalId, actor,
          observationOrigin: {sourceRef: `sara:contact_enrichment_undo:${historyId}`,
            authority: 'unknown' as const, confirmation: 'unknown' as const}}
        if (target.kind === 'phone') {
          await channels.endChannel(channelContext, contactId, target.id!, person.record_version)
        } else if (target.kind === 'address') {
          await channels.endAddress(channelContext, contactId, target.id!, person.record_version)
        } else if (target.kind === 'formality') {
          await sql`UPDATE contact SET formality=${target.before as string | null}, updated_at=now()
            WHERE tenant_id=${tenantId}::uuid AND id=${contactId}::uuid`.execute(trx)
        } else if (target.kind === 'company_role' || target.kind === 'company') {
          const before = await trx.selectFrom('contact_company').selectAll().where('tenant_id', '=', tenantId)
            .where('contact_id', '=', contactId).where('id', '=', target.id!).forUpdate().executeTakeFirstOrThrow()
          const after = await trx.updateTable('contact_company').set(target.kind === 'company_role'
            ? {role_title: target.before as string | null, updated_at: new Date()}
            : {is_current: false, is_primary: false, ended_at: new Date(), updated_at: new Date()})
            .where('tenant_id', '=', tenantId).where('contact_id', '=', contactId).where('id', '=', target.id!)
            .returningAll().executeTakeFirstOrThrow()
          revisions.push({tableName: 'contact_company', recordPk: target.id!, op: 'U', before, after})
          await sql`UPDATE contact SET updated_at=now() WHERE tenant_id=${tenantId}::uuid AND id=${contactId}::uuid`.execute(trx)
        }
        // Recreate only the previous unknown values through the existing lifecycle. Old edges stay ended history.
        for (const placeholder of state.metadata.placeholders ?? []) {
          const previous = placeholder.before
          const version = await trx.selectFrom('contact').select('record_version').where('tenant_id', '=', tenantId)
            .where('id', '=', contactId).executeTakeFirstOrThrow()
          if (target.kind === 'phone') await channels.addChannel(channelContext, contactId, {
            type: 'phone', value_raw: previous.value_raw as string, label: previous.label as string | null,
            primary: previous.is_primary as boolean, verified: previous.verified as boolean | null,
            ambiguous: previous.ambiguous as boolean, expected_version: version.record_version,
          })
          else await channels.addAddress(channelContext, contactId, {
            value_raw: previous.value_raw as string, label: previous.label as string | null,
            primary: previous.is_primary as boolean, line_1: previous.line_1 as string | null,
            line_2: previous.line_2 as string | null, locality: previous.locality as string | null,
            region: previous.region as string | null, postal_code: previous.postal_code as string | null,
            country_code: previous.country_code as string | null, expected_version: version.record_version,
          })
        }
        // Restore only the JSON keys this field's canonical writer changed; preserve all others.
        if (Object.keys(state.metadata.mirror).length) {
          const current = await trx.selectFrom('contact').select('contacts').where('tenant_id', '=', tenantId)
            .where('id', '=', contactId).executeTakeFirstOrThrow()
          const restored = {...current.contacts}
          for (const [key, change] of Object.entries(state.metadata.mirror)) {
            if (change.beforePresent) restored[key] = change.before
            else delete restored[key]
          }
          await sql`UPDATE contact SET contacts=${JSON.stringify(restored)}::jsonb, updated_at=now()
            WHERE tenant_id=${tenantId}::uuid AND id=${contactId}::uuid`.execute(trx)
        }
        const after = await trx.selectFrom('contact').selectAll().where('tenant_id', '=', tenantId)
          .where('id', '=', contactId).executeTakeFirstOrThrow()
        await auditLogService.logMutation(trx, resolveMutationContext(tenantId, actor), {
          action: 'restore', entityType: 'contact', entityId: contactId,
          revisions: [...revisions, {tableName: 'contact', recordPk: contactId, op: 'U', before: person,
            after: {...after, contact_mail_enrichment_undo: {historyId, field: state.metadata.field}}}],
        })
        return {...response, status: 'undone' as const}
      })
      if (result.status === 'undone') {
        await preparedObjectRegistrationService.registerContactById(tenantId, contactId)
          .catch(error => request.log.error({error}, 'Contact Undo metadata refresh failed'))
        void getKnowledgeJobService().enqueueEntityRefresh({tenantId, entityType: 'contact', entityId: contactId,
          source: 'contact_service.mail_enrichment_undo'})
          .catch(error => request.log.error({error}, 'Contact Undo knowledge refresh failed'))
      }
      return result
    } catch (error) {
      if (error instanceof ContactScopeError) return reply.code(error.code === 'not_found' ? 404 :
        error.code === 'unauthorized' ? 401 : 403).send({error: error.code})
      if (error instanceof EnrichmentUndoConflict || (error as {code?: string})?.code === '40001')
        return reply.code(409).send({error: {code: 'enrichment_undo_conflict',
          message: 'This field changed after SARA filled it; your changes were preserved'}})
      request.log.error({error}, 'Contact enrichment Undo failed')
      return reply.code(500).send({error: 'undo_unavailable'})
    }
  })
}
