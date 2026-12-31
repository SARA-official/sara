import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { createMicrosoftGraphClient } from '../../../MicrosoftEmailService'

interface Input {
  accessToken: string
  action: 'archive' | 'trash' | 'restore'
  sourceObjectId: string
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { sourceObjectId?: string; params?: Record<string, unknown> }) => Promise<void>
}

/** A durable immutable retry locator resolves ambiguous MOVE without changing the ingestion ID format. */
export async function applyMicrosoftContainerAction(input: Input) {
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
  const before = await read(typeof input.params.graph_immutable_id === 'string'
    ? input.params.graph_immutable_id : input.sourceObjectId)
  const observedBeforeAt = new Date().toISOString()
  let params = { ...input.params }
  if (input.action !== 'restore' && (typeof params.origin_folder !== 'string' || !params.origin_folder))
    params = { ...params, origin_folder: before.parentFolderId }
  const destination = input.action === 'archive' ? 'archive' : input.action === 'trash' ? 'deleteditems'
    : typeof params.origin_folder === 'string' && params.origin_folder.length ? params.origin_folder : 'inbox'
  const target = await request(`/me/mailFolders/${encodeURIComponent(destination)}`).select('id').get()
  if (typeof target.id !== 'string' || !target.id) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  params = { ...params, target_folder: target.id, graph_immutable_id: before.id }
  // The retry locator is durable before the move; the canonical message keeps the ingestion ID format.
  await input.checkpoint({ params })
  let currentId = before.id
  const noOp = before.parentFolderId === target.id
  if (!noOp) {
    await guardedWrite()
    // The durable command owns retries; an SDK retry must not repeat an ambiguous move.
    const moved = await request(`${messagePath(currentId)}/move`)
      .middlewareOptions([new RetryHandlerOptions(0, 0)]).post({ destinationId: target.id })
    if (typeof moved.id !== 'string' || !moved.id) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    currentId = moved.id
    params = { ...params, graph_immutable_id: currentId }
    await input.checkpoint({ params })
  }
  // Omitting Prefer returns the normal, possibly changed Graph ID expected by the existing ingestion path.
  const after = await read(currentId, false)
  if (after.parentFolderId !== target.id) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  await input.checkpoint({ sourceObjectId: after.id, params })
  const flags: Record<string, unknown> = {}
  if (typeof after.isRead === 'boolean') flags.isRead = after.isRead
  if (Array.isArray(after.categories)) flags.categories = after.categories
  const folderRole = input.action === 'archive' ? 'archive' : input.action === 'trash' ? 'trash'
    : typeof params.origin_folder_role === 'string' ? params.origin_folder_role : 'inbox'
  return { flags, raw: { id: after.id, parentFolderId: after.parentFolderId }, sourceObjectId: after.id, folderRole,
    evidence: { provider: 'microsoft', action: input.action, method: 'POST', endpoint: '/me/messages/{id}/move',
      no_op: noOp, before_folder: before.parentFolderId, after_folder: after.parentFolderId,
      observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
