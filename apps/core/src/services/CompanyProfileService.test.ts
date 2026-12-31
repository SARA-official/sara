import sharp from 'sharp'
import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import {
  DummyDriver,
  Kysely,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
} from 'kysely'
import type { Database } from '../config/database'
import { CompanyProfileService, processCompanyLogoImage, type CompanyProfileAddress } from './CompanyProfileService'

vi.mock('../config/database', () => ({ getDatabase: () => ({}) }))

const pngSignature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function icoWithPng(width: number, height: number, png: Buffer): Buffer {
  const header = Buffer.alloc(22)
  header.writeUInt16LE(0, 0)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(1, 4)
  header[6] = width === 256 ? 0 : width
  header[7] = height === 256 ? 0 : height
  header[8] = 0
  header[9] = 0
  header.writeUInt16LE(1, 10)
  header.writeUInt16LE(32, 12)
  header.writeUInt32LE(png.length, 14)
  header.writeUInt32LE(header.length, 18)
  return Buffer.concat([header, png])
}

function icoWith32BitDib(width: number, height: number): Buffer {
  const header = Buffer.alloc(22)
  header.writeUInt16LE(1, 2)
  header.writeUInt16LE(1, 4)
  header[6] = width === 256 ? 0 : width
  header[7] = height === 256 ? 0 : height
  header.writeUInt16LE(1, 10)
  header.writeUInt16LE(32, 12)

  const xorStride = width * 4
  const maskStride = Math.ceil(width / 32) * 4
  const dib = Buffer.alloc(40 + xorStride * height + maskStride * height)
  dib.writeUInt32LE(40, 0)
  dib.writeInt32LE(width, 4)
  dib.writeInt32LE(height * 2, 8)
  dib.writeUInt16LE(1, 12)
  dib.writeUInt16LE(32, 14)
  dib.writeUInt32LE(0, 16)
  const xorStart = 40
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const offset = xorStart + (y * width + x) * 4
      dib[offset] = 30 // B
      dib[offset + 1] = 120 // G
      dib[offset + 2] = 220 // R
      dib[offset + 3] = 255
    }
  }
  const maskStart = xorStart + xorStride * height
  // ICO AND-mask rows are bottom-up and each row is padded to a 32-bit boundary.
  dib[maskStart + (height - 1) * maskStride] = 0x80
  header.writeUInt32LE(dib.length, 14)
  header.writeUInt32LE(header.length, 18)
  return Buffer.concat([header, dib])
}

async function pixelAt(bytes: Buffer, x: number, y: number) {
  const { data, info } = await sharp(bytes).ensureAlpha().raw().toBuffer({ resolveWithObject: true })
  const offset = (y * info.width + x) * info.channels
  return [...data.subarray(offset, offset + info.channels)]
}

