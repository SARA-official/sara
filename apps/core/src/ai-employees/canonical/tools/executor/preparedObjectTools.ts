import {
  isEmailDerivedPreparedObjectType,
  ObjectContextPackService,
  PreparedObjectReadService,
  preparedObjectMailboxRefusal,
  preparedObjectMailboxRefusalLimitation,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
  type PreparedObjectMailboxRefusal,
} from '../../../../services/prepared-metadata'
import { notFoundError, type CanonicalAgentExecutorContext } from './shared'
import { policyDeniedError } from './errors'
import { calendarEventRef } from './references'

type PreparedObjectSelectorPayload = {
  object_ref_id?: string
  object_type?: string
  object_id?: string
}

type PreparedObjectToolOptions = {
  projection_key?: string
  include_questions?: boolean
  include_items?: boolean
  include_evidence?: boolean
  limit?: number
}

type ObjectContextPackToolPayload = {
  selector: PreparedObjectSelectorPayload
  recipe_key?: string
  runtime?: 'chat' | 'task' | 'prompt_1' | 'prompt_2' | 'ui' | 'search'
  field_keys?: string[]
  include_source_text?: boolean
  limit?: number
}

function normalizeSelector(selector: PreparedObjectSelectorPayload) {
  return {
    objectRefId: selector.object_ref_id ?? null,
    objectType: selector.object_type ?? null,
    objectId: selector.object_id ?? null,
  }
}

function normalizeOptions(options: PreparedObjectToolOptions) {
  return {
    projectionKey: options.projection_key ?? 'agent_context_v1',
    includeQuestions: options.include_questions ?? false,
    includeItems: options.include_items ?? false,
    includeEvidence: options.include_evidence ?? false,
    limit: options.limit ?? 20,
  }
}

function rewriteCalendarDetailToolCalls(
  input: CanonicalAgentExecutorContext['input'],
  value: unknown
): any {
  if (Array.isArray(value)) {
    return value.map((item) => rewriteCalendarDetailToolCalls(input, item))
  }

  if (!value || typeof value !== 'object') return value

  const object = value as Record<string, unknown>
  const rewritten: Record<string, unknown> = {}

  for (const [key, nested] of Object.entries(object)) {
    rewritten[key] = rewriteCalendarDetailToolCalls(input, nested)
  }

  if (
    rewritten.tool === 'calendar_event_lookup_one' &&
    rewritten.payload_preview &&
    typeof rewritten.payload_preview === 'object' &&
    !Array.isArray(rewritten.payload_preview)
  ) {
    const payload = rewritten.payload_preview as Record<string, unknown>
    const eventId =
      typeof payload.event_id === 'string'
        ? payload.event_id
        : typeof payload.object_id === 'string'
          ? payload.object_id
          : null

    if (eventId) {
      rewritten.payload_preview = {
        selector_type: 'event_ref',
        event_ref: calendarEventRef(input, eventId),
      }
    }
  }

  return rewritten
}

const PREPARED_OBJECT_TOOLS = new Set<string>([
  'known_item_lookup_one',
  'known_item_lookup_many',
  'known_item_bundle_read',
  'item_facts_read',
  'document_facts_read',
  'item_relationships_read',
])

/**
 * The refusal for a selector that explicitly names an email-derived object the run cannot read at
 * all, decided before any object statement: a run without an acting user is refused by policy, and
 * an acting user without an active mailbox gets a typed insufficient answer, never "not found".
 */
function explicitEmailSelectorRefusal(
  selector: PreparedObjectSelectorPayload,
  access: PreparedObjectMailboxAccess
): string | null {
  if (selector.object_ref_id || !isEmailDerivedPreparedObjectType(selector.object_type)) return null
  const refusal = preparedObjectMailboxRefusal(access)
  if (!refusal) return null
  if (refusal === 'no_acting_user') {
    return policyDeniedError(
      "Email-derived objects are read only from the acting user's own mailboxes, and this run has no acting user; nothing was read."
    )
  }
  return JSON.stringify(
    {
      status: 'insufficient',
      insufficient_reason: refusal,
      items: [],
      limitations: [preparedObjectMailboxRefusalLimitation(refusal)],
    },
    null,
    2
  )
}

/** A not-found answer that says when email-derived objects were outside the read entirely. */
function preparedObjectNotFound(message: string, refusal: PreparedObjectMailboxRefusal | null) {
  // Said with every miss, so it does not tell which one is a private event.
  const missing = `${message}. A private calendar event is only in the calendar, with its time.`
  return notFoundError(
    refusal ? `${missing} ${preparedObjectMailboxRefusalLimitation(refusal)}` : missing
  )
}

