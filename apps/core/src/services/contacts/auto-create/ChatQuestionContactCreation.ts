import { chatReadBundleTargetsGrounded, type ChatReadBundleIntent } from '../../../toolbroker/ChatReadBundle'
import { createForegroundContacts, type ForegroundContactRuntime } from './ForegroundContactCreation'
import { autoContactCreator } from './AutoContactCreator'

interface BoundQuestionRuntime extends ForegroundContactRuntime {
  input: {
    tenantId: string
    userId?: string | null
    agentId?: string | null
    turnId?: string | null
    threadId?: string | null
  }
  runId: string
}

/** Called only after the runtime re-read the exact turn, principal and Jev receipt under its claim.
 * Reuses the already parsed V2_FIELDS; neither person selection nor title parsing calls a model.
 */
export async function createQuestionContactsForGroundedBundle(
  intent: ChatReadBundleIntent | undefined,
  question: string,
  runtime: BoundQuestionRuntime
): Promise<boolean> {
  const grounded = chatReadBundleTargetsGrounded(intent, question)
  if (!grounded || !intent) return grounded
  const { input, runId } = runtime
  if (!input.userId || !input.turnId || !input.threadId) return grounded
  if (intent.explicit_contact_create) await createForegroundContacts(intent, question, runtime)
  for (const target of intent.targets) {
    if (target.kind !== 'person' || target.create_requested) continue
    const parts = target.name.trim().split(/\s+/u)
    // A title or email address is not a person's name; keep unresolved names with the reader.
    if (parts.length < 2 || /[@<>\r\n]/u.test(target.name)) continue
    const titles = [...(target.honorific_prefix ?? []), ...(target.post_nominals ?? [])]
    const mention = target.display_name ?? question
    if (!chatReadBundleTargetsGrounded({ purpose: 'person',
      targets: [{ kind: 'person', name: mention }] }, question)) continue
    if (titles.some(title => !chatReadBundleTargetsGrounded({ purpose: 'person',
      targets: [{ kind: 'topic', name: title }] }, mention))) continue
    try {
      await autoContactCreator.create({
        tenantId: input.tenantId, userId: input.userId, agentId: input.agentId ?? null,
        source: { kind: 'chat_question', id: input.turnId, turnId: input.turnId,
          threadId: input.threadId, runId, question },
        firstName: parts[0]!, lastName: parts.slice(1).join(' '),
        titleBefore: target.honorific_prefix?.join(' ') || null,
        titleAfter: target.post_nominals?.join(' ') || null,
      })
    } catch (error) {
      // A refused creation cannot weaken the existing read authorization or stop the answer.
      console.warn('[AutoContactCreator] Question contact was not persisted', {
        runId, turnId: input.turnId, error: error instanceof Error ? error.name : 'UnknownError',
      })
    }
  }
  return grounded
}
