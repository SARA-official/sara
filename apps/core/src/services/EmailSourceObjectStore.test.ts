import { createHash } from 'node:crypto'
import { Kysely, PostgresDialect } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'
import { runWithDatabaseTenantContext } from './DatabaseTenantContext'
import { captureEmailMessageEml, loadEmailMessageRaw, offloadEmailMessageRaw, restoreEmailMessageRaw } from './EmailSourceObjectStore'

const storage = vi.hoisted(() => ({ upload: vi.fn(), download: vi.fn(), from: vi.fn() }))
vi.mock('../lib/auth', () => ({
  getSupabaseServiceClient: () => ({ storage: { from: storage.from } }),
}))

const tenant = '00000000-0000-4000-8000-000000000001'
const otherTenant = 'c830922a-1111-4111-8111-111111111111'
const message = '11111111-1111-4111-8111-111111111111'
const raw = '{"subject": "TEST 3.15 raw ü", "providerNumber": 9007199254740993}'
const key = `tenant/${tenant}/mail/${message}/raw.json`
const scoped = <T>(work: () => T) => runWithDatabaseTenantContext({ tenantId: tenant }, work)

function fixture() {
  const row = {
    tenant_id: tenant, email_message_id: message, raw_json: raw as string | null,
    raw_object_key: null as string | null, raw_sha256: null as string | null,
    raw_size_bytes: null as string | number | null,
  }
  let coldExists = true
  let object = Buffer.alloc(0)
  const updates: unknown[][] = []
  storage.upload.mockImplementation(async (_key, bytes) => {
    object = Buffer.from(bytes)
    return { error: null }
  })
  storage.download.mockImplementation(async () => ({
    error: null, data: { arrayBuffer: async () => Uint8Array.from(object).buffer },
  }))
  const client = {
    release() {},
    async query(text: string, parameters: unknown[] = []) {
      if (/UPDATE public.email_message_raw/.test(text)) {
        updates.push(parameters)
        if (/SET eml_/.test(text)) return { rows: [], rowCount: 1, command: 'UPDATE' }
        if (/SET raw_object_key=/.test(text)) {
          Object.assign(row, {
            raw_object_key: parameters[0], raw_sha256: parameters[1],
            raw_size_bytes: parameters[2],
            raw_json: /raw\s*=\s*NULL/i.test(text) ? null : row.raw_json,
          })
        } else {
          Object.assign(row, {
            raw_json: parameters[0], raw_object_key: null, raw_sha256: null, raw_size_bytes: null,
          })
        }
        return { rows: [], rowCount: 1, command: 'UPDATE' }
      }
      if (/FROM public.email_message_raw/.test(text)) {
        const visible = coldExists && parameters[0] === tenant && parameters[1] === message
        return { rows: visible ? [{ ...row }] : [], rowCount: visible ? 1 : 0, command: 'SELECT' }
      }
      if (/FROM public.email_message/.test(text)) {
        const visible = parameters[0] === tenant && parameters[1] === message
        return { rows: visible ? [{ raw: JSON.parse(raw) }] : [], rowCount: visible ? 1 : 0, command: 'SELECT' }
      }
      return { rows: [], rowCount: 0, command: text.toUpperCase() }
    },
  }
  const db = new Kysely<any>({
    dialect: new PostgresDialect({ pool: { connect: async () => client, end: async () => {} } as any }),
  })
  return { db, row, updates, withoutColdRow: () => { coldExists = false } }
}

beforeEach(() => {
  vi.resetAllMocks()
  storage.from.mockReturnValue(storage)
})