export async function executeCanonicalAgentPreparedObjectTool(
  ctx: CanonicalAgentExecutorContext
): Promise<string | null> {
  const { input, db, parsed } = ctx
  if (!PREPARED_OBJECT_TOOLS.has(input.toolName)) return null

  const service = new PreparedObjectReadService(db, true)
  const contextPackService = new ObjectContextPackService(db, service, true)
  // Every read below runs for the acting user: another user's email-derived object reads as missing.
  const mailboxAccess = await resolvePreparedObjectMailboxAccess(db, { use: 'reading',
    tenantId: input.tenantId,
    userId: input.userId,
  })
  const mailboxRefusal = preparedObjectMailboxRefusal(mailboxAccess)
  const singleSelector =
    parsed.data && typeof parsed.data === 'object' && 'selector' in parsed.data
      ? ((parsed.data as { selector: PreparedObjectSelectorPayload }).selector ?? null)
      : null
  if (singleSelector) {
    const refused = explicitEmailSelectorRefusal(singleSelector, mailboxAccess)
    if (refused) return refused
  }

  switch (input.toolName) {
    case 'known_item_lookup_one': {
      const payload = parsed.data as PreparedObjectToolOptions & {
        selector: PreparedObjectSelectorPayload
      }
      const object = await service.lookupOne(input.tenantId, normalizeSelector(payload.selector), {
        ...normalizeOptions(payload),
        mailboxAccess,
      })
      if (!object) return preparedObjectNotFound('Prepared object not found', mailboxRefusal)

      return JSON.stringify(
        {
          source_policy: {
            raw_source_inspected: false,
            raw_bodies_included: false,
            prompt_1_executed: false,
            prompt_2_executed: false,
          },
          prepared_object: rewriteCalendarDetailToolCalls(input, object),
        },
        null,
        2
      )
    }

    case 'known_item_lookup_many': {
      const payload = parsed.data as PreparedObjectToolOptions & {
        selectors: PreparedObjectSelectorPayload[]
      }
      const result = await service.lookupMany(
        input.tenantId,
        payload.selectors.map(normalizeSelector),
        { ...normalizeOptions(payload), mailboxAccess }
      )

      return JSON.stringify(
        {
          source_policy: {
            raw_source_inspected: false,
            raw_bodies_included: false,
            prompt_1_executed: false,
            prompt_2_executed: false,
          },
          ...rewriteCalendarDetailToolCalls(input, result),
        },
        null,
        2
      )
    }

    case 'known_item_bundle_read': {
      const payload = parsed.data as PreparedObjectToolOptions & {
        selectors: PreparedObjectSelectorPayload[]
      }
      const bundle = await service.contextBundle(
        input.tenantId,
        payload.selectors.map(normalizeSelector),
        {
          projectionKey: payload.projection_key ?? 'agent_context_v1',
          includeQuestions: payload.include_questions ?? true,
          includeItems: payload.include_items ?? true,
          includeEvidence: payload.include_evidence ?? false,
          limit: payload.limit ?? 10,
          mailboxAccess,
        }
      )

      return JSON.stringify(
        {
          source_policy: {
            raw_source_inspected: false,
            raw_bodies_included: false,
            prompt_1_executed: false,
            prompt_2_executed: false,
          },
          ...rewriteCalendarDetailToolCalls(input, bundle),
        },
        null,
        2
      )
    }

    case 'item_facts_read': {
      const payload = parsed.data as ObjectContextPackToolPayload
      const selector = normalizeSelector(payload.selector)
      if (!selector.objectRefId) {
        const object = await service.lookupOne(input.tenantId, selector, {
          limit: 1,
          mailboxAccess,
        })
        selector.objectRefId = object?.object_ref.id ?? null
      }
      if (!selector.objectRefId) {
        return preparedObjectNotFound('Prepared object not found', mailboxRefusal)
      }

      const pack = await contextPackService.getContextPack(input.tenantId, {
        objectRefId: selector.objectRefId,
        recipeKey: payload.recipe_key ?? 'object_overview_pack',
        runtime: payload.runtime ?? 'chat',
        fieldKeys: payload.field_keys ?? [],
        includeSourceText: payload.include_source_text ?? false,
        limit: payload.limit ?? 20,
        mailboxAccess,
      })
      if (!pack) return preparedObjectNotFound('Object context pack not found', mailboxRefusal)

      return JSON.stringify({ context_pack: rewriteCalendarDetailToolCalls(input, pack) }, null, 2)
    }

    case 'document_facts_read': {
      const payload = parsed.data as ObjectContextPackToolPayload
      const selector = normalizeSelector(payload.selector)
      if (!selector.objectRefId) {
        const object = await service.lookupOne(input.tenantId, selector, {
          limit: 1,
          mailboxAccess,
        })
        selector.objectRefId = object?.object_ref.id ?? null
      }
      if (!selector.objectRefId) {
        return preparedObjectNotFound('Prepared object not found', mailboxRefusal)
      }

      const pack = await contextPackService.getContextPack(input.tenantId, {
        objectRefId: selector.objectRefId,
        recipeKey: payload.recipe_key ?? 'document_exact_answer_pack',
        runtime: payload.runtime ?? 'chat',
        fieldKeys: payload.field_keys ?? [],
        includeSourceText: payload.include_source_text ?? false,
        limit: payload.limit ?? 20,
        mailboxAccess,
      })
      if (!pack) return preparedObjectNotFound('Document context pack not found', mailboxRefusal)

      return JSON.stringify({ context_pack: rewriteCalendarDetailToolCalls(input, pack) }, null, 2)
    }

    case 'item_relationships_read': {
      const payload = parsed.data as ObjectContextPackToolPayload
      const selector = normalizeSelector(payload.selector)
      const graph = await contextPackService.getRelationshipGraph(
        input.tenantId,
        selector,
        payload.limit ?? 50,
        mailboxAccess
      )
      if (!graph) {
        return preparedObjectNotFound('Relationship context graph not found', mailboxRefusal)
      }

      return JSON.stringify({ relationship_graph: graph }, null, 2)
    }

    default:
      return null
  }
}
