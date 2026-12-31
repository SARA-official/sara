import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'
import { requireHumanMailOpen } from '../../../mailHumanOpen'

interface Input {
  accessToken: string
  sourceObjectId: string
  flagged: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** STARRED is the only label this command changes; observations retain every other label. */
export async function applyGoogleKeywordAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const auth = new OAuth2Client()
  auth.setCredentials({ access_token: input.accessToken })
  const gmail = google.gmail({ version: 'v1', auth })
  const options = { timeout: 20_000, retry: false }
  const read = async () => {
    const response = await gmail.users.messages.get({ userId: 'me', id: input.sourceObjectId,
      format: 'minimal', fields: 'id,labelIds,historyId' }, options)
    if (!Array.isArray(response.data.labelIds)) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return { labels: [...new Set(response.data.labelIds)].sort(), historyId: response.data.historyId ?? null }
  }
  const before = await read()
  const observedBeforeAt = new Date().toISOString()
  const noOp = before.labels.includes('STARRED') === input.flagged
  if (!noOp) {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
    await gmail.users.messages.modify({ userId: 'me', id: input.sourceObjectId,
      requestBody: input.flagged ? { addLabelIds: ['STARRED'] } : { removeLabelIds: ['STARRED'] } }, options)
  }
  const after = await read()
  if (after.labels.includes('STARRED') !== input.flagged) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  const added = after.labels.filter(label => !before.labels.includes(label))
  const removed = before.labels.filter(label => !after.labels.includes(label))
  return { flags: { labels: after.labels }, evidence: {
    provider: 'google', action: 'set_flag', desired_flagged: input.flagged, no_op: noOp,
    before_labels: before.labels, after_labels: after.labels, added_labels: added, removed_labels: removed,
    only_starred_changed: [...added, ...removed].every(label => label === 'STARRED'),
    before_history_id: before.historyId, after_history_id: after.historyId,
    observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString(),
  } }
}
