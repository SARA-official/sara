import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'

interface Input {
  accessToken: string
  action: 'archive' | 'trash' | 'restore'
  sourceObjectId: string
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { sourceObjectId?: string; params?: Record<string, unknown> }) => Promise<void>
}

/** One leased command changes container membership; read flags and unrelated labels remain intact. */
export async function applyGoogleContainerAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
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
  let params = { ...input.params }
  if (input.action !== 'restore' && !Array.isArray(params.origin_label_ids)) {
    // Only folder/label membership is restored; UNREAD, STARRED and other flags are current observations.
    params = { ...params, origin_label_ids: before.labels.filter(label =>
      label === 'INBOX' || label === 'SPAM' || label.startsWith('Label_')) }
    await input.checkpoint({ params })
  }
  let wrote = false
  if (input.action === 'archive' && before.labels.includes('INBOX')) {
    await guardedWrite()
    await gmail.users.messages.modify({ userId: 'me', id: input.sourceObjectId,
      requestBody: { removeLabelIds: ['INBOX'] } }, options)
    wrote = true
  } else if (input.action === 'trash' && !before.labels.includes('TRASH')) {
    await guardedWrite()
    await gmail.users.messages.trash({ userId: 'me', id: input.sourceObjectId }, options)
    wrote = true
  } else if (input.action === 'restore') {
    if (before.labels.includes('TRASH')) {
      await guardedWrite()
      await gmail.users.messages.untrash({ userId: 'me', id: input.sourceObjectId }, options)
      wrote = true
    }
    const origin = Array.isArray(params.origin_label_ids)
      ? params.origin_label_ids.filter((label): label is string => typeof label === 'string' &&
        (label === 'INBOX' || label === 'SPAM' || label.startsWith('Label_')))
      : ['INBOX']
    const current = await read()
    const addLabelIds = origin.filter(label => !current.labels.includes(label))
    const removeLabelIds = !origin.includes('INBOX') && current.labels.includes('INBOX') ? ['INBOX'] : []
    // Gmail accepts at most 100 labels per modify; every saved origin label remains reachable.
    for (let offset = 0; offset < Math.max(addLabelIds.length, removeLabelIds.length); offset += 100) {
      await guardedWrite()
      await gmail.users.messages.modify({ userId: 'me', id: input.sourceObjectId,
        requestBody: { addLabelIds: addLabelIds.slice(offset, offset + 100),
          removeLabelIds: removeLabelIds.slice(offset, offset + 100) } }, options)
      wrote = true
    }
  }
  const after = await read()
  const origin = Array.isArray(params.origin_label_ids)
    ? params.origin_label_ids.filter((label): label is string => typeof label === 'string' &&
      (label === 'INBOX' || label === 'SPAM' || label.startsWith('Label_')))
    : ['INBOX']
  const confirmed = input.action === 'archive' ? !after.labels.includes('INBOX')
    : input.action === 'trash' ? after.labels.includes('TRASH')
      : !after.labels.includes('TRASH') && origin.every(label => after.labels.includes(label)) &&
        after.labels.includes('INBOX') === origin.includes('INBOX')
  if (!confirmed) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  const folderRole = after.labels.includes('TRASH') ? 'trash' : after.labels.includes('INBOX') ? 'inbox'
    : after.labels.includes('SPAM') ? 'spam' : after.labels.includes('SENT') ? 'sent' : 'archive'
  return { flags: { labels: after.labels }, raw: { labelIds: after.labels }, folderRole,
    evidence: { provider: 'google', action: input.action, no_op: !wrote,
      before_labels: before.labels, after_labels: after.labels,
      before_history_id: before.historyId, after_history_id: after.historyId,
      observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