describe('RFC822 capture after mail persistence', () => {
  it('keeps the committed mail and provider JSON on fetch failure and records a sanitized reason', async () => {
    const { db, row, updates } = fixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSource = vi.fn().mockRejectedValue(Object.assign(new Error('SECRET mail and token'), {
      name: 'GaxiosError', response: { status: 403 },
    }))
    await expect(scoped(() => captureEmailMessageEml(db, tenant, message, fetchSource))).resolves.toBeUndefined()
    expect(row.raw_json).toBe(raw)
    expect(updates).toEqual([['fetch_failed', 'GaxiosError; HTTP 403', tenant, message]])
    expect(storage.from).not.toHaveBeenCalled()
    expect(warn).toHaveBeenCalledWith('email.eml_capture_failed', expect.objectContaining({
      status: 'fetch_failed', reason: 'GaxiosError; HTTP 403', statusPersisted: true,
    }))
    expect(JSON.stringify(warn.mock.calls)).not.toContain('SECRET')
    warn.mockRestore()
    await db.destroy()
  })

  it('stores the exact RFC822 bytes only after verified read-back, preserving provider JSON', async () => {
    const { db, row, updates } = fixture()
    const source = Buffer.from('Subject: TEST 3.15\r\nMessage-ID: <test-315@example.invalid>\r\n\r\nTEST body\r\n')
    await scoped(() => captureEmailMessageEml(db, tenant, message, async () => source))
    expect(storage.upload).toHaveBeenCalledWith(key.replace('raw.json', 'raw.eml'), source, {
      upsert: true, contentType: 'message/rfc822',
    })
    expect(updates).toEqual([[key.replace('raw.json', 'raw.eml'),
      createHash('sha256').update(source).digest('hex'), source.length, tenant, message]])
    expect(row.raw_json).toBe(raw)
    await db.destroy()
  })

  it.each(['upload_failed', 'verify_failed'] as const)('records %s without a stored pointer or sync failure', async status => {
    const { db, row, updates } = fixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    if (status === 'upload_failed') storage.upload.mockResolvedValueOnce({ error: { statusCode: '503', message: 'SECRET' } })
    else storage.download.mockResolvedValueOnce({ error: null,
      data: { arrayBuffer: async () => Uint8Array.from(Buffer.from('FAIL')).buffer } })
    await expect(scoped(() => captureEmailMessageEml(db, tenant, message, async () => Buffer.from('TEST'))))
      .resolves.toBeUndefined()
    expect(updates).toEqual([[status, status === 'upload_failed' ? 'Error; HTTP 503' : 'Error', tenant, message]])
    expect(row.raw_json).toBe(raw)
    warn.mockRestore()
    await db.destroy()
  })

  it('rejects a foreign or invisible mail before source fetching or object storage', async () => {
    const { db, updates, withoutColdRow } = fixture()
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const fetchSource = vi.fn()
    await runWithDatabaseTenantContext({ tenantId: otherTenant },
      () => captureEmailMessageEml(db, tenant, message, fetchSource))
    withoutColdRow()
    await scoped(() => captureEmailMessageEml(db, tenant, message, fetchSource))
    expect(fetchSource).not.toHaveBeenCalled()
    expect(storage.from).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    warn.mockRestore()
    await db.destroy()
  })
})

