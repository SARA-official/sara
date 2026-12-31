import type { ConnectorReadTotal } from '../contracts'
import type { CompiledConnectorReadOperation } from '../ConnectorDefinitionCompiler'
import type { GenericHttpReadResult } from './GenericHttpAdapter'

type Row = Record<string, unknown>
type PageRead = (operation: string, parameters: Record<string, unknown>, cursor: string | null) => Promise<GenericHttpReadResult>

interface DiscussionCursor {
  note_cursor: string | null
  note_index: number
  phase: 'note' | 'comments'
  comment_cursor: string | null
  comment_index: number
  matched_total: number
}

const CURSOR_PREFIX = 'pipedrive-discussion-v1:'
const PAGE_SIZE = 100
// Each slice checkpoints its exact position; a full result page should not be split into
// repeated identity/author/note reads after only eight HTTP pages. The Broker can continue it.
const MAX_DISCUSSION_PAGES_PER_SLICE = PAGE_SIZE
const COMMENT_READ_CONCURRENCY = 2

function row(value: unknown): value is Row {
  return !!value && typeof value === 'object' && !Array.isArray(value)
}

function cursorState(value: string | null): DiscussionCursor {
  if (value === null) return {
    note_cursor: null, note_index: 0, phase: 'note', comment_cursor: null,
    comment_index: 0, matched_total: 0,
  }
  if (!value.startsWith(CURSOR_PREFIX)) throw new Error('Invalid Pipedrive discussion continuation')
  const state: unknown = JSON.parse(value.slice(CURSOR_PREFIX.length))
  if (!row(state) || !['note', 'comments'].includes(String(state.phase)) ||
    !['note_cursor', 'comment_cursor'].every((key) => state[key] === null ||
      (typeof state[key] === 'string' && (state[key] as string).length > 0)) ||
    !['note_index', 'comment_index', 'matched_total'].every((key) =>
      Number.isSafeInteger(state[key]) && Number(state[key]) >= 0) ||
    Number(state.note_index) > PAGE_SIZE || Number(state.comment_index) > PAGE_SIZE) {
    throw new Error('Invalid Pipedrive discussion continuation position')
  }
  return state as unknown as DiscussionCursor
}

function nextCursor(page: GenericHttpReadResult): string | null {
  if (page.has_more === false) return null
  if (page.has_more !== true || !page.continuation) {
    throw new Error('Pipedrive discussion page does not establish resumable coverage')
  }
  return page.continuation.value
}

