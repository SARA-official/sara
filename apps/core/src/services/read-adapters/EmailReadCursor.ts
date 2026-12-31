import { createHash } from 'node:crypto'

/** Routing hint only. The selected email reader still verifies the signed token, actor and selectors. */
export function emailCursorShapeHint(token: string): string | undefined {
  try {
    const body = JSON.parse(Buffer.from(token.split('.')[1] ?? '', 'base64url').toString('utf8'))
    return typeof body?.s === 'string' ? body.s : undefined
  } catch {
    return undefined
  }
}

/** The mails one walk already handed out, as fixed-length keys. Server-only, never a caller's claim. */
export type DeliveredMail = ReadonlySet<string>
export const DELIVERED_MAIL_KEY_LENGTH = 8
/** A list of workstreams can name one mail twice, so there the workstream is the entry. */
export function deliveredMailKey(record: Record<string, unknown>): string {
  const workstream = record.workstream as { ref?: unknown } | null | undefined
  return createHash('sha256').update(String(workstream?.ref ?? record.ref)).digest('base64url').slice(0, DELIVERED_MAIL_KEY_LENGTH)
}

export interface ResumedMailOrder {
  /** Delivered mails that are still in the list. They stand first, so this is also the next offset. */
  shown: number
  /** Not delivered, but ranked before a delivered one: new or changed since the earlier page. */
  ahead: number
  /** Delivered, but no longer in the list. */
  gone: number
  revision: string
}

/**
 * The next page of a list that changed since its last page: what was delivered goes to the front, the rest
 * keeps its order. The offset of a page then again separates shown from not shown.
 */
export function resumeMailOrder<T>(items: T[], record: (item: T) => Record<string, unknown>, delivered: DeliveredMail, revision: string): { items: T[] } & ResumedMailOrder {
  const shown: T[] = [], left: T[] = []
  let ahead = 0
  for (const item of items) {
    if (delivered.has(deliveredMailKey(record(item)))) { shown.push(item); ahead = left.length }
    else left.push(item)
  }
  return { items: [...shown, ...left], shown: shown.length, ahead, gone: delivered.size - shown.length,
    // A position in this order only holds with the same delivered mails. It never passes for one in the plain order.
    revision: createHash('sha256').update(`${revision}\0resumed\0${shown.length}`).digest('hex') }
}

export function resumedMailNotes({ ahead, gone }: Pick<ResumedMailOrder, 'ahead' | 'gone'>, noun = 'mail'): string[] {
  return [
    ...(ahead ? [`New or changed since the earlier page: ${ahead} matching ${ahead === 1 ? noun + ' ranks' : noun + 's rank'} before ${noun}s already shown. ${ahead === 1 ? 'It comes' : 'They come'} first here.`] : []),
    ...(gone ? [`${gone} ${gone === 1 ? noun : noun + 's'} shown earlier no longer ${gone === 1 ? 'matches' : 'match'} or can no longer be read.`] : []),
  ]
}
