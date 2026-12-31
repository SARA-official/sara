import { requireHumanMailOpen } from '../../../mailHumanOpen'
import { RetryHandlerOptions } from '@microsoft/microsoft-graph-client'
import { createMicrosoftGraphClient } from '../../../MicrosoftEmailService'

interface Input {
  accessToken: string
  sourceObjectId: string
  label: string
  add: boolean
  identity: Parameters<typeof requireHumanMailOpen>[0]
  beforeWrite: () => Promise<void>
}

/** Microsoft calls this a category; the command changes exactly one name and keeps the rest sorted. */
export async function applyMicrosoftLabelAction(input: Input) {
  requireHumanMailOpen(input.identity)
  const guardedWrite = async () => {
    await input.beforeWrite()
    requireHumanMailOpen(input.identity)
  }
  const client = createMicrosoftGraphClient(input.accessToken)
  const path = `/me/messages/${encodeURIComponent(input.sourceObjectId)}`
  const read = async () => {
    const row = await client.api(path).select('id,categories').get()
    if (typeof row.id !== 'string') throw new Error('MAIL_ACTION_READBACK_MISMATCH')
    return [...new Set<string>(Array.isArray(row.categories) ? row.categories : [])].sort()
  }
  const before = await read()
  const observedBeforeAt = new Date().toISOString()
  const noOp = before.includes(input.label) === input.add
  let wrote = false
  if (!noOp) {
    const next = [...new Set([...before, input.label])].sort()
    const categories = input.add ? next : next.filter(name => name !== input.label)
    await guardedWrite()
    // The durable command owns retries; an SDK retry must not repeat an ambiguous PATCH.
    await client.api(path).middlewareOptions([new RetryHandlerOptions(0, 0)]).patch({ categories })
    wrote = true
  }
  const after = await read()
  if (after.includes(input.label) !== input.add) throw new Error('MAIL_ACTION_READBACK_MISMATCH')
  return { flags: { categories: after }, evidence: { provider: 'microsoft',
    action: input.add ? 'label_add' : 'label_remove', label: input.label,
    method: 'PATCH', endpoint: '/me/messages/{id}', no_op: noOp, wrote,
    before_categories: before, after_categories: after,
    observed_before_at: observedBeforeAt, observed_after_at: new Date().toISOString() } }
}
