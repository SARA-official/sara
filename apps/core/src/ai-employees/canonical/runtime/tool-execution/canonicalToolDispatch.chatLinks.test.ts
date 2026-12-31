import { describe, expect, it, vi } from 'vitest'
import type { ModelReferenceScope, ModelReferenceState } from '../../../../toolbroker/ModelReferenceBroker'
import { restoreCanonicalAgentModelCall } from './canonicalToolDispatch'

// Keep calendar I/O outside these ingress tests.
vi.mock('../../../../services/CalDavClient', () => ({
  CalDavClient: class {},
  CalDavError: class extends Error {},
}))
vi.mock('../../../../services/CalDavCalendarSync', () => ({ CalDavCalendarSync: class {} }))

const scope: ModelReferenceScope = {
  tenantId: 'owner-tenant',
  actorId: 'owner',
  sessionId: 'session',
  runId: 'run',
  turnId: 'turn',
}
const threadId = 'c5a1a206-8130-4b61-89ef-c84e6ce0b219'
const messageId = '7305786d-7251-4adf-9cad-f9ea70dec283'
const brokerLink = '[Hintergrundnachricht](/chat?conversation=broker_reference_1&message=broker_reference_2)'

function issuedReferences(): NonNullable<ModelReferenceState['modelReferences']> {
  return new Map([
    ['broker_reference_1', { ...scope, handle: 'broker_reference_1', value: threadId }],
    ['broker_reference_2', { ...scope, handle: 'broker_reference_2', value: messageId }],
  ])
}

function restoreReply(content: string, store: ModelReferenceState | null, fields: Record<string, unknown> = {}) {
  return restoreCanonicalAgentModelCall({
    id: 'tool-call',
    name: 'chat_message_create',
    arguments: { content, ...fields },
  }, store, scope)
}

describe('chat links in canonical reply tool arguments', () => {
  it('passes the issued thread and message IDs to the writer with the original label and text', () => {
    const details = 'Details stay as authored.'
    const call = restoreReply(`Die Quelle ist ${brokerLink}.\n\nDanke.`, { modelReferences: issuedReferences() }, { details })
    expect(call.validationError).toBeUndefined()
    expect(call.arguments).toEqual({
      content: `Die Quelle ist [Hintergrundnachricht](/chat?conversation=${threadId}&message=${messageId}).\n\nDanke.`,
      details,
    })
  })

  it('keeps the original label as plain text if a target was not issued', () => {
    const refs = issuedReferences()
    refs.delete('broker_reference_2')
    const call = restoreReply(`Die Quelle ist ${brokerLink}.\n\nDanke.`, { modelReferences: refs })
    expect(call.validationError).toBeUndefined()
    expect(call.arguments.content).toBe(`Die Quelle ist Hintergrundnachricht.\n\nDanke.`)
  })

  it('keeps the original label when there is no store', () => {
    const link = brokerLink.replace('Hintergrundnachricht', 'background message')
    const call = restoreReply(`The source is ${link} for your review.`, null)
    expect(call.validationError).toBeUndefined()
    expect(call.arguments.content).toBe(`The source is background message for your review.`)
  })

  it('leaves content without a broker reference unchanged', () => {
    const content = `The [background message](/chat?conversation=${threadId}&message=${messageId}) is ready.\n\nDone.`
    const call = restoreReply(content, {})
    expect(call.validationError).toBeUndefined()
    expect(call.arguments.content).toBe(content)
  })

  it('treats a link issued to another tenant as unresolvable', () => {
    const refs = issuedReferences()
    const binding = refs.get('broker_reference_2')!
    refs.set(binding.handle, { ...binding, tenantId: 'another-tenant' })
    const call = restoreReply(brokerLink, { modelReferences: refs })
    expect(call.validationError).toBeUndefined()
    expect(call.arguments.content).toBe(`Hintergrundnachricht`)
  })

  it('omits an unissued broker reference in reply text and reports the omission', () => {
    const call = restoreReply(`Die Quelle ist ${brokerLink}. Unbekannte Kennung (broker_reference_3).`,
      { modelReferences: issuedReferences() })
    expect(call.validationError).toBeUndefined()
    expect(call.arguments.content).toBe(
      `Die Quelle ist [Hintergrundnachricht](/chat?conversation=${threadId}&message=${messageId}). Unbekannte Kennung ().`,
    )
  })

  it('still rejects unissued broker references in other tool arguments', () => {
    const call = restoreReply(brokerLink, { modelReferences: issuedReferences() }, { details: 'Reference broker_reference_3' })
    expect(call.validationError?.code).toBe('CAPABILITY_NOT_LOADED_OR_AUTHORIZED')
    // The tool itself is offered: name the stale reference, not a missing capability.
    expect(call.validationError?.message).toContain('This is about the reference, not about the action')
    expect(call.validationError?.message).toContain('chat_message_create is offered in this run')
  })
})
