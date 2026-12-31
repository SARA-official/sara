// The last step before an answer is stored: no stand-in of the reference broker stays in it. Text the model writes without
// the reply tool passes no other resolver.
import type { ChatSourceOmission } from '../../../coreengine/types'
import { recordChatSourceOmission } from '../../../services/chat/chatSemanticMessages'
import { resolveModelChatLinks, type ModelReferenceScope, type ModelReferenceState } from '../../../toolbroker/ModelReferenceBroker'

/** Links lead to their record again. One that names nothing here keeps its words. */
export function storedLinks(content: string, store: ModelReferenceState, scope: ModelReferenceScope,
  omissions: ChatSourceOmission[] = []): string {
  return resolveModelChatLinks(content, store, scope, target => { omissions.push(recordChatSourceOmission('url', 'link_not_issued', target)) }).text
}
