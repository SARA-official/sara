import { createHmac } from 'node:crypto'

import {
  type CompiledQuery,
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
} from 'kysely'
import { afterEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../../config/database'
import type { DocumentWorkspaceReadInput } from './DocumentReadAdapter'
import {
  openServerReadCheckpoint,
  serverReadCheckpoint,
  decodeReadCursor,
  decodeReadOffsetCursor,
  encodeReadCursor,
  encodeReadOffsetCursor,
  READ_CURSOR_TEST_KEY_MATERIAL,
  READ_CURSOR_TTL_MS,
  readCursorBinding,
  readCursorExpiresAt,
  ReadAdapterRequestError,
  type ReadCursorBindingClaims,
  type ReadCursorRefusalReason,
  ReadCursorStaleError,
} from './ReadAdapter'
import { WorkspaceDocumentReadGateway } from './WorkspaceDocumentReadGateway'

/*
 * The shared continuation codec, attacked directly.
 *
 * Every paged workspace read (task, document, email sender recency, knowledge) mints and verifies
 * its token here, so this file is where "a token is authenticated, bound, expiring and never a
 * licence" is proven once, against the codec itself; the adapter suites prove each consumer
 * reaches it. Acceptance ids: A:G11 (revision change is a restart), A:G12 (altered or foreign
 * tokens are a typed refusal without content, with a same-snapshot positive control), AR04-AC02.
 *
 * All identifiers and key material below are documented, non-secret test values.
 */

const TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const ACTOR = '10000000-0000-4000-8000-000000000001'
const OTHER_ACTOR = '10000000-0000-4000-8000-000000000002'
const ROW_ID = '20000000-0000-4000-8000-000000000001'
const MOVED_ROW_ID = '20000000-0000-4000-8000-000000000099'
const AT = '2026-08-23T16:00:00.000Z'
const NOW = Date.parse('2026-09-25T08:00:00.000Z')

const claims: ReadCursorBindingClaims = {
  scope: { tenantId: TENANT, actorId: ACTOR },
  adapter: 'email',
  shape: 'email.sender_recency',
  binding: readCursorBinding(['nora', 'newest_first']),
}

function mint(overrides: Partial<ReadCursorBindingClaims> = {}): string {
  return encodeReadCursor({ ...claims, ...overrides, position: { at: AT, id: ROW_ID }, now: NOW })
}

function open(token: string, overrides: Partial<ReadCursorBindingClaims> & { now?: number } = {}) {
  return decodeReadCursor({
    ...claims,
    token,
    field: 'email_cursor',
    now: NOW + 1_000,
    ...overrides,
  })
}

function refusal(action: () => unknown): ReadCursorStaleError {
  try {
    action()
  } catch (error) {
    expect(error).toBeInstanceOf(ReadCursorStaleError)
    return error as ReadCursorStaleError
  }
  throw new Error('the token was accepted')
}

/** Rewrite the body and keep the original MAC: what an editor of a base64url token can do. */
function reseal(token: string, edit: (body: Record<string, unknown>) => void): string {
  const [format, body, mac] = token.split('.')
  const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8')) as Record<
    string,
    unknown
  >
  edit(decoded)
  return `${format}.${Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url')}.${mac}`
}

afterEach(() => {
  vi.unstubAllEnvs()
})

describe('read cursor: the same-snapshot positive control', () => {
  it('resumes its own keyset token for the same tenant, actor, adapter, view and question', () => {
    expect(open(mint())).toEqual({ at: AT, id: ROW_ID })
  })

  it('resumes its own offset token, with the offset and the code point it was minted at', () => {
    const token = encodeReadOffsetCursor({
      ...claims,
      adapter: 'knowledge',
      shape: 'knowledge.object_page',
      revision: 'page-revision-1',
      position: { offset: 7, character: 120 },
      now: NOW,
    })
    expect(
      decodeReadOffsetCursor({
        ...claims,
        adapter: 'knowledge',
        shape: 'knowledge.object_page',
        revision: 'page-revision-1',
        token,
        field: 'knowledge_cursor',
        now: NOW,
      })
    ).toEqual({ offset: 7, character: 120 })
  })

  it('is v1.<body>.<mac> and names no tenant or actor in its body', () => {
    const token = mint()
    const [format, body, mac, extra] = token.split('.')
    expect(format).toBe('v1')
    expect(extra).toBeUndefined()
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/)
    const decoded = Buffer.from(body!, 'base64url').toString('utf8')
    expect(decoded).not.toContain(TENANT)
    expect(decoded).not.toContain(ACTOR)
  })
})

