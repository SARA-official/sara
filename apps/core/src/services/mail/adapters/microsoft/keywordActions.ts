import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { createMicrosoftGraphClient } from '../../../MicrosoftEmailService'

interface Input {
  accessToken: string
  sourceObjectId: string
  flagged: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** Set the follow-up flag only; the durable command remains the sole retry owner. */
export async function applyMicrosoftKeywordAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const client = createMicrosoftGraphClient(input.accessToken)
  const path = `/me/messages/${encodeURIComponent(input.sourceObjectId)}`
  const read = async () => {
    const row = await client.api(path).select('id,isRead,parentFolderId,categories,flag').get()
    const flagStatus = row.flag?.flagStatus
    if (!['flagged', 'notFlagged', 'complete'].includes(flagStatus) || typeof row.isRead !== 'boolean' ||
        typeof row.parentFolderId !== 'string' || !Array.isArray(row.categories))
      throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return { flagStatus: flagStatus as string, isRead: row.isRead as boolean,
      parentFolderId: row.parentFolderId as string, categories: [...new Set<string>(row.categories)].sort() }
  }
  const before = await read()
  const observedBeforeAt = new Date().toISOString()
  const desiredStatus = input.flagged ? 'flagged' : 'notFlagged'
  const noOp = before.flagStatus === desiredStatus
  const requestBody = { flag: { flagStatus: desiredStatus } }
  if (!noOp) {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
    await client.api(path).middlewareOptions([new RetryHandlerOptions(0, 0)]).patch(requestBody)
  }
  const after = await read()
  if (after.flagStatus !== desiredStatus) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  const unrelatedUnchanged = before.isRead === after.isRead && before.parentFolderId === after.parentFolderId &&
    JSON.stringify(before.categories) === JSON.stringify(after.categories)
  return { flags: { flag: { flagStatus: after.flagStatus }, isRead: after.isRead, categories: after.categories },
    evidence: { provider: 'microsoft', action: 'set_flag', method: 'PATCH', endpoint: '/me/messages/{id}',
      request_body: requestBody, no_op: noOp, before_flag_status: before.flagStatus, after_flag_status: after.flagStatus,
      before_is_read: before.isRead, after_is_read: after.isRead,
      before_categories: before.categories, after_categories: after.categories,
      parent_folder_unchanged: before.parentFolderId === after.parentFolderId,
      only_flag_changed: unrelatedUnchanged,
      observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
