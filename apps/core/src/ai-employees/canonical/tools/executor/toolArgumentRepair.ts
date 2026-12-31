import { agentSessionScope, listArgumentRepairWorkspaceHistoryPage } from '../../../../db/repositories/agentSession'
import { prepareWorkspaceDataQuery } from './dataQueryTools'
import { openReadCursor } from '../../../../services/read-adapters/ReadAdapter'
import type { CanonicalAgentExecutorInput, Db } from './shared'

/** Stage A reuses the durable receipt of a cursor this actor actually received. No new cursor
 * payload/store is needed, and a cursor found inside source text is never an issuance receipt. */
export async function issuedEmailContinuationArguments(input: CanonicalAgentExecutorInput, db: Db): Promise<{
  token: string; arguments: unknown[]; literalQuery?: boolean
} | undefined> {
  const root = input.payload && typeof input.payload === 'object' && !Array.isArray(input.payload)
    ? input.payload as Record<string, unknown> : null
  const runtime = input.runtime
  if (input.toolName !== 'workspace_read' || !root || typeof root.email_cursor !== 'string' ||
      (root.domain !== undefined && root.domain !== 'email') || !input.userId ||
      runtime?.readSurface !== 'chat' || !runtime.chatThreadId || !runtime.sessionId) return undefined
  const token = root.email_cursor
  try {
    // These tentative claims only feed the existing verifier. Nothing is restored before its
    // signature, actor/tenant scope, expiry and email-domain checks have all succeeded.
    const body = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    if (typeof body.s !== 'string' || typeof body.b !== 'string' || !(body.r === null || typeof body.r === 'string')) return undefined
    openReadCursor({ scope: { tenantId: input.tenantId, actorId: input.userId }, adapter: 'email',
      shape: body.s, binding: body.b, revision: body.r, token, field: 'email_cursor' })
  } catch { return undefined }
  const rows = await (async () => {
    const rows: Awaited<ReturnType<typeof listArgumentRepairWorkspaceHistoryPage>>['rows'] = []
    let after: string | null = null
    do {
      const page = await listArgumentRepairWorkspaceHistoryPage(agentSessionScope(input.tenantId, db), { sessionId: runtime.sessionId, threadId: runtime.chatThreadId, userId: input.userId, token: token }, { after })
      rows.push(...page.rows)
      after = page.next
    } while (after)
    return rows
  })()
  const object = (value: unknown): Record<string, unknown> => value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : {}
  const literalReceipts: boolean[] = []
  const issued = rows.filter(row => {
    let envelope: unknown = object(row.result_json).tool_result ?? row.result_json
    if (typeof envelope === 'string') { try { envelope = JSON.parse(envelope) } catch { return false } }
    const top = object(envelope)
    if (top.error_code) return false
    return [top, object(top.result)].some(result =>
      [result.continuation, object(result.read_adapter_meta).continuation].some(value => {
        const continuation = object(value)
        return continuation.supported === true && continuation.token === token
      }))
  }).flatMap(row => {
    const args = row.normalized_input_json ?? row.input_json
    if (object(args).operation !== 'data.query') { literalReceipts.push(false); return [args] }
    try {
      const native = prepareWorkspaceDataQuery(args, { tenantId: input.tenantId, userId: input.userId, timeZone: runtime.profileTimeZone }).workspace
      if (native.domain !== 'email') return []
      literalReceipts.push(Array.isArray(native.topic_terms) && native.topic_terms.length > 0 && native.question === undefined)
      return [native]
    } catch { return [] }
  })
  return issued.length ? { token, arguments: issued,
    ...(literalReceipts.every(Boolean) ? { literalQuery: true } : {}) } : undefined
}