describe('A:G12 / AR04-AC02: an altered token is refused, not resumed', () => {
  it('refuses a moved position under an unchanged question binding (the measured gap)', () => {
    const moved = reseal(mint(), (body) => {
      body.p = { at: AT, id: MOVED_ROW_ID }
    })
    expect(refusal(() => open(moved)).reason).toBe('unverified')
  })

  it.each([
    ['adapter', (body: Record<string, unknown>) => (body.a = 'task')],
    ['view', (body: Record<string, unknown>) => (body.s = 'task.due_scan')],
    ['question binding', (body: Record<string, unknown>) => (body.b = 'ffffffffffffffff')],
    ['revision', (body: Record<string, unknown>) => (body.r = 'some-other-revision')],
    ['expiry', (body: Record<string, unknown>) => (body.e = NOW + 365 * 24 * 60 * 60_000)],
  ])(
    'refuses an edited %s field even though the MAC is the one this read issued',
    (_name, edit) => {
      expect(refusal(() => open(reseal(mint(), edit))).reason).toBe('unverified')
    }
  )

  it('refuses an edited MAC and a non-canonical spelling of the right MAC', () => {
    const token = mint()
    const [format, body, mac] = token.split('.')
    const flipped = `${mac!.slice(0, 10)}${mac![10] === 'A' ? 'B' : 'A'}${mac!.slice(11)}`
    expect(refusal(() => open(`${format}.${body}.${flipped}`)).reason).toBe('unverified')
    expect(refusal(() => open(`${format}.${body}.${mac!.slice(0, -3)}`)).reason).toBe('unverified')
    // 43 base64url characters carry 256 bits and two spare bits; a token that only differs in
    // those spare bits decodes to the same bytes and is still not the token this read issued.
    const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
    const last = alphabet.indexOf(mac!.at(-1)!)
    const spare = `${mac!.slice(0, -1)}${alphabet[last + 1]}`
    expect(Buffer.from(spare, 'base64url')).toEqual(Buffer.from(mac!, 'base64url'))
    expect(refusal(() => open(`${format}.${body}.${spare}`)).reason).toBe('malformed')
  })

  it('refuses a MAC made with the raw signing secret: the cursor key is purpose-derived', () => {
    const token = mint()
    const [format, body] = token.split('.')
    const rawSecretMac = createHmac('sha256', READ_CURSOR_TEST_KEY_MATERIAL)
      .update(`${format}.${body}`, 'utf8')
      .update('\u0000', 'utf8')
      .update(JSON.stringify([TENANT, ACTOR]), 'utf8')
      .digest('base64url')
    expect(rawSecretMac).not.toBe(token.split('.')[2])
    expect(refusal(() => open(`${format}.${body}.${rawSecretMac}`)).reason).toBe('unverified')
  })

  it('refuses a token minted under a different signing secret', () => {
    const token = mint()
    vi.stubEnv('JWT_SECRET', 'documented-non-secret-rotation-test-value-000000000000')
    expect(refusal(() => open(token)).reason).toBe('unverified')
  })
})

describe('A:G12 / AR04-AC02: a foreign token is refused before it names anything', () => {
  it.each([
    ['another tenant', { scope: { tenantId: OTHER_TENANT, actorId: ACTOR } }, 'unverified'],
    ['another actor', { scope: { tenantId: TENANT, actorId: OTHER_ACTOR } }, 'unverified'],
    ['another adapter', { adapter: 'task' as const }, 'view_mismatch'],
    ['another view', { shape: 'email.ranked_search' }, 'view_mismatch'],
    [
      'another question',
      { binding: readCursorBinding(['martin', 'newest_first']) },
      'query_mismatch',
    ],
  ] satisfies Array<[string, Partial<ReadCursorBindingClaims>, ReadCursorRefusalReason]>)(
    'refuses a token presented under %s',
    (_name, presented, reason) => {
      const token = mint()
      const error = refusal(() => open(token, presented))
      expect(error.reason).toBe(reason)
      expect(error.code).toBe('stale_cursor')
      expect(error).toBeInstanceOf(ReadAdapterRequestError)
      expect(error.field).toBe('email_cursor')
      // No content, no identity and no position leaks through the refusal.
      for (const leaked of [token, TENANT, OTHER_TENANT, ACTOR, OTHER_ACTOR, ROW_ID, AT]) {
        expect(error.message).not.toContain(leaked)
      }
    }
  )
})

describe('A:G11: a changed source is a restart, never a mixed walk', () => {
  it('refuses a token minted on an earlier revision of the same source', () => {
    const token = mint({ revision: 'revision-1' })
    expect(open(token, { revision: 'revision-1' })).toEqual({ at: AT, id: ROW_ID })
    const error = refusal(() => open(token, { revision: 'revision-2' }))
    expect(error.reason).toBe('revision_changed')
    expect(error.message).toMatch(/earlier revision/)
    // A revision-free read does not accept a revision-bound token either, nor the reverse.
    expect(refusal(() => open(token)).reason).toBe('revision_changed')
    expect(refusal(() => open(mint(), { revision: 'revision-1' })).reason).toBe('revision_changed')
  })
})

