import { LATEST_MAIL } from '../round/latestMail'
import { workspaceReadRecordSources } from '../tools/executor/workspaceReadSources'

// A plain-text answer has no citation field. Only a single successful, guarded
// latest-mail operation can supply the implicit source, never a restored title.
export function singleMailReceipt(messages: readonly { tool: string; status: string; result: string }[], verified: boolean) {
  const [message] = messages
  if (!verified || messages.length !== 1 || !message || message.tool !== LATEST_MAIL || message.status !== 'success') return
  let output: unknown
  try { output = JSON.parse(message.result) } catch { return }
  const sources = workspaceReadRecordSources(output, 'Europe/Vienna')
  const [mail] = sources
  if (sources.length !== 1 || mail?.entity_type !== 'email_message' || !mail.entity_id) return
  return [{ ref: mail.entity_id }]
}