describe('complete mail replies in private object storage', () => {
  it.each(['number', 'decimal string'] as const)('reuses verified original bytes with a %s byte count', async sizeType => {
    const { db, row, updates } = fixture()
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)
    if (sizeType === 'decimal string') row.raw_size_bytes = String(row.raw_size_bytes)
    storage.upload.mockClear()
    storage.download.mockClear()
    updates.length = 0

    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)

    expect(storage.upload).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    expect(storage.download.mock.calls).toEqual([[key]])
    await db.destroy()
  })

  it.each([
    {
      name: 'changed JSON with old metadata',
      rawValue: raw.replace('raw', 'updated'),
      precheckResponse: undefined,
      code: undefined,
    },
    {
      name: 'missing object',
      rawValue: raw,
      precheckResponse: { data: null, error: { statusCode: '404', message: 'TEST missing object details' } },
      code: 'EMAIL_RAW_OBJECT_DOWNLOAD_FAILED',
    },
    {
      name: 'different stored bytes',
      rawValue: raw,
      precheckResponse: { error: null, data: {
        arrayBuffer: async () => Uint8Array.from(Buffer.from(raw.replace('TEST', 'FAIL'))).buffer,
      } },
      code: 'EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH',
    },
    {
      name: 'I/O error reading the body',
      rawValue: raw,
      precheckResponse: { error: null, data: {
        arrayBuffer: async () => { throw new Error('TEST private I/O marker') },
      } },
      code: 'EMAIL_RAW_PRECHECK_FAILED',
    },
  ])('uploads and verifies the current bytes for $name', async ({ rawValue, precheckResponse, code }) => {
    const { db, row, updates } = fixture()
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)
    row.raw_json = rawValue
    storage.upload.mockClear()
    storage.download.mockClear()
    updates.length = 0
    if (precheckResponse) storage.download.mockResolvedValueOnce(precheckResponse)
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})

    try {
      await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)

      const bytes = Buffer.from(rawValue)
      expect(storage.upload.mock.calls).toEqual([[key, bytes, {
        upsert: true, contentType: 'application/json',
      }]])
      expect(storage.download.mock.calls).toEqual(code ? [[key], [key]] : [[key]])
      expect(updates).toEqual([[key, createHash('sha256').update(bytes).digest('hex'), bytes.length, tenant, message]])
      expect(row.raw_json).toBe(rawValue)
      expect(warn.mock.calls).toEqual(code ? [['email.raw_precheck_failed', { code }]] : [])
    } finally {
      warn.mockRestore()
      await db.destroy()
    }
  })

  it('does not update the database when read-back SHA differs', async () => {
    const { db, row, updates } = fixture()
    storage.download.mockResolvedValueOnce({
      error: null, data: { arrayBuffer: async () => Uint8Array.from(Buffer.from(raw.replace('TEST', 'FAIL'))).buffer },
    })
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message)))
      .rejects.toThrow('EMAIL_RAW_OBJECT_INTEGRITY_MISMATCH')
    expect(updates).toEqual([])
    expect(row.raw_json).toBe(raw)
    expect(row.raw_object_key).toBeNull()
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)
    expect(row.raw_json).toBe(raw)
    expect(row.raw_object_key).toBe(key)
    await db.destroy()
  })

  it('denies a foreign tenant before storage access and never downloads an invisible mail', async () => {
    const { db, updates } = fixture()
    await expect(runWithDatabaseTenantContext({ tenantId: otherTenant },
      () => loadEmailMessageRaw(db, tenant, message))).rejects.toThrow('EMAIL_RAW_TENANT_DENIED')
    await expect(runWithDatabaseTenantContext({ tenantId: otherTenant },
      () => loadEmailMessageRaw(db, otherTenant, message))).resolves.toBeNull()
    await expect(runWithDatabaseTenantContext({ tenantId: otherTenant },
      () => offloadEmailMessageRaw(db, tenant, message))).rejects.toThrow('EMAIL_RAW_TENANT_DENIED')
    await expect(runWithDatabaseTenantContext({ tenantId: otherTenant },
      () => restoreEmailMessageRaw(db, tenant, message))).rejects.toThrow('EMAIL_RAW_TENANT_DENIED')
    expect(storage.from).not.toHaveBeenCalled()
    expect(updates).toEqual([])
    await db.destroy()
  })

  it('round trips the exact JSON bytes, loads the reply and restores without rounding stored numbers', async () => {
    const { db, row, updates } = fixture()
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(true)
    expect(storage.from).toHaveBeenCalledWith('assets')
    expect(storage.upload).toHaveBeenCalledWith(key, Buffer.from(raw), {
      upsert: true, contentType: 'application/json',
    })
    expect(row.raw_json).toBe(raw)
    expect(row.raw_sha256).toBe(createHash('sha256').update(raw).digest('hex'))
    expect(row.raw_size_bytes).toBe(Buffer.byteLength(raw))
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message))).resolves.toEqual(JSON.parse(raw))
    // Model a later release to exercise the existing object-read and restore paths.
    row.raw_json = null
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message))).resolves.toEqual(JSON.parse(raw))
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message))).resolves.toBe(false)
    await expect(scoped(() => restoreEmailMessageRaw(db, tenant, message))).resolves.toBe(true)
    expect(updates).toHaveLength(2)
    expect(row.raw_json).toBe(raw)
    expect(row.raw_object_key).toBeNull()
    await db.destroy()
  })

  it('rejects another tenant or message object key before download', async () => {
    const { db, row } = fixture()
    await scoped(() => offloadEmailMessageRaw(db, tenant, message))
    row.raw_json = null
    storage.download.mockClear()
    row.raw_object_key = `tenant/${otherTenant}/mail/${message}/raw.json`
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message)))
      .rejects.toThrow('EMAIL_RAW_OBJECT_KEY_INVALID')
    expect(storage.download).not.toHaveBeenCalled()
    await db.destroy()
  })

  it('keeps the reply on upload failure and reports unavailable objects instead of falling back', async () => {
    const { db, row, updates } = fixture()
    storage.upload.mockResolvedValueOnce({ error: { message: 'unavailable' } })
    await expect(scoped(() => offloadEmailMessageRaw(db, tenant, message)))
      .rejects.toThrow('EMAIL_RAW_OBJECT_UPLOAD_FAILED')
    expect(row.raw_json).toBe(raw)
    expect(updates).toEqual([])
    await scoped(() => offloadEmailMessageRaw(db, tenant, message))
    row.raw_json = null
    storage.download.mockResolvedValueOnce({ data: null, error: { message: 'unavailable' } })
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message)))
      .rejects.toThrow('EMAIL_RAW_OBJECT_DOWNLOAD_FAILED')
    await db.destroy()
  })

  it('uses cold JSON first and the hot row when no cold data exists, without storage access', async () => {
    const { db, row, withoutColdRow } = fixture()
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message))).resolves.toEqual(JSON.parse(raw))
    row.raw_json = 'null'
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message))).resolves.toBeNull()
    withoutColdRow()
    await expect(scoped(() => loadEmailMessageRaw(db, tenant, message))).resolves.toEqual(JSON.parse(raw))
    expect(storage.from).not.toHaveBeenCalled()
    await db.destroy()
  })
})