describe('retention: an expired token is a typed restart, never an empty last page', () => {
  it.each([claims, { ...claims, adapter: 'chat' as const, shape: 'chat.thread_recency' }])(
    'keeps $shape across turns without relaxing scope or revision checks', view => {
      const token = mint(view)
      const later = { ...view, now: NOW + 48 * READ_CURSOR_TTL_MS }
      expect(open(token, later)).toEqual({ at: AT, id: ROW_ID })
      expect(readCursorExpiresAt(token, view.scope)).toBeNull()
      expect(refusal(() => open(token, { ...later, scope: { ...view.scope, actorId: OTHER_ACTOR } })).reason).toBe('unverified')
      expect(refusal(() => open(token, { ...later, binding: 'different' })).reason).toBe('query_mismatch')
      expect(refusal(() => open(token, { ...later, revision: 'new' })).reason).toBe('revision_changed')
    })

  it('accepts a task token until its expiry and refuses it from then on', () => {
    const view = { adapter: 'task' as const, shape: 'task.due_scan' }
    const token = mint(view)
    expect(open(token, { ...view, now: NOW + READ_CURSOR_TTL_MS - 1 })).toEqual({ at: AT, id: ROW_ID })
    const error = refusal(() => open(token, { ...view, now: NOW + READ_CURSOR_TTL_MS }))
    expect(error.reason).toBe('expired')
    expect(error.message).toMatch(/has expired/)
  })
})

describe('legacy and malformed tokens: base64 and a public hash are never authentication', () => {
  it('refuses a pre-v1 unsigned token even when it carries the exact question binding', () => {
    // Everything in it is computable by anyone: the binding is a public SHA-256 prefix.
    const legacy = Buffer.from(
      JSON.stringify({ v: 1, s: claims.shape, b: claims.binding, at: AT, id: MOVED_ROW_ID }),
      'utf8'
    ).toString('base64url')
    const error = refusal(() => open(legacy))
    expect(error.reason).toBe('legacy')
    expect(error.message).toMatch(/omit it to start over/)
  })

  it.each([
    ['an empty string', ''],
    ['free text', 'not-a-token-this-read-issued'],
    ['a two-part token', 'eyJ2IjoxfQ.abc'],
    ['a four-part token', `${'v1.a.b'}.c`],
    ['an unknown version', 'v2.eyJ2IjoxfQ.YWJj'],
    ['a non-base64url body', 'v1.{"a":1}.YWJj'],
    ['an oversized token', `v1.${'a'.repeat(5000)}.YWJj`],
  ])('refuses %s as malformed', (_name, token) => {
    expect(refusal(() => open(token)).reason).toBe('malformed')
  })

  it('refuses an authenticated token whose position is the wrong kind for the reader', () => {
    const offsetToken = encodeReadOffsetCursor({
      ...claims,
      position: { offset: 1, character: 0 },
      now: NOW,
    })
    expect(refusal(() => open(offsetToken)).reason).toBe('malformed')
  })
})

describe('key source', () => {
  it('refuses to mint when no signing secret is configured outside the test runner', () => {
    vi.stubEnv('JWT_SECRET', '')
    vi.stubEnv('SUPABASE_JWT_SECRET', '')
    vi.stubEnv('SUPABASE_SERVICE_ROLE_KEY', '')
    vi.stubEnv('VITEST', '')
    expect(() => mint()).toThrow('Read cursor signing secret is not configured.')
  })
})

/*
 * Compatibility for a consumer that has no adapter suite of its own over the real gateway: the
 * document enumeration mints and verifies through the same codec, bound to tenant and actor.
 */
