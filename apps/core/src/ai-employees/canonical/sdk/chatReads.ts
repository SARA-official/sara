// Domain shortcuts compile to the same pinned workspace reads as the direct broker.
// This module owns selectors only. Identity, paging and disclosure stay in the host.
import { z } from 'zod'

const nextCursor = z.string().min(1).optional()
export const mailSender = z.string().trim().min(1)
export const mailView = z.enum(['headers', 'original'])
export const changeStore = z.enum(['knowledge', 'topics', 'background_texts', 'tasks', 'notes', 'development'])

export const mailHeaderFields = ['ref', 'from_name', 'from_email_norm', 'subject', 'direction', 'message_kind',
  'received_at', 'received_at_local', 'sent_at', 'sent_at_local', 'effective_at', 'effective_at_local', 'time_kind']

export const chatReadOperations = [
  {
    name: 'mail.latest',
    description: 'Newest inbound mail from a sender. Use view="headers" for dates. Use view="original" (default) for content and separate body coverage.',
    schema: z.union([
      z.strictObject({ from: mailSender, view: mailView.optional(), nextCursor }),
      z.strictObject({ from: mailSender, view: z.literal('original').optional(), include_latest_body: z.literal(true), nextCursor }),
    ]),
  },
  {
    name: 'knowledge.search',
    description: 'Find current knowledge matching a question by wording and meaning. Use category dev for development knowledge.',
    schema: z.strictObject({ question: z.string().trim().min(1), category: z.literal('dev').optional(), nextCursor }),
  },
  {
    name: 'knowledge.changes',
    description: 'Read the change digest in [from, to), using ISO timestamps. For a period through now pass to:"now", which means the time of the current user message. Include development in stores to read engineering changes. count sets the entries per page.',
    schema: z.strictObject({ from: z.string().min(1), to: z.string().min(1), stores: z.array(changeStore).optional(),
      count: z.number().int().positive().optional(), nextCursor }),
  },
] as const

// Keep the caller's progress text in the dispatch payload, but never use it
// to identify a page. Each distinct selector set still needs a unique cursor.
export function chatReadScope({ status_message: _progress, ...selectors }: Record<string, unknown>) {
  return { entity: String(selectors.domain), selectors }
}

const timeWindows = ['date_range', 'time_range', 'due_range']

// "now" is the stored time of the current user message, not a clock reading, so
// every continuation of the turn resolves to the same selectors. Every read
// accepts it in each bound of its existing time window.
export function resolveNow(read: unknown, messageSentAt: string | undefined): unknown {
  if (!read || typeof read !== 'object' || Array.isArray(read)) return read
  const resolved = Object.entries(read).map(([key, window]) => {
    if (!timeWindows.includes(key) || !window || typeof window !== 'object') return [key, window]
    return [key, Object.fromEntries(Object.entries(window).map(([bound, value]) => {
      if (value !== 'now') return [bound, value]
      if (!messageSentAt) throw new Error('SDK_MESSAGE_TIME_UNAVAILABLE')
      return [bound, messageSentAt]
    }))]
  })
  return Object.fromEntries(resolved)
}

/** The same resolution for one direct workspace_read call with one or several reads. */
export function resolveNowInReads(args: Record<string, unknown>, messageSentAt: string | undefined) {
  const read = resolveNow(args, messageSentAt) as Record<string, unknown>
  return Array.isArray(read.reads) ? { ...read, reads: read.reads.map(item => resolveNow(item, messageSentAt)) } : read
}

/** Input was validated against the pinned shortcut schema. The native reader validates the resulting selectors. */
export function chatReadSelectors(name: string, args: Record<string, unknown>, messageSentAt?: string): Record<string, unknown> | undefined {
  switch (name) {
    case 'mail.latest': {
      const from = (args.from as string).trim()
      const participant = z.email().safeParse(from).success ? { email: from } : { name: from }
      return {
        domain: 'email', read_mode: 'list', answer_contract: 'fact', order_by: 'newest_first',
        participants: [{ ...participant, role: 'sender' }], direction: 'inbound', count: 1,
        ...(args.view === 'headers' ? {} : { include_latest_body: true }),
      }
    }
    case 'knowledge.search':
      return {
        domain: 'knowledge', read_mode: 'search', answer_contract: 'list', question: args.question,
        ...(args.category ? { category: args.category } : {}),
      }
    case 'knowledge.changes':
      return resolveNow({
        domain: 'current_state', read_mode: 'changes_digest', answer_contract: 'list',
        date_range: { from: args.from, to: args.to }, ...(args.stores ? { stores: args.stores } : {}),
        ...(args.count ? { count: args.count } : {}),
      }, messageSentAt) as Record<string, unknown>
  }
}
