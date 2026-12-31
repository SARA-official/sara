import { createHash } from 'node:crypto'

import { sql } from 'kysely'

import { OperationError } from '../../../../utils/errors'
import { plain, SaraWorkReader, type WorkReadRequest } from '../../../../services/work/SaraWorkReader'
import { SaraWorkWriter, type OrderedInChat, type ShownWords, type WorkChangeRequest } from '../../../../services/work/SaraWorkWriter'
import { namedOrder } from '../../../../services/work/saraWorkText'
import { readableWorkError } from '../../../../services/work/workErrors'
import { workReadService } from '../../../../services/work/WorkReadService'
import { protectCredentialsInWorkspaceText } from './credentialReference'
import { notFoundError, occError, policyDeniedError, validationError } from './errors'
import type { CanonicalAgentExecutorContext } from './shared'
import { executeCanonicalAgentToolBrokerTool } from './toolBrokerTools'
import { canonicalTaskMutationIdempotencyKey } from './taskMutationTools'
import { rememberOrderRead } from './writeVersions'

/** SARA and the project management: Themen, Meilensteine and orders. Rules and texts are in `services/work`. */
export async function executeCanonicalAgentWorkTool(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  const { input, parsed } = ctx
  if (input.toolName === 'workspace_read') return readNamingOrders(ctx)
  if (input.toolName !== 'project_work_read' && input.toolName !== 'project_work_change') return null
  if (!input.userId) return validationError('The project management needs the user this run works for.')
  try {
    if (input.toolName === 'project_work_read') {
      const { text, more } = await new SaraWorkReader(input.tenantId, input.userId).read(parsed.data as WorkReadRequest)
      rememberOrderRead(input, (parsed.data as WorkReadRequest).view, text)
      return JSON.stringify({ status: 'success', content: text, ...(more ? { has_more: true, next: `Repeat the same call with page="${more}".` } : { has_more: false }) })
    }
    const request = await withoutCredentials(ctx, parsed.data as WorkChangeRequest)
    const ordered = request.owner_words ? await orderedInChat(ctx, request.owner_words) : null
    if (request.owner_words && !ordered) {
      return validationError('owner_words must be literal text of the present message of the person in this chat. Copy the words that ask for it. '
        + 'If nobody asked for it, leave owner_words out: action=create_order then puts your idea into the Eingang.')
    }
    const writer = new SaraWorkWriter({
      tenantId: input.tenantId, agentId: input.agentId, userId: input.userId, threadId: input.runtime?.chatThreadId ?? null, ordered, newId: idOf(ctx, request),
      shown: () => shownInChat(ctx),
    })
    return JSON.stringify({ status: 'success', ...await writer.change(request) })
  } catch (caught) {
    const error = readableWorkError(caught)
    if (!(error instanceof OperationError) || error.statusCode >= 500) throw error
    // Setting an order back is not hers to do, so she is not told to.
    const message = error.code === 'WORK_ORDER_FIELDS_LOCKED' ? 'Work on this order has begun, so what it asks for stays as it is. Say in a comment what should change.'
      : `${error.message} [${error.code}]`
    if (error.statusCode === 404) return notFoundError(message)
    if (error.statusCode === 403) return policyDeniedError(message)
    if (['WORK_STAND_CHANGED', 'WORK_TOPIC_CHANGED', 'WORK_CONFLICT_RETRY'].includes(error.code)) return occError(message)
    return validationError(message)
  }
}

/**
 * A read elsewhere whose words name an order (tasks, boards, knowledge, chats): the reader answers as
 * always, and its notes begin with what the number is and where it is read. Without that she searched
 * for an internal task in every place but the right one. Only in the chat, where she has the tool for it.
 */
async function readNamingOrders(ctx: CanonicalAgentExecutorContext): Promise<string | null> {
  const { input, parsed } = ctx
  if (!input.userId || !input.runtime?.chatTurnId || input.runtime.sdkCollectionRead) return null
  const named = await workReadService.namedOrders(input.tenantId, JSON.stringify(parsed.data))
  if (!named.length) return null
  const answer = await executeCanonicalAgentToolBrokerTool(ctx)
  return answer === null ? null : withNotes(answer, named.map(namedOrder))
}