describe('document.enumeration: the shared codec, through the real gateway', () => {
  function recordingDb(responses: Array<{ rows: unknown[] }>) {
    const queries: CompiledQuery[] = []
    const queue = [...responses]
    const driver = new DummyDriver()
    driver.acquireConnection = async () =>
      ({
        executeQuery: async (query: CompiledQuery) => {
          queries.push(query)
          return queue.shift() ?? { rows: [] }
        },
        // eslint-disable-next-line require-yield
        streamQuery: async function* () {
          throw new Error('streaming is not used by document reads')
        },
      }) as never
    return {
      db: new Kysely<Database>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (db) => new PostgresIntrospector(db),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      }),
      queries,
    }
  }

  function asset(index: number) {
    return {
      id: `3000000${index}-0000-4000-8000-000000000001`,
      title: `Dokument ${index}`,
      description: null,
      original_filename: `dokument-${index}.pdf`,
      mime: 'application/pdf',
      size_bytes: 1024,
      status: 'ready',
      owner_id: ACTOR,
      created_at: new Date(`2026-08-2${index}T09:00:00.000Z`),
      updated_at: new Date(`2026-08-2${index}T09:00:00.000Z`),
    }
  }

  function enumeration(
    overrides: Partial<DocumentWorkspaceReadInput> = {}
  ): DocumentWorkspaceReadInput {
    return {
      domain: 'document',
      tenantId: TENANT,
      userId: ACTOR,
      answerContract: 'list',
      readMode: 'enumeration',
      count: 2,
      ...overrides,
    } as DocumentWorkspaceReadInput
  }

  async function firstPageToken(): Promise<string> {
    const { db } = recordingDb([
      // The reader's mailbox-access lookup runs first: no active mailbox.
      { rows: [] },
      { rows: [asset(3), asset(2), asset(1)] },
      { rows: [{ non_ready: 0 }] },
      { rows: [{ matched: 3 }] },
    ])
    const result = await new WorkspaceDocumentReadGateway(db).enumeration(enumeration())
    expect(result.continuation.token).toBeTruthy()
    return result.continuation.token!
  }

  it('resumes its own token and runs the keyset from the verified position', async () => {
    const token = await firstPageToken()
    const { db, queries } = recordingDb([
      { rows: [] },
      { rows: [asset(1)] },
      { rows: [{ non_ready: 0 }] },
      { rows: [{ matched: 1 }] },
    ])
    const second = await new WorkspaceDocumentReadGateway(db).enumeration(
      enumeration({ cursor: token })
    )
    expect(second.records).toHaveLength(1)
    const page = queries.find((query) => query.sql.includes('ORDER BY a.created_at DESC'))
    expect(page!.sql).toContain('(a.created_at, a.id) <')
    expect(page!.parameters).toContain(asset(2).id)
  })

  it.each([
    ['another actor', { userId: OTHER_ACTOR }, 'unverified'],
    ['another tenant', { tenantId: OTHER_TENANT }, 'unverified'],
    ['another question', { filters: { status: 'all' } }, 'query_mismatch'],
  ] satisfies Array<[string, Partial<DocumentWorkspaceReadInput>, ReadCursorRefusalReason]>)(
    'refuses the token under %s before any statement runs',
    async (_name, presented, reason) => {
      const token = await firstPageToken()
      const { db, queries } = recordingDb([])
      const refused = await new WorkspaceDocumentReadGateway(db)
        .enumeration(enumeration({ ...presented, cursor: token }))
        .then(
          () => null,
          (error: unknown) => error
        )
      expect(refused).toBeInstanceOf(ReadCursorStaleError)
      expect((refused as ReadCursorStaleError).reason).toBe(reason)
      expect((refused as ReadCursorStaleError).field).toBe('document_cursor')
      expect(queries).toEqual([])
    }
  )

  it('refuses a task token presented as a document cursor', async () => {
    const taskToken = encodeReadCursor({
      scope: { tenantId: TENANT, actorId: ACTOR },
      adapter: 'task',
      shape: 'task.due_scan',
      binding: 'anything',
      position: { at: AT, id: ROW_ID },
    })
    const { db, queries } = recordingDb([])
    await expect(
      new WorkspaceDocumentReadGateway(db).enumeration(enumeration({ cursor: taskToken }))
    ).rejects.toMatchObject({ code: 'stale_cursor', reason: 'view_mismatch' })
    expect(queries).toEqual([])
  })
})


describe('server read checkpoints are positions, not public continuation grants', () => {
  it('retains a bound position after public expiry without accepting the expired token', () => {
    const view = { ...claims, shape: 'mailbox_ui.v1' }
    const checkpoint = serverReadCheckpoint(view, { at: AT, id: ROW_ID })
    expect(refusal(() => open(mint(view), { ...view, now: NOW + READ_CURSOR_TTL_MS + 1 })).reason).toBe('expired')
    expect(openServerReadCheckpoint(view, checkpoint, 'email_cursor')).toEqual({ at: AT, id: ROW_ID })
    for (const other of [
      { ...view, scope: { ...claims.scope, actorId: OTHER_ACTOR } },
      { ...view, scope: { ...claims.scope, tenantId: OTHER_TENANT } },
      { ...view, binding: readCursorBinding(['different window']) },
      { ...view, shape: 'different shape' },
    ]) expect(refusal(() => openServerReadCheckpoint(other, checkpoint, 'email_cursor')).reason).toBe('query_mismatch')
    expect(refusal(() => openServerReadCheckpoint({ ...view, revision: 'changed' }, checkpoint, 'email_cursor')).reason).toBe('revision_changed')
  })
})
