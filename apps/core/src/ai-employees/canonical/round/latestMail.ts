// A small provider signature for an existing read. No separate grant, reader or paging store.
import { z } from 'zod'
import type { NativeToolCall } from '../../../ai-runtime/messages/chatTurnTypes'
import type { NativeToolDefinition } from '../sources/types'
import { chatReadSelectors, mailSender, mailView } from '../sdk/chatReads'

export const LATEST_MAIL = 'mail_latest'
const request = z.strictObject({
  from: mailSender, view: mailView, page: z.literal('next').optional(),
})
export const latestMailTool: NativeToolDefinition = {
  name: LATEST_MAIL,
  description: 'The latest visible inbound mail by sender. Request it together with other independent reads in the same response. Inside an SDK program use sara.mail.latest instead. Use workspace_read instead for lists or filters. Use headers for receipt time. For content use original, which includes headers. Mention sync gaps visibly. Use page="next" for the indicated continuation. Older headers and unfinished body pages differ.',
  inputSchema: z.toJSONSchema(request, { target: 'draft-7' }) as Record<string, unknown>,
}

export function latestMailSelectors(payload: Record<string, unknown>) {
  const parsed = request.safeParse(payload)
  if (!parsed.success) return
  return { ...chatReadSelectors('mail.latest', parsed.data), ...(parsed.data.page && { page: parsed.data.page }) }
}

export function latestMailCall(wire: NativeToolCall, offered: ReadonlySet<string>): NativeToolCall {
  const selectors = latestMailSelectors(wire.arguments)
  if (!selectors || !offered.has(LATEST_MAIL) || !offered.has('workspace_read')) return {
    ...wire, name: 'workspace_read', arguments: {}, validationError: {
      code: 'INVALID_MAIL_READ', message: 'Use mail_latest with a sender and view "headers" or "original", e.g. {"from":"Alex","view":"headers"}.',
    },
  }
  return { ...wire, name: 'workspace_read', arguments: selectors }
}
