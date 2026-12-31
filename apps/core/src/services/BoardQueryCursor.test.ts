import { createHmac } from 'node:crypto'
import { describe, expect, it } from 'vitest'

import {
  BOARD_QUERY_CURSOR_MAX_TOKEN_LENGTH,
  BoardQueryCursorConfigurationError,
  BoardQueryCursorError,
  assertBoardQueryCursorFence,
  decodeBoardQueryCursor,
  encodeBoardQueryCursor,
  type BoardQueryCursorClaims,
  type BoardQueryCursorFence,
} from './BoardQueryCursor'

const secret = Buffer.alloc(32, 7)
const now = Date.parse('2026-09-24T18:00:00.000Z')

function claims(overrides: Partial<BoardQueryCursorClaims> = {}): BoardQueryCursorClaims {
  return {
    version: 1,
    tenant_id: '11111111-1111-4111-8111-111111111111',
    principal_id: '22222222-2222-4222-8222-222222222222',
    tenant_role: 'user',
    is_platform_admin: false,
    board_id: '33333333-3333-4333-8333-333333333333',
    query_fingerprint: '0123abcd',
    schema_revision: '4',
    view_id: '44444444-4444-4444-8444-444444444444',
    view_revision: '9',
    access_epoch: null,
    data_epoch: null,
    data_digest: `${'a'.repeat(32)}:12`,
    window_anchor: '2026-09-24T18:00:00.000Z',
    grouping_key: null,
    issued_at_ms: now,
    expires_at_ms: now + 300_000,
    page_state: {
      version: 1,
      query_fingerprint: '0123abcd',
      sort_values: [{ t: 'z' }, { t: 's', v: 'open' }],
      object_ref_id: '55555555-5555-4555-8555-555555555555',
    },
    ...overrides,
  }
}

function fence(value: BoardQueryCursorClaims): BoardQueryCursorFence {
  return {
    tenant_id: value.tenant_id,
    principal_id: value.principal_id,
    tenant_role: value.tenant_role,
    is_platform_admin: value.is_platform_admin,
    board_id: value.board_id,
    query_fingerprint: value.query_fingerprint,
    schema_revision: value.schema_revision,
    view_id: value.view_id,
    view_revision: value.view_revision,
    access_epoch: value.access_epoch,
    data_epoch: value.data_epoch,
    data_digest: value.data_digest,
    window_anchor: value.window_anchor,
    grouping_key: value.grouping_key,
  }
}

function signRaw(value: unknown): string {
  const body = Buffer.from(JSON.stringify(value), 'utf8').toString('base64url')
  return `${body}.${createHmac('sha256', secret).update(body).digest('base64url')}`
}

describe('Board-owned signed query cursor codec', () => {
  it('round-trips strict claims and preserves validated compiler page state', () => {
    const value = claims()
    const decoded = decodeBoardQueryCursor(encodeBoardQueryCursor(value, secret), secret, now)
    expect(decoded).toEqual(value)
    expect(assertBoardQueryCursorFence(decoded, fence(value))).toEqual(value.page_state)
  })

  it('serializes structurally equal claims canonically regardless of insertion order', () => {
    const value = claims()
    const reversed = Object.fromEntries(Object.entries(value).reverse()) as BoardQueryCursorClaims
    expect(encodeBoardQueryCursor(reversed, secret)).toBe(encodeBoardQueryCursor(value, secret))
  })

  it('refuses tampering, malformed tokens, unknown claims, and non-canonical bodies', () => {
    const token = encodeBoardQueryCursor(claims(), secret)
    const tampered = `${token.slice(0, -1)}${token.endsWith('A') ? 'B' : 'A'}`
    const withUnknown = signRaw({ ...claims(), unexpected: true })
    const nonCanonical = signRaw(claims())
    for (const candidate of ['', 'abc', 'abc.def.extra', tampered, withUnknown, nonCanonical]) {
      expect(() => decodeBoardQueryCursor(candidate, secret, now)).toThrowError(
        expect.objectContaining({ code: 'CURSOR_INVALID' }) as Error
      )
    }
  })

  it('refuses weak or unavailable signing material and bounded-token overflow', () => {
    expect(() => encodeBoardQueryCursor(claims(), Buffer.alloc(31))).toThrowError(
      BoardQueryCursorConfigurationError
    )
    expect(() => decodeBoardQueryCursor('x.y', Buffer.alloc(0), now)).toThrowError(
      BoardQueryCursorConfigurationError
    )
    expect(() =>
      decodeBoardQueryCursor('a'.repeat(BOARD_QUERY_CURSOR_MAX_TOKEN_LENGTH + 1), secret, now)
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_INVALID' }) as Error)
  })

  it('reports expiry distinctly from an invalid token', () => {
    const value = claims({ issued_at_ms: now - 300_000, expires_at_ms: now - 1 })
    expect(() =>
      decodeBoardQueryCursor(encodeBoardQueryCursor(value, secret), secret, now)
    ).toThrowError(expect.objectContaining({ code: 'CURSOR_EXPIRED', statusCode: 400 }) as Error)
  })

  it.each([
    ['tenant_id', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'],
    ['principal_id', 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'],
    ['tenant_role', 'viewer'],
    ['is_platform_admin', true],
    ['board_id', 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'],
    ['query_fingerprint', 'ffffffff'],
    ['schema_revision', '5'],
    ['view_id', 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'],
    ['view_revision', '10'],
    ['data_digest', `${'b'.repeat(32)}:12`],
    ['grouping_key', '["ready"]'],
    ['window_anchor', '2026-09-24T18:00:01.000Z'],
  ] as const)('reports %s mismatch as QUERY_SNAPSHOT_STALE', (key, changed) => {
    const value = claims()
    expect(() =>
      assertBoardQueryCursorFence(value, { ...fence(value), [key]: changed })
    ).toThrowError(
      expect.objectContaining({ code: 'QUERY_SNAPSHOT_STALE', statusCode: 409 }) as Error
    )
  })

  it('keeps a Board cursor valid while its own rows are unchanged and stale once they change', () => {
    const value = claims()
    // A Board cursor carries no tenant epochs, so a write elsewhere in the tenant cannot reach it.
    expect(value.access_epoch).toBeNull()
    expect(value.data_epoch).toBeNull()
    expect(assertBoardQueryCursorFence(value, fence(value))).toBe(value.page_state)
    const otherRows = { ...fence(value), data_digest: `${'a'.repeat(32)}:13` }
    expect(() => assertBoardQueryCursorFence(value, otherRows)).toThrowError(
      expect.objectContaining({ code: 'QUERY_SNAPSHOT_STALE', statusCode: 409 }) as Error
    )
  })

  it('rejects a signed claim whose page state omits the final object_ref id', () => {
    const value = claims()
    const invalid = { ...value, page_state: { ...value.page_state, object_ref_id: undefined } }
    expect(() => decodeBoardQueryCursor(signRaw(invalid), secret, now)).toThrowError(
      BoardQueryCursorError
    )
  })
})