function addressFingerprint(rows: CompanyProfileAddress[]): string | null {
  if (!rows.length) return null
  const stable = [...rows]
    .map((row) => ({
      id: row.id,
      value_raw: row.value_raw,
      line_1: row.line_1,
      line_2: row.line_2,
      postal_code: row.postal_code,
      locality: row.locality,
      region: row.region,
      country_code: row.country_code,
      label: row.label,
      primary: row.primary,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex')
}

function addressRow(id: string, line1: string, primary: boolean): CompanyProfileAddress {
  const value_raw = `${line1}\n1010 Vienna\nAT`
  return {
    id,
    company_id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    value_raw,
    line_1: line1,
    line_2: null,
    locality: 'Vienna',
    region: null,
    postal_code: '1010',
    country_code: 'AT',
    label: null,
    primary,
    valid_from: new Date('2026-10-08T12:00:00.000Z'),
    valid_to: null,
  }
}

function fakeAddressTransaction(initial: CompanyProfileAddress[]) {
  const rows = initial.map((row) => ({ ...row }))
  const queries: CompiledQuery[] = []
  const driver = new DummyDriver()
  driver.acquireConnection = async () => ({
    executeQuery: async (query: CompiledQuery) => {
      queries.push(query)
      const statement = query.sql.replace(/\s+/g, ' ').trim()
      if (statement.includes('SELECT id, logo_asset_id FROM public.company')) {
        return { rows: [{ id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', logo_asset_id: null }] }
      }
      if (statement.includes('FROM public.company_postal_address') && statement.startsWith('SELECT')) {
        return { rows: rows.filter((row) => row.valid_to === null).map((row) => ({ ...row })) }
      }
      if (statement.startsWith('UPDATE public.company_postal_address')) {
        const id = String(query.parameters.find((parameter) => parameter === rows[0]?.id || parameter === rows[1]?.id) ?? '')
        if (statement.includes('SET valid_to =')) {
          const row = rows.find((candidate) => candidate.id === id)
          if (row) {
            row.valid_to = new Date('2026-10-08T12:01:00.000Z')
            row.primary = false
          }
        } else if (statement.includes('SET is_primary = false')) {
          for (const row of rows) if (row.valid_to === null && row.id !== id) row.primary = false
        } else if (statement.includes('SET is_primary = true')) {
          for (const row of rows) if (row.id === id && row.valid_to === null) row.primary = true
        }
        return { rows: [] }
      }
      throw new Error(`Unexpected profile query: ${statement}`)
    },
    // eslint-disable-next-line require-yield
    streamQuery: async function* () {
      throw new Error('streaming is not used here')
    },
  }) as never
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, rows, queries }
}

describe('processCompanyLogoImage', () => {
  it('decodes PNG-backed ICO entries and reports the actual output', async () => {
    const png = await sharp({ create: { width: 24, height: 16, channels: 4, background: '#3567a8' } }).png().toBuffer()
    const input = icoWithPng(24, 16, png)
    const output = await processCompanyLogoImage(input, 'image/x-icon')
    const metadata = await sharp(output.bytes).metadata()

    expect(metadata.format).toBe('webp')
    expect([output.width, output.height]).toEqual([24, 16])
    console.info('[company-logo-evidence] ico-png', JSON.stringify({ input_bytes: input.length, width: output.width, height: output.height, output_bytes: output.bytes.length }))
  })

  it('decodes a bounded 32-bit DIB ICO and applies its AND transparency mask', async () => {
    const input = icoWith32BitDib(16, 16)
    const output = await processCompanyLogoImage(input, 'image/vnd.microsoft.icon')
    const corner = await pixelAt(output.bytes, 0, 0)
    const center = await pixelAt(output.bytes, 8, 8)

    expect([output.width, output.height]).toEqual([16, 16])
    expect(corner[3]).toBe(0)
    expect(center[3]).toBeGreaterThan(240)
    console.info('[company-logo-evidence] ico-dib', JSON.stringify({ input_bytes: input.length, width: output.width, height: output.height, output_bytes: output.bytes.length, corner_alpha: corner[3], center_alpha: center[3] }))
  })

  it('rejects truncated directories and out-of-range ICO payloads before decoding', async () => {
    const png = await sharp({ create: { width: 12, height: 12, channels: 4, background: '#224466' } }).png().toBuffer()
    const valid = icoWithPng(12, 12, png)
    const truncated = valid.subarray(0, 17)
    const outOfRange = Buffer.from(valid)
    outOfRange.writeUInt32LE(outOfRange.length + 5, 18)

    await expect(processCompanyLogoImage(truncated, 'image/x-icon')).rejects.toThrow(/ICO directory/)
    await expect(processCompanyLogoImage(outOfRange, 'image/x-icon')).rejects.toThrow(/ICO entry/)
  })

  it('resizes an oversized transparent raster without enlargement and preserves alpha', async () => {
    const input = await sharp({ create: { width: 1024, height: 640, channels: 4, background: { r: 20, g: 80, b: 140, alpha: 0 } } })
      .composite([{ input: { create: { width: 512, height: 320, channels: 4, background: { r: 220, g: 60, b: 20, alpha: 1 } } }, left: 256, top: 160 }])
      .png().toBuffer()
    const output = await processCompanyLogoImage(input, 'image/png')
    const metadata = await sharp(output.bytes).metadata()
    const transparent = await pixelAt(output.bytes, 5, 5)
    const opaque = await pixelAt(output.bytes, 256, 160)

    expect([output.width, output.height]).toEqual([512, 320])
    expect(metadata.hasAlpha).toBe(true)
    expect(transparent[3]).toBe(0)
    expect(opaque[3]).toBeGreaterThan(240)
    console.info('[company-logo-evidence] raster', JSON.stringify({ input_bytes: input.length, input_width: 1024, input_height: 640, output_bytes: output.bytes.length, output_width: output.width, output_height: output.height, has_alpha: metadata.hasAlpha, transparent_corner_alpha: transparent[3], opaque_center_alpha: opaque[3] }))
  })

  it('bounds safe SVG raster output and denies active or external content', async () => {
    const safe = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" width="8192" height="4096"><rect width="8192" height="4096" fill="#345678"/></svg>')
    const output = await processCompanyLogoImage(safe, 'image/svg+xml')
    expect([output.width, output.height]).toEqual([512, 256])
    console.info('[company-logo-evidence] svg', JSON.stringify({ input_bytes: safe.length, output_bytes: output.bytes.length, width: output.width, height: output.height }))

    for (const unsafe of [
      '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)" width="10" height="10"/>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><script>alert(1)</script></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><image href="https://example.invalid/a.png"/></svg>',
      '<svg xmlns="http://www.w3.org/2000/svg" width="10" height="10"><rect style="fill:url(https://example.invalid/a.svg#x)" width="10" height="10"/></svg>',
    ]) {
      await expect(processCompanyLogoImage(Buffer.from(unsafe), 'image/svg+xml')).rejects.toThrow()
    }
  })
})

describe('CompanyProfileService.applySetupFindingWithinTransaction', () => {
  const tenantId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  const companyId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  const finding = (observed: string | null) => ({
    field: 'address' as const,
    proposed_value: { line_1: 'Secondary Road', postal_code: '1010', locality: 'Vienna', country_code: 'AT' },
    observed_current_fingerprint: observed,
    confidence_score: 0.9,
    source: { kind: 'test' },
  })

  it('rejects a stale reviewed profile before changing either active address', async () => {
    const rows = [
      addressRow('11111111-1111-4111-8111-111111111111', 'Primary Road', true),
      addressRow('22222222-2222-4222-8222-222222222222', 'Secondary Road', false),
    ]
    const fake = fakeAddressTransaction(rows)
    await expect(fake.db.transaction().execute((trx) => new CompanyProfileService()
      .applySetupFindingWithinTransaction(trx, tenantId, companyId, finding('stale'), { allowReviewedReplacement: true })))
      .rejects.toMatchObject({ code: 'COMPANY_PROFILE_STALE' })
    expect(fake.rows).toEqual(rows)
    expect(fake.queries.some((query) => query.sql.startsWith('UPDATE'))).toBe(false)
  })

  it('promotes a matching active secondary without replacing its identity or ending secondary records', async () => {
    const rows = [
      addressRow('11111111-1111-4111-8111-111111111111', 'Primary Road', true),
      addressRow('22222222-2222-4222-8222-222222222222', 'Secondary Road', false),
      addressRow('33333333-3333-4333-8333-333333333333', 'Other Road', false),
    ]
    const fake = fakeAddressTransaction(rows)
    const result = await fake.db.transaction().execute((trx) => new CompanyProfileService()
      .applySetupFindingWithinTransaction(trx, tenantId, companyId, finding(addressFingerprint(rows)), { allowReviewedReplacement: true }))

    expect(result.entityId).toBe('22222222-2222-4222-8222-222222222222')
    expect(fake.rows.map(({ id, primary, valid_to }) => ({ id, primary, ended: valid_to !== null }))).toEqual([
      { id: '11111111-1111-4111-8111-111111111111', primary: false, ended: true },
      { id: '22222222-2222-4222-8222-222222222222', primary: true, ended: false },
      { id: '33333333-3333-4333-8333-333333333333', primary: false, ended: false },
    ])
    expect(result.currentFingerprint).toBe(addressFingerprint(fake.rows.filter((row) => row.valid_to === null)))
  })

  it('keeps populated profiles empty-fill-only unless reviewed replacement is explicit', async () => {
    const rows = [addressRow('11111111-1111-4111-8111-111111111111', 'Primary Road', true)]
    const fake = fakeAddressTransaction(rows)
    await expect(fake.db.transaction().execute((trx) => new CompanyProfileService()
      .applySetupFindingWithinTransaction(trx, tenantId, companyId, finding(addressFingerprint(rows)))))
      .rejects.toMatchObject({ code: 'COMPANY_PROFILE_NOT_EMPTY' })
    expect(fake.rows).toEqual(rows)
    expect(fake.queries.some((query) => query.sql.startsWith('UPDATE'))).toBe(false)
  })
})