function plainLabel(value: string): string {
  return value.replace(/<[^>]*>/g, '').replace(/&nbsp;/gi, ' ').replace(/&amp;/gi, '&')
    .replace(/&quot;/gi, '"').replace(/&#39;|&apos;/gi, "'").trim()
}

/** Measured Pipedrive markup: data-mentions="author_user_id:mentioned_user_id". */
export function pipedriveMentionedUsers(content: unknown, users: ReadonlyMap<string, Row> = new Map()): Array<{ id: number; name: string | null }> {
  if (typeof content !== 'string') return []
  const mentions = new Map<number, { id: number; name: string | null }>()
  for (const anchor of content.matchAll(/<a\b([^>]*)>([\s\S]*?)<\/a\s*>/gi)) {
    let target: string | null = null
    for (const attribute of anchor[1]!.matchAll(/\b([A-Za-z_:][A-Za-z0-9_.:-]*)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
      if (attribute[1]!.toLowerCase() !== 'data-mentions') continue
      target = /^\d+:(\d+)$/.exec(attribute[2] ?? attribute[3] ?? '')?.[1] ?? null
    }
    if (target === null) continue
    const id = Number(target)
    if (!Number.isSafeInteger(id) || id < 1) continue
    const providerName = users.get(String(id))?.name
    mentions.set(id, { id, name: typeof providerName === 'string' ? providerName : plainLabel(anchor[2]!) || null })
  }
  return [...mentions.values()]
}

/** Only invoked for the compiler-admitted Pipedrive deal discussion composition. */
export async function readPipedriveDealDiscussion(input: {
  operation: CompiledConnectorReadOperation
  parameters: Readonly<Record<string, unknown>>
  cursor: string | null
  readPage: PageRead
}): Promise<{
  page: GenericHttpReadResult
  records: Row[]
  has_more: boolean
  continuation: GenericHttpReadResult['continuation']
  total: ConnectorReadTotal
}> {
  const composition = input.operation.read_composition
  if (!composition || composition.kind !== 'pipedrive_deal_discussion') {
    throw new Error('Pipedrive discussion requires its compiled discussion composition')
  }
  const state = cursorState(input.cursor)
  const count = input.parameters.limit ?? 25
  if (!Number.isSafeInteger(count) || Number(count) < 1 || Number(count) > PAGE_SIZE) {
    throw new Error('Pipedrive discussion page size must be between 1 and 100')
  }
  const wanted = input.parameters[composition.mention_parameter]
  let mentionedUserId: number | null = null
  if (wanted !== undefined) {
    if (wanted === 'me') {
      const me = await input.readPage(composition.connected_user_operation, {}, null)
      const id = me.records[0]?.id
      if (me.records.length !== 1 || typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) {
        throw new Error('Pipedrive connected user response has no valid user id')
      }
      mentionedUserId = id
    } else {
      const id = Number(wanted)
      if (!Number.isSafeInteger(id) || id < 1) throw new Error('Mentioned Pipedrive user must be me or a positive user id')
      mentionedUserId = id
    }
  }

  const users = new Map<string, Row>()
  let authorCursor: string | null = null
  do {
    const page = await input.readPage(composition.authors_operation, {}, authorCursor)
    for (const user of page.records) users.set(String(user.id), user)
    const next = nextCursor(page)
    if (next !== null && next === authorCursor) throw new Error('Pipedrive user pagination did not advance')
    authorCursor = next
  } while (authorCursor !== null)

  const parameters: Record<string, unknown> = { ...input.parameters, limit: PAGE_SIZE }
  delete parameters[composition.mention_parameter]
  const records: Row[] = []
  let notePage: GenericHttpReadResult | null = null
  let commentPage: GenericHttpReadResult | null = null
  let lastPage: GenericHttpReadResult | null = null
  let pages = 0
  let exhausted = false
  // Only this invocation's required independent first comment pages are kept until consumed.
  const commentFirstPages = new Map<number, GenericHttpReadResult>()

  const emit = (record: Row, note: Row, kind: 'note' | 'comment') => {
    const mentionedUsers = pipedriveMentionedUsers(record.content, users)
    if (mentionedUserId !== null && !mentionedUsers.some((user) => user.id === mentionedUserId)) return
    if (kind === 'comment' && typeof record.uuid !== 'string') {
      throw new Error('Pipedrive comment response has no UUID')
    }
    records.push({
      ...record,
      id: kind === 'comment' ? record.uuid : record.id,
      discussion_kind: kind,
      note_id: note.id,
      comment_id: kind === 'comment' ? record.uuid : null,
      deal_id: note.deal_id,
      deal: note.deal,
      user: row(record.user) ? record.user : users.get(String(record.user_id)) ?? null,
      mentioned_users: mentionedUsers,
    })
    state.matched_total += 1
  }
  const advanceNote = () => {
    state.note_index += 1
    state.phase = 'note'
    state.comment_cursor = null
    state.comment_index = 0
    commentPage = null
  }

  while (records.length < Number(count)) {
    if (!notePage) {
      if (pages >= MAX_DISCUSSION_PAGES_PER_SLICE) break
      notePage = await input.readPage(input.operation.key, parameters, state.note_cursor)
      lastPage = notePage
      pages += 1
    }
    if (state.note_index >= notePage.records.length) {
      const next = nextCursor(notePage)
      if (next === null) { exhausted = true; break }
      if (next === state.note_cursor) throw new Error('Pipedrive note pagination did not advance')
      state.note_cursor = next
      state.note_index = 0
      notePage = null
      commentFirstPages.clear()
      continue
    }
    const note = notePage.records[state.note_index]!
    // Every deal remains in scope regardless of its owner. Non-deal notes are outside this read.
    if (note.deal_id === null || note.deal_id === undefined) { advanceNote(); continue }
    if (state.phase === 'note') {
      emit(note, note, 'note')
      state.phase = 'comments'
      if (records.length >= Number(count)) break
    }
    if (!commentPage) {
      commentPage = commentFirstPages.get(state.note_index) ?? null
      commentFirstPages.delete(state.note_index)
      if (!commentPage && state.comment_cursor === null && state.comment_index === 0) {
        const indices: number[] = []
        const batchSize = Math.min(COMMENT_READ_CONCURRENCY,
          MAX_DISCUSSION_PAGES_PER_SLICE - pages, Number(count) - records.length)
        for (let index = state.note_index; index < notePage.records.length && indices.length < batchSize; index += 1) {
          const candidate = notePage.records[index]!
          if (candidate.deal_id !== null && candidate.deal_id !== undefined && !commentFirstPages.has(index)) indices.push(index)
        }
        const firstPages = await Promise.all(indices.map(async (index) => ({ index,
          page: await input.readPage(composition.comments_operation,
            { id: notePage!.records[index]!.id, limit: PAGE_SIZE }, null),
        })))
        pages += firstPages.length
        for (const first of firstPages) commentFirstPages.set(first.index, first.page)
        commentPage = commentFirstPages.get(state.note_index) ?? null
        commentFirstPages.delete(state.note_index)
      }
      if (!commentPage) {
        if (pages >= MAX_DISCUSSION_PAGES_PER_SLICE) break
        // A next page of this note depends on its preceding provider cursor.
        commentPage = await input.readPage(composition.comments_operation,
          { id: note.id, limit: PAGE_SIZE }, state.comment_cursor)
        pages += 1
      }
      lastPage = commentPage
    }
    while (state.comment_index < commentPage.records.length && records.length < Number(count)) {
      emit(commentPage.records[state.comment_index]!, note, 'comment')
      state.comment_index += 1
    }
    if (state.comment_index < commentPage.records.length) break
    const next = nextCursor(commentPage)
    if (next !== null) {
      if (next === state.comment_cursor) throw new Error('Pipedrive comment pagination did not advance')
      state.comment_cursor = next
      state.comment_index = 0
      commentPage = null
    } else {
      advanceNote()
    }
  }
  if (!lastPage) throw new Error('Pipedrive discussion read returned no page')
  return {
    page: lastPage, records, has_more: !exhausted,
    continuation: exhausted ? null : { kind: 'provider_cursor', value: CURSOR_PREFIX + JSON.stringify(state) },
    total: {
      count: state.matched_total, kind: exhausted ? 'exact' : 'lower_bound',
      scope: mentionedUserId === null ? 'deal_notes_and_comments' : 'mentioned_deal_notes_and_comments',
      mentioned_user_id: mentionedUserId,
      // A numeric mention target is not evidence of who is connected to this account.
      ...(wanted === 'me' && mentionedUserId !== null ? { connected_user_id: mentionedUserId } : {}),
    },
  }
}
