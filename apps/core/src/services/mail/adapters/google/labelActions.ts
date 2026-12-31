import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { google } from 'googleapis'
import { OAuth2Client } from 'google-auth-library'

interface Input {
  accessToken: string
  sourceObjectId: string
  labelId: string
  label: string
  add: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** One leased command adds or removes exactly one stored Gmail label; folder membership stays. */
export async function applyGoogleLabelAction(input: Input) {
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
  const before = await read()
  const observedBeforeAt = new Date().toISOString()
  const noOp = before.labels.includes(input.labelId) === input.add
  let wrote = false
  if (!noOp) {
    await guardedWrite()
    await gmail.users.messages.modify({ userId: 'me', id: input.sourceObjectId,
      requestBody: input.add ? { addLabelIds: [input.labelId] } : { removeLabelIds: [input.labelId] } }, options)
    wrote = true
  }
  const after = await read()
  if (after.labels.includes(input.labelId) !== input.add) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  return { flags: { labels: after.labels }, evidence: { provider: 'google', action: input.add ? 'label_add' : 'label_remove',
    label: input.label, label_id: input.labelId, no_op: noOp, wrote,
    before_labels: before.labels, after_labels: after.labels,
    before_history_id: before.historyId, after_history_id: after.historyId,
    observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