function withNotes(answer: string, notes: string[]): string {
  let read: { result?: { read_adapter_meta?: { limitations?: unknown } }; [key: string]: unknown }
  try { read = JSON.parse(answer) } catch { return answer }
  if (!read || typeof read !== 'object' || Array.isArray(read)) return answer
  const meta = read.result?.read_adapter_meta
  // A refusal has no reading notes; there it stands beside the message.
  if (!meta) return JSON.stringify({ project_orders: notes, ...read })
  meta.limitations = [...notes, ...(Array.isArray(meta.limitations) ? meta.limitations : [])]
  return JSON.stringify(read)
}

/** What the project management showed her in this conversation, as one text without line breaks, and each text she wrote there
 * herself, also with the older task tools. Her own text counts only as a whole: shortened by somebody else it is another one. */
async function shownInChat({ input, db }: CanonicalAgentExecutorContext): Promise<ShownWords> {
  if (!input.runtime?.sessionId) return { text: '', written: new Set() }
  const { rows } = await sql<{ sent: unknown; got: string | null }>`SELECT normalized_input_json AS sent, CASE WHEN tool_key LIKE 'project_work_%' THEN result_json->>'tool_result' END AS got FROM agent_session_step
    WHERE tenant_id = ${input.tenantId}::uuid AND session_id = ${input.runtime.sessionId}::uuid AND (tool_key IN ('project_work_read', 'project_work_change') AND result_status IS NOT NULL
        OR tool_key IN ('task_create', 'task_update') AND result_status = 'success') ORDER BY created_at, step_index`.execute(db)
  const words = (value: unknown): string[] => (typeof value === 'string' ? [value] : value && typeof value === 'object' ? Object.values(value).flatMap(words) : [])
  const parsed = (value: string) => { try { return JSON.parse(value) as unknown } catch { return value } }
  return { text: plain(rows.flatMap(({ got }) => (got ? words(parsed(got)) : [])).join('\n')), written: new Set(rows.flatMap(({ sent }) => words(sent)).map(plain)) }
}

/** The same call of the same step writes the same row, so a repetition after a crash creates nothing twice. */
function idOf(ctx: CanonicalAgentExecutorContext, request: WorkChangeRequest): string {
  const key = canonicalTaskMutationIdempotencyKey(ctx.input, request as never) ?? crypto.randomUUID()
  const hex = createHash('sha256').update(`sara.project-work:${key}`).digest('hex')
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-a${hex.slice(17, 20)}-${hex.slice(20, 32)}`
}

async function withoutCredentials(ctx: CanonicalAgentExecutorContext, request: WorkChangeRequest): Promise<WorkChangeRequest> {
  const { name, why, what, how, goal, description, text, checks } = request
  const { fields } = await protectCredentialsInWorkspaceText(ctx, {
    name, why, what, how, goal, description, text, ...Object.fromEntries((checks ?? []).map((check, index) => [`check_${index}`, check])),
  })
  const kept = fields as Record<string, string | undefined>
  return {
    ...request, ...Object.fromEntries(Object.entries({ name, why, what, how, goal, description, text }).filter(([, value]) => value !== undefined).map(([key]) => [key, kept[key]])),
    ...(checks ? { checks: checks.map((check, index) => kept[`check_${index}`] ?? check) } : {}),
  }
}

/** Only words that stand in the present message of the signed-in person count, never those of a background run or a test. */
async function orderedInChat(ctx: CanonicalAgentExecutorContext, words: string): Promise<OrderedInChat | null> {
  const { currentOwnerRequest } = await import('../../runtime/dataChangeOwnerStatement')
  const { ordinaryMessage } = await import('../../../../toolbroker/writes/RoutineCapabilities')
  const { input, db } = ctx
  const source = await currentOwnerRequest(input, db, words)
  return source && ordinaryMessage(source) ? { userId: input.userId!, words: words.trim() } : null
}
