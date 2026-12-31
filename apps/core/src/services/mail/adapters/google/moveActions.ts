import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'
import { OperationError } from '../../../../utils/errors'

interface Input {
  accessToken: string
  sourceObjectId: string
  targetLabelId: string
  targetName: string | null
  targetFolderRole: string | null
  params: Record<string, unknown>
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
  checkpoint: (patch: { params?: Record<string, unknown> }) => Promise<void>
}

// Gmail keeps exactly one folder membership; everything else is a label on top of it.
const FOLDER_LABELS = ['INBOX', 'SPAM', 'TRASH', 'SENT'] as const

/** Moving in Gmail swaps the single folder label; user labels and read flags stay untouched. */
export async function applyGoogleMoveAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
  const auth = new OAuth2Client()
  auth.setCredentials({ access_token: input.accessToken })
  const gmail = google.gmail({ version: 'v1', auth })
  const options = { timeout: 20_000, retry: false }
  const read = async (): Promise<{ labels: string[]; historyId: string | null }> => {
    const response = await gmail.users.messages.get({ userId: 'me', id: input.sourceObjectId,
      format: 'minimal', fields: 'id,labelIds,historyId' }, options)
    if (!Array.isArray(response.data.labelIds)) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    const labelIds: string[] = response.data.labelIds.filter((id): id is string => typeof id === 'string')
    return { labels: Array.from(new Set(labelIds)).sort(), historyId: response.data.historyId ?? null }
  }
  const target = input.targetLabelId
  if (!(FOLDER_LABELS as readonly string[]).includes(target))
    throw new OperationError('The stored destination is not a Gmail folder.', 'MAIL_ACTION_UNAVAILABLE', 409)
  const before = await read()
  const observedBeforeAt = new Date().toISOString()
  let params = { ...input.params }
  if (!Array.isArray(params.origin_label_ids)) {
    params = { ...params, origin_label_ids: before.labels.filter(label =>
      (FOLDER_LABELS as readonly string[]).includes(label)) }
    await input.checkpoint({ params })
  }
  const removeLabelIds = before.labels.filter(label =>
    (FOLDER_LABELS as readonly string[]).includes(label) && label !== target)
  const noOp = before.labels.includes(target) && removeLabelIds.length === 0
  let wrote = false
  if (!noOp) {
    await guardedWrite()
    await gmail.users.messages.modify({ userId: 'me', id: input.sourceObjectId,
      requestBody: { addLabelIds: [target], removeLabelIds } }, options)
    wrote = true
  }
  const after = await read()
  const confirmed = after.labels.includes(target) && !after.labels.some(label =>
    (FOLDER_LABELS as readonly string[]).includes(label) && label !== target)
  if (!confirmed) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  const folderRole = input.targetFolderRole ?? (target === 'INBOX' ? 'inbox' : target === 'SPAM' ? 'spam'
    : target === 'TRASH' ? 'trash' : target === 'SENT' ? 'sent' : 'other')
  return { flags: { labels: after.labels }, raw: { labelIds: after.labels }, folderRole,
    evidence: { provider: 'google', action: 'move', target_label: target, target_name: input.targetName,
      no_op: noOp, wrote, before_labels: before.labels, after_labels: after.labels,
      before_history_id: before.historyId, after_history_id: after.historyId,
      observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
