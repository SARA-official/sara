/**
 * The reads and the copy behind the one menu of a chat: overview, transcript and
 * duplicate. All three start from the read access of the thread itself; anything else is 404.
 */
import {
  CHAT_AGENT_MESSAGE_KEY,
  chatThreadDuplicateRequestSchema,
  chatThreadTranscriptQuerySchema,
  DEFAULT_TIME_ZONE,
  DEFAULT_UI_LOCALE,
  FORMAT_LOCALE_BY_UI_LOCALE,
  isUiLocale,
  isValidTimeZone,
  normalizeBrowserLocale,
  type ChatThreadDuplicateResponse,
  type ChatThreadOverview,
  type UiLocale,
} from '@sara/contracts'
import type { FastifyInstance, FastifyRequest } from 'fastify'
import { z } from 'zod'
import { getDatabase } from '../../config/database'
import { threadUsageQuery } from '../../db/repositories/chatThreadUsage'
import { requireAuth } from '../../middleware/auth'
import { ChatNoteAccessError, ChatNoteService } from '../../services/atomic-units/ChatNoteService'
import { CHAT_MESSAGE_PAGE_MAX_LIMIT, chatService, type ChatMessageWithAttachments } from '../../services/ChatService'
import { OperationError } from '../../utils/errors'
import { projectThreadOverview } from './thread-usage'
import { CARD_ROW_TYPES, readCardLines } from './thread-transcript-cards'

const paramsSchema = z.object({ id: z.string().uuid('Invalid thread ID format') })

const TRANSCRIPT_WORDS = {
  de: { untitled: 'Unbenannter Chat', you: 'Du', user: 'Nutzer', planner: 'Planer', system: 'System', details: 'Details' },
  en: { untitled: 'Untitled chat', you: 'You', user: 'User', planner: 'Planner', system: 'System', details: 'Details' },
} as const

function threadScope(request: FastifyRequest) {
  const tenantId = request.tenantId
  const userId = request.user?.id
  if (!tenantId || !userId) throw new OperationError('Unauthorized', 'UNAUTHORIZED', 401)
  const { id } = paramsSchema.parse(request.params)
  return { id, tenantId, userId }
}

async function readableThread(request: FastifyRequest) {
  const { id, tenantId, userId } = threadScope(request)
  const thread = await chatService.getThreadById(id, tenantId, userId)
  if (!thread) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
  return { id, tenantId, userId, thread }
}

/** Every stored message of the thread as the messages route projects it, page by page to the start. */
async function readAllMessages(threadId: string, tenantId: string, userId: string) {
  const pages: ChatMessageWithAttachments[][] = []
  let before: string | null = null
  do {
    const { messages, page } = await chatService.listMessagesPage(threadId, tenantId, userId,
      { limit: CHAT_MESSAGE_PAGE_MAX_LIMIT, beforeMessageId: before })
    pages.push(messages)
    before = page.has_older ? page.older_cursor : null
  } while (before)
  return pages.reverse().flat()
}

/** A catalogue key makes a row interface copy; the model's first line and agent messages keep their own text. */
const isInterfaceCopy = (message: { message_key: string | null; semantic_type: string }) =>
  Boolean(message.message_key) && message.semantic_type !== 'understanding' && message.semantic_type !== 'agent_message'

/**
 * What the conversation shows as content. Superseded rows are gone, and so are technical rows
 * (notices, run status, errors, wake and context carriers). Artefact and research cards stay.
 */
export function visibleTranscriptMessages<T extends {
  id: string; role: string; semantic_type: string; message_key: string | null
  message_params?: Record<string, unknown> | null; superseded_by_message_id: string | null
}>(messages: readonly T[]): T[] {
  const present = new Set(messages.map(message => message.id))
  return messages.filter(message =>
    !(message.superseded_by_message_id && present.has(message.superseded_by_message_id))
    && message.semantic_type !== 'background_handoff'
    && (!isInterfaceCopy(message) || CARD_ROW_TYPES.has(message.semantic_type))
    && !(message.role === 'system' && message.message_params?.proactive_wake_id))
}

/** Who wrote each message: the turn's requester (the chat's owner where no turn says otherwise). */
async function readSpeakers(
  tenantId: string, readerId: string, thread: { id: string; owner_user_id: string },
  messages: readonly ChatMessageWithAttachments[], locale: UiLocale,
) {
  const words = TRANSCRIPT_WORDS[locale]
  const db = getDatabase()
  const turns = await db.selectFrom('chat_turn').select(['user_message_id', 'requested_by_user_id'])
    .where('tenant_id', '=', tenantId).where('thread_id', '=', thread.id).execute()
  const requester = new Map(turns.map(turn => [turn.user_message_id, turn.requested_by_user_id]))
  const authorId = (message: ChatMessageWithAttachments) => requester.get(message.id) ?? thread.owner_user_id
  const authorIds = [...new Set(messages.filter(message => message.role === 'user').map(authorId))]
  const profiles = authorIds.length
    ? await db.selectFrom('user_profiles').select(['user_id', 'display_name', 'full_name'])
      .where('tenant_id', '=', tenantId).where('user_id', 'in', authorIds).execute()
    : []
  const names = new Map(profiles.map(profile =>
    [profile.user_id, profile.display_name?.trim() || profile.full_name?.trim()]))
  return (message: ChatMessageWithAttachments) => {
    // A card stored as a system row is still something SARA made.
    if (message.role === 'assistant' || CARD_ROW_TYPES.has(message.semantic_type)) return 'SARA'
    const params = (message.message_params ?? {}) as Record<string, unknown>
    if (message.role === 'system') {
      if (message.message_key !== CHAT_AGENT_MESSAGE_KEY) return words.system
      return params.author === 'planner' ? words.planner : 'Dev Master'
    }
    const sender = params.sender as { guest?: unknown; role?: unknown } | undefined
    if (sender?.guest && typeof sender.role === 'string') return sender.role
    const author = authorId(message)
    return names.get(author) || (author === readerId ? words.you : words.user)
  }
}

