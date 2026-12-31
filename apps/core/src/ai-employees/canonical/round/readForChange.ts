// SARA may change a record she has not opened in this turn. The server opens it for her, on the way of every other read
// of the chat: as the member who asks, in the broker session of the turn. The read leaves the usual handle and version
// in the reference store of the turn. A record this person may not see leaves nothing, so the change stays refused.
// SARA has not seen this read: whether the change is made is still decided by what the chat has shown her (writeVersions.ts).
import type { getDatabase } from '../../../config/database'
import { dispatchDirectRead } from '../sdk/sdkHost'
import { executeCanonicalAgentTool, type CanonicalAgentExecutorInput } from '../tools/executor'
import { INITIATIVE_STATUSES } from '../../../services/retrieval/InitiativeReadGatewayService'
import { getReferenceStore } from '../tools/executor/references'

const domains: Record<string, [domain: string, prefix: string]> = { contact: ['contact', 'person'], company: ['company', 'company'],
  task: ['task', 'task'], note: ['note', 'note'], initiative: ['initiative', 'initiative'] }

export async function readForChange(input: CanonicalAgentExecutorInput, db: ReturnType<typeof getDatabase>, signal: AbortSignal, kind: string, id: string): Promise<void> {
  if (!input.userId || !input.runtime?.runId) return
  // A note is only added to, and the caller has asked whether the chat has shown it. A record of a user-defined type
  // is changed on another way, which does not compare it with what the chat has shown.
  const domain = domains[kind]
  if (!domain) return
  const store = getReferenceStore(input), seen = store.seenVersions
  store.seenVersions = new Map(seen)
  try {
    await dispatchDirectRead(db, { ...input, toolName: 'workspace_read',
      payload: { domain: domain[0], read_mode: 'detail', answer_contract: 'fact', record_ref: `${domain[1]}:${id}`,
        // Without the states an archived project is not found, and it could not be taken back.
        ...(kind === 'initiative' ? { status: [...INITIATIVE_STATUSES] } : {}) } }, signal,
    request => executeCanonicalAgentTool(request, db))
  } finally { store.seenVersions = seen }
}
