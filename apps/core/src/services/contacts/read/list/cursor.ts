import { createHash, createHmac, timingSafeEqual } from 'node:crypto'

export type ContactListSort =
  | 'name'
  | 'last_name'
  | 'updated'
  | 'last_contact'
  | 'company'
  | 'volume'
export type ContactListOrder = 'asc' | 'desc'

interface ContactListCursorPayload {
  v: 1
  fingerprint: string
  revision: string
  sort: ContactListSort
  order: ContactListOrder
  key: string
  id: string
  expires: number
}

export class ContactListCursorError extends Error {
  constructor(readonly code: 'invalid_cursor' | 'stale_cursor') {
    super(code)
  }
}

export function contactListQueryFingerprint(input: unknown): string {
  return createHash('sha256').update(JSON.stringify(input)).digest('hex')
}

export function encodeContactListCursor(
  binding: {
    fingerprint: string
    revision: string
    sort: ContactListSort
    order: ContactListOrder
    key: string
    id: string
  },
  secret: Buffer,
  now = Date.now()
): string {
  if (secret.length < 32) throw new Error('Contact list cursor secret must be at least 32 bytes')
  const payload: ContactListCursorPayload = {
    v: 1,
    ...binding,
    expires: now + 15 * 60_000,
  }
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

export function decodeContactListCursor(
  token: string,
  expected: {
    fingerprint: string
    revision: string
    sort: ContactListSort
    order: ContactListOrder
  },
  secret: Buffer,
  now = Date.now()
): { key: string; id: string } {
  const cursor = verifyContactListCursor(token, expected, secret, now)
  if (cursor.revision !== expected.revision) throw new ContactListCursorError('stale_cursor')
  return { key: cursor.key, id: cursor.id }
}

/**
 * Everything `decodeContactListCursor` checks except the dataset revision, which it returns
 * instead. For a reader that derives the revision in the same statement as the page it bounds:
 * it must still reject the page as `stale_cursor` when the returned revision differs.
 */
export function verifyContactListCursor(
  token: string,
  expected: {
    fingerprint: string
    sort: ContactListSort
    order: ContactListOrder
  },
  secret: Buffer,
  now = Date.now()
): { key: string; id: string; revision: unknown } {
  const [body, signature, extra] = token.split('.')
  if (!body || !signature || extra || body.length > 4096 || secret.length < 32) {
    throw new ContactListCursorError('invalid_cursor')
  }
  const supplied = Buffer.from(signature, 'base64url')
  const actual = createHmac('sha256', secret).update(body).digest()
  if (supplied.length !== actual.length || !timingSafeEqual(supplied, actual)) {
    throw new ContactListCursorError('invalid_cursor')
  }
  let payload: ContactListCursorPayload
  try {
    payload = JSON.parse(
      Buffer.from(body, 'base64url').toString('utf8')
    ) as ContactListCursorPayload
  } catch {
    throw new ContactListCursorError('invalid_cursor')
  }
  if (
    !payload ||
    payload.v !== 1 ||
    payload.fingerprint !== expected.fingerprint ||
    payload.sort !== expected.sort ||
    payload.order !== expected.order ||
    typeof payload.key !== 'string' ||
    !/^[0-9a-f-]{36}$/i.test(payload.id) ||
    !Number.isFinite(payload.expires) ||
    payload.expires <= now
  ) {
    throw new ContactListCursorError('invalid_cursor')
  }
  return { key: payload.key, id: payload.id, revision: payload.revision }
}