function readerPreferences(request: FastifyRequest) {
  const locale = request.headers['x-user-locale']
  const timeZone = request.headers['x-user-timezone']
  return {
    locale: isUiLocale(locale) ? locale
      : normalizeBrowserLocale(request.headers['accept-language']) ?? DEFAULT_UI_LOCALE,
    timeZone: typeof timeZone === 'string' && isValidTimeZone(timeZone) ? timeZone : DEFAULT_TIME_ZONE,
  }
}

/** `filename` for old clients, `filename*` with the chat's own title. */
function markdownDisposition(title: string) {
  const name = `${title.replace(/[\p{Cc}\\/:*?"<>|]+/gu, ' ').replace(/\s+/g, ' ').trim() || 'chat'}`
  // A file name has a length limit on every system; the title itself stays whole inside the file.
  let short = ''
  for (const character of name) {
    if (Buffer.byteLength(short + character, 'utf8') > 200) break
    short += character
  }
  // Through UTF-8 and back: a lone surrogate would make encodeURIComponent throw.
  const encoded = encodeURIComponent(Buffer.from(`${short}.md`, 'utf8').toString('utf8'))
    .replace(/['()*]/g, character => `%${character.charCodeAt(0).toString(16).toUpperCase()}`)
  return `attachment; filename="chat.md"; filename*=UTF-8''${encoded}`
}

export function registerChatThreadMenuRoutes(fastify: FastifyInstance) {
  fastify.get('/:id/overview', { preHandler: [requireAuth] }, async (request): Promise<ChatThreadOverview> => {
    const { id, tenantId, userId } = threadScope(request)
    const db = getDatabase()
    // Reuse the authenticated request's membership facts. Shared readers cannot see the owner's notes.
    let member = true
    try {
      await new ChatNoteService(db).requireNotebookMembership({ tenantId, userId })
    } catch (error) {
      if (!(error instanceof ChatNoteAccessError)) throw error
      member = false
    }
    const { rows: [row] } = await threadUsageQuery(db, tenantId, id, userId, member).execute(db)
    if (!row) throw new OperationError('Thread not found', 'NOT_FOUND', 404)
    return projectThreadOverview(id, row)
  })

  fastify.get('/:id/transcript', { preHandler: [requireAuth] }, async (request, reply) => {
    const { id, tenantId, userId, thread } = await readableThread(request)
    const query = chatThreadTranscriptQuerySchema.safeParse(request.query ?? {})
    if (!query.success) throw new OperationError('format must be markdown or plain', 'VALIDATION_ERROR', 400)
    const { locale, timeZone } = readerPreferences(request)
    // Each message as its own text (none for a card row) and the lines of the cards it shows.
    const written: Array<{ message: ChatMessageWithAttachments; said: string; cards: string[] }> = []
    for (const message of visibleTranscriptMessages(await readAllMessages(id, tenantId, userId))) {
      const said = !isInterfaceCopy(message) && message.content?.trim() ? message.content : ''
      const cards = await readCardLines(request, tenantId, userId, message, locale)
      if (said || cards.length) written.push({ message, said, cards })
    }
    if (query.data.format === 'plain') {
      return reply.type('text/plain; charset=utf-8')
        .send(written.flatMap(({ said, cards }) => said ? [said, ...cards] : cards).join('\n\n'))
    }
    const words = TRANSCRIPT_WORDS[locale]
    const speaker = await readSpeakers(tenantId, userId, thread, written.map(entry => entry.message), locale)
    const time = new Intl.DateTimeFormat(FORMAT_LOCALE_BY_UI_LOCALE[locale],
      { dateStyle: 'medium', timeStyle: 'short', timeZone })
    const title = thread.title?.trim() || words.untitled
    const blocks = [`# ${title.replace(/\s+/g, ' ')}`]
    for (const { message, said, cards } of written) {
      blocks.push(`## ${speaker(message)} · ${time.format(new Date(message.created_at))}`)
      if (said) blocks.push(said)
      blocks.push(...cards)
      const details = (message.message_params as Record<string, unknown> | undefined)?.details
      if (typeof details === 'string' && details.trim()) blocks.push(`**${words.details}**`, details)
    }
    return reply.type('text/markdown; charset=utf-8')
      .header('Content-Disposition', markdownDisposition(title))
      .send(`${blocks.join('\n\n')}\n`)
  })

  fastify.post('/:id/duplicate', { preHandler: [requireAuth] }, async (request, reply) => {
    const { id, tenantId, userId } = await readableThread(request)
    const body = chatThreadDuplicateRequestSchema.safeParse(request.body)
    if (!body.success) throw new OperationError('title and idempotency_key are required', 'VALIDATION_ERROR', 400)
    const copy = await chatService.duplicateThread(id, tenantId, userId,
      { title: body.data.title, idempotencyKey: body.data.idempotency_key })
    const response: ChatThreadDuplicateResponse = { id: copy.id, title: copy.title ?? body.data.title }
    return reply.status(201).send(response)
  })
}
