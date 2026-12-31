import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { createMicrosoftGraphClient } from '../../../MicrosoftEmailService'
import { OperationError } from '../../../../utils/errors'

interface Input {
  accessToken: string
  sourceObjectId: string
  targetContainerId: string
  targetFolderRole: string | null
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { sourceObjectId?: string; params?: Record<string, unknown> }) => Promise<void>
}

/** A stored command moves the message and records the new Graph ID before any further read. */
export async function applyMicrosoftMoveAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
  const client = createMicrosoftGraphClient(input.accessToken)
  const request = (path: string) => client.api(path).header('Prefer', 'IdType="ImmutableId"')
  const messagePath = (id: string) => `/me/messages/${encodeURIComponent(id)}`
  const read = async (id: string, immutable = true) => {
    const resource = immutable ? request(messagePath(id)) : client.api(messagePath(id))
    const row = await resource.select('id,isRead,parentFolderId,categories').get()
    if (typeof row.id !== 'string' || typeof row.parentFolderId !== 'string')
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return row as { id: string; parentFolderId: string; isRead?: boolean; categories?: string[] }
  }
  const destination = input.targetContainerId
  if (!destination) throw new OperationError('The stored destination folder is missing.', 'MAIL_ACTION_UNAVAILABLE', 409)
  const before = await read(typeof input.params.graph_immutable_id === 'string'
    ? input.params.graph_immutable_id : input.sourceObjectId)
  const observedBeforeAt = new Date().toISOString()
  let params: Record<string, unknown> = { ...input.params, target_folder: destination, graph_immutable_id: before.id }
  await input.checkpoint({ params })
  let currentId = before.id
  const noOp = before.parentFolderId === destination
  if (!noOp) {
    await guardedWrite()
    // The durable command owns retries; an SDK retry must not repeat an ambiguous move.
    const moved = await request(`${messagePath(currentId)}/move`)
      .middlewareOptions([new RetryHandlerOptions(0, 0)]).post({ destinationId: destination })
    if (typeof moved.id !== 'string' || !moved.id) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    currentId = moved.id
    params = { ...params, graph_immutable_id: currentId }
    await input.checkpoint({ params })
  }
  // Omitting Prefer returns the normal, possibly changed Graph ID expected by the existing ingestion path.
  const after = await read(currentId, false)
  if (after.parentFolderId !== destination) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  await input.checkpoint({ sourceObjectId: after.id, params })
  const flags: Record<string, unknown> = {}
  if (typeof after.isRead === 'boolean') flags.isRead = after.isRead
  if (Array.isArray(after.categories)) flags.categories = after.categories
  const folderRole = input.targetFolderRole ?? 'other'
  return { flags, raw: { id: after.id, parentFolderId: after.parentFolderId }, sourceObjectId: after.id, folderRole,
    evidence: { provider: 'microsoft', action: 'move', method: 'POST', endpoint: '/me/messages/{id}/move',
      no_op: noOp, destination_folder: destination, before_folder: before.parentFolderId,
      after_folder: after.parentFolderId, observed_before_at: observedBeforeAt,
      observed_after_at: new Date().toISOString() } }
}
