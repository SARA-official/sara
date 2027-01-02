import { createHash } from 'node:crypto'
import { sql, type Transaction } from 'kysely'
import sharp from 'sharp'
import { XMLParser, XMLValidator } from 'fast-xml-parser'
import type { Database } from '../config/database'
import { assertNoExternalSvgResources } from '../artifacts/render/svgToPng'
import { getDatabase } from '../config/database'
import { NotFoundError, OperationError, ValidationError } from '../utils/errors'
import { normalizeChannel } from './contacts/channels/normalize'
import { upsertPoint } from './contacts/channels/writer'

export interface CompanyProfileAddress {
  id: string
  company_id: string
  value_raw: string
  line_1: string | null
  line_2: string | null
  locality: string | null
  region: string | null
  postal_code: string | null
  country_code: string | null
  label: string | null
  primary: boolean
  valid_from: Date
  valid_to: Date | null
  current_fingerprint?: string
}

export interface CompanyProfilePhone {
  id: string
  company_id: string
  contact_point_id: string
  type: 'phone'
  value_raw: string
  value_norm: string
  label: string | null
  primary: boolean
  verified: boolean | null
  ambiguous: boolean
  valid_from: Date
  valid_to: Date | null
  current_fingerprint?: string
}

export interface CompanyProfileRead {
  addresses: CompanyProfileAddress[]
  phones: CompanyProfilePhone[]
  logo_asset_id: string | null
  logo_asset: null | {
    id: string
    mime: string
    status: string
    size_bytes: string | number | null
    current_version: number
    original_filename: string
  }
}

export type CompanyProfileFinding =
  | {
      field: 'address'
      proposed_value: {
        line_1: string
        line_2?: string | null
        postal_code?: string | null
        locality?: string | null
        region?: string | null
        country_code?: string | null
        label?: string | null
        is_primary?: boolean
      }
      observed_current_fingerprint: string | null
      confidence_score: number
      source: Record<string, unknown>
    }
  | {
      field: 'phone'
      proposed_value: { value: string; label?: string | null; is_primary?: boolean }
      observed_current_fingerprint: string | null
      confidence_score: number
      source: Record<string, unknown>
    }
  | {
      field: 'logo'
      proposed_value: { source_url: string }
      observed_current_asset_id: string | null
      confidence_score: number
      source: Record<string, unknown>
    }

export interface ProcessedCompanyLogoImage {
  bytes: Buffer
  mime: 'image/webp'
  width: number
  height: number
}

const COMPANY_LOGO_MAX_EDGE = 512
const COMPANY_LOGO_MAX_INPUT_BYTES = 12 * 1024 * 1024
const COMPANY_LOGO_MAX_PIXELS = 40_000_000
const COMPANY_LOGO_INPUT_MIME_TYPES = new Set([
  'image/png',
  'image/jpeg',
  'image/webp',
  'image/gif',
  'image/avif',
  'image/x-icon',
  'image/vnd.microsoft.icon',
])

function hasIcoSignature(input: Buffer): boolean {
  return input.length >= 6 && input[0] === 0 && input[1] === 0 && input[2] === 1 && input[3] === 0
}

interface IcoEntry {
  width: number
  height: number
  bitDepth: number
  offset: number
  length: number
}

const ICO_MAX_ENTRIES = 256
const ICO_DIRECTORY_HEADER_BYTES = 6
const ICO_DIRECTORY_ENTRY_BYTES = 16
const PNG_SIGNATURE = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])

function parseIcoEntries(input: Buffer): IcoEntry[] {
  if (!hasIcoSignature(input)) throw new ValidationError('Company logo ICO is invalid', 'file')
  const count = input.readUInt16LE(4)
  const directoryEnd = ICO_DIRECTORY_HEADER_BYTES + count * ICO_DIRECTORY_ENTRY_BYTES
  if (!count || count > ICO_MAX_ENTRIES || directoryEnd > input.length) {
    throw new ValidationError('Company logo ICO directory is invalid', 'file')
  }
  const entries: IcoEntry[] = []
  for (let index = 0; index < count; index += 1) {
    const start = ICO_DIRECTORY_HEADER_BYTES + index * ICO_DIRECTORY_ENTRY_BYTES
    const width = input[start] || 256
    const height = input[start + 1] || 256
    const bitDepth = input.readUInt16LE(start + 6)
    const length = input.readUInt32LE(start + 8)
    const offset = input.readUInt32LE(start + 12)
    const end = offset + length
    if (
      input[start + 3] !== 0 || width < 1 || width > 256 || height < 1 || height > 256 ||
      !length || !Number.isSafeInteger(end) || offset < directoryEnd || end > input.length
    ) {
      throw new ValidationError('Company logo ICO entry is outside its supported bounds', 'file')
    }
    entries.push({ width, height, bitDepth, offset, length })
  }
  return entries.sort((left, right) =>
    (right.width * right.height - left.width * left.height) || right.bitDepth - left.bitDepth
  )
}

function decodeIcoDib(
  input: Buffer,
  entry: IcoEntry
): { data: Buffer; info: { width: number; height: number; channels: 4 } } {
  const dib = input.subarray(entry.offset, entry.offset + entry.length)
  if (dib.length < 40) throw new ValidationError('Company logo ICO DIB header is incomplete', 'file')
  const headerSize = dib.readUInt32LE(0)
  const width = dib.readInt32LE(4)
  const doubledHeight = dib.readInt32LE(8)
  const planes = dib.readUInt16LE(12)
  const bitDepth = dib.readUInt16LE(14)
  const compression = dib.readUInt32LE(16)
  const colorsUsed = dib.readUInt32LE(32)
  if (
    headerSize < 40 || headerSize > dib.length || width !== entry.width ||
    doubledHeight !== entry.height * 2 || planes !== 1 || compression !== 0 ||
    ![1, 4, 8, 24, 32].includes(bitDepth) || (entry.bitDepth > 0 && entry.bitDepth !== bitDepth)
  ) {
    throw new ValidationError('Company logo ICO DIB variant is not supported', 'file')
  }

  const paletteEntries = bitDepth <= 8 ? (colorsUsed || (1 << bitDepth)) : 0
  const paletteStart = headerSize
  const pixelStart = paletteStart + paletteEntries * 4
  const xorStride = Math.ceil((entry.width * bitDepth) / 32) * 4
  const maskStride = Math.ceil(entry.width / 32) * 4
  const xorBytes = xorStride * entry.height
  const maskBytes = maskStride * entry.height
  const xorEnd = pixelStart + xorBytes
  const maskEnd = xorEnd + maskBytes
  if (
    paletteEntries > (1 << Math.min(bitDepth, 8)) || !Number.isSafeInteger(maskEnd) ||
    pixelStart > dib.length || xorEnd > dib.length ||
    (dib.length < maskEnd && (bitDepth !== 32 || dib.length !== xorEnd))
  ) {
    throw new ValidationError('Company logo ICO DIB pixels are outside their supported bounds', 'file')
  }

  const palette = new Array<{ r: number; g: number; b: number }>(paletteEntries)
  for (let index = 0; index < paletteEntries; index += 1) {
    const offset = paletteStart + index * 4
    palette[index] = { b: dib[offset], g: dib[offset + 1], r: dib[offset + 2] }
  }

  const rgba = Buffer.alloc(entry.width * entry.height * 4)
  let anyAlpha = false
  for (let y = 0; y < entry.height; y += 1) {
    const sourceY = entry.height - 1 - y
    const rowStart = pixelStart + sourceY * xorStride
    for (let x = 0; x < entry.width; x += 1) {
      let r: number
      let g: number
      let b: number
      let a = 255
      if (bitDepth === 32) {
        const pixel = rowStart + x * 4
        b = dib[pixel]
        g = dib[pixel + 1]
        r = dib[pixel + 2]
        a = dib[pixel + 3]
        anyAlpha ||= a !== 0
      } else if (bitDepth === 24) {
        const pixel = rowStart + x * 3
        b = dib[pixel]
        g = dib[pixel + 1]
        r = dib[pixel + 2]
      } else {
        const packed = dib[rowStart + Math.floor((x * bitDepth) / 8)]
        const shift = 8 - bitDepth - ((x * bitDepth) % 8)
        const paletteIndex = (packed >> shift) & ((1 << bitDepth) - 1)
        const color = palette[paletteIndex]
        if (!color) throw new ValidationError('Company logo ICO palette index is invalid', 'file')
        ;({ r, g, b } = color)
      }
      const target = (y * entry.width + x) * 4
      rgba[target] = r
      rgba[target + 1] = g
      rgba[target + 2] = b
      rgba[target + 3] = a
    }
  }
  if (bitDepth === 32 && !anyAlpha) {
    for (let offset = 3; offset < rgba.length; offset += 4) rgba[offset] = 255
  }
  if (dib.length >= maskEnd) {
    for (let y = 0; y < entry.height; y += 1) {
      const sourceY = entry.height - 1 - y
      const rowStart = xorEnd + sourceY * maskStride
      for (let x = 0; x < entry.width; x += 1) {
        const masked = (dib[rowStart + Math.floor(x / 8)] & (0x80 >> (x % 8))) !== 0
        if (masked) rgba[(y * entry.width + x) * 4 + 3] = 0
      }
    }
  }
  return { data: rgba, info: { width: entry.width, height: entry.height, channels: 4 } }
}

async function icoImage(input: Buffer): Promise<ReturnType<typeof sharp>> {
  const entry = parseIcoEntries(input)[0]
  const payload = input.subarray(entry.offset, entry.offset + entry.length)
  if (payload.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    try {
      const metadata = await sharp(payload, { failOn: 'error', limitInputPixels: 256 * 256 }).metadata()
      if (metadata.format !== 'png' || metadata.width !== entry.width || metadata.height !== entry.height) {
        throw new Error('ICO directory dimensions do not match embedded PNG')
      }
      return sharp(payload, { failOn: 'error', limitInputPixels: 256 * 256, page: 0, pages: 1 })
    } catch {
      throw new ValidationError('Company logo ICO PNG entry could not be decoded', 'file')
    }
  }
  const decoded = decodeIcoDib(input, entry)
  return sharp(decoded.data, { raw: decoded.info, limitInputPixels: 256 * 256 })
}

function hasAvifSignature(input: Buffer): boolean {
  if (input.length < 12 || input.toString('ascii', 4, 8) !== 'ftyp') return false
  const brands = input.toString('ascii', 8, Math.min(input.length, 64))
  return brands.includes('avif') || brands.includes('avis')
}

function hasWebpSignature(input: Buffer): boolean {
  return input.length >= 12 && input.toString('ascii', 0, 4) === 'RIFF' && input.toString('ascii', 8, 12) === 'WEBP'
}

function rasterFormatMatches(input: Buffer, mime: string, format: string | undefined, compression?: string): boolean {
  switch (mime) {
    case 'image/png':
      return input.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10])) && format === 'png'
    case 'image/jpeg':
      return input.length >= 3 && input[0] === 0xff && input[1] === 0xd8 && input[2] === 0xff && format === 'jpeg'
    case 'image/webp':
      return hasWebpSignature(input) && format === 'webp'
    case 'image/gif':
      return (input.subarray(0, 6).toString('ascii') === 'GIF87a' || input.subarray(0, 6).toString('ascii') === 'GIF89a') && format === 'gif'
    case 'image/avif':
      return hasAvifSignature(input) && (format === 'avif' || (format === 'heif' && compression === 'av1'))
    default:
      return false
  }
}

function normalizeSvgReferenceEscapes(svg: string): string {
  return svg.replace(/\\\r?\n/g, '').replace(/\/\*[\s\S]*?\*\//g, '')
    .replace(/\\([0-9a-f]{1,6})\s?|\\([^\r\n0-9a-f])/gi, (_match, hex: string | undefined, escaped: string | undefined) => {
      if (hex) {
        const codePoint = Number.parseInt(hex, 16)
        return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\uFFFD'
      }
      return escaped ?? ''
    })
    .replace(/&#(?:x([0-9a-f]+)|(\d+));/gi, (_match, hex: string | undefined, decimal: string | undefined) => {
      const codePoint = Number.parseInt(hex ?? decimal ?? '0', hex ? 16 : 10)
      return codePoint > 0 && codePoint <= 0x10ffff ? String.fromCodePoint(codePoint) : '\uFFFD'
    })
    .replace(/&(amp|quot|apos|lt|gt);/gi, (_match, name: string) => {
      const entities: Record<string, string> = {
        amp: '&',
        quot: '"',
        apos: "'",
        lt: '<',
        gt: '>',
      }
      return entities[name.toLowerCase()] ?? _match
    })
}

function svgDimensions(svg: string): { width: number; height: number } {
  const parser = new XMLParser({
    ignoreAttributes: false,
    attributeNamePrefix: '',
    processEntities: false,
  })
  const parsed = parser.parse(svg) as Record<string, unknown>
  const root = parsed.svg
  if (!root || typeof root !== 'object') throw new Error('SVG root element is missing')
  const attrs = root as Record<string, unknown>
  const lengthInPixels = (value: unknown): number | null => {
    if (typeof value !== 'string') return null
    const match = /^\s*(\d+(?:\.\d+)?)(px|pt|pc|mm|cm|in)?\s*$/i.exec(value)
    if (!match) return null
    const amount = Number(match[1])
    const multiplier = ({
      px: 1,
      pt: 96 / 72,
      pc: 16,
      mm: 96 / 25.4,
      cm: 96 / 2.54,
      in: 96,
    } as const)[(match[2]?.toLowerCase() || 'px') as 'px' | 'pt' | 'pc' | 'mm' | 'cm' | 'in']
    return Number.isFinite(amount) && amount > 0 ? amount * multiplier : null
  }
  const viewBox = attrs.viewBox ?? attrs.viewbox
  const viewBoxParts = typeof viewBox === 'string'
    ? viewBox.trim().split(/[\s,]+/).map(Number)
    : []
  const viewBoxWidth = viewBoxParts.length === 4 && Number.isFinite(viewBoxParts[2]) && viewBoxParts[2] > 0
    ? viewBoxParts[2]
    : null
  const viewBoxHeight = viewBoxParts.length === 4 && Number.isFinite(viewBoxParts[3]) && viewBoxParts[3] > 0
    ? viewBoxParts[3]
    : null
  return {
    width: lengthInPixels(attrs.width) ?? viewBoxWidth ?? 300,
    height: lengthInPixels(attrs.height) ?? viewBoxHeight ?? 150,
  }
}

/**
 * Canonical company-logo ingestion shared by manual upload and Setup findings.
 * Raster inputs are decoded and re-encoded, which removes source metadata and
 * orientation tags. Sharp reads only the first frame/page for animated or
 * multi-image inputs. SVG must pass the existing no-external-resource screen
 * plus the stricter active-content checks before librsvg rasterizes it.
 */
export async function processCompanyLogoImage(
  input: Buffer,
  sourceMime: string
): Promise<ProcessedCompanyLogoImage> {
  const mime = sourceMime.split(';', 1)[0]?.trim().toLowerCase()
  if (!input.byteLength || input.byteLength > COMPANY_LOGO_MAX_INPUT_BYTES) {
    throw new ValidationError('Company logo exceeds the supported input size', 'file')
  }

  let image: ReturnType<typeof sharp>
  if (mime === 'image/svg+xml') {
    let svg: string
    try {
      svg = new TextDecoder('utf-8', { fatal: true }).decode(input)
    } catch {
      throw new ValidationError('Company logo SVG is not valid UTF-8', 'file')
    }
    if (
      !/<\s*svg(?:\s|>)/i.test(svg) ||
      /<!\s*DOCTYPE|<!\s*ENTITY/i.test(svg) ||
      /<\s*script\b/i.test(svg) ||
      /<\s*foreignObject\b/i.test(svg) ||
      /\bxml:base\s*=/i.test(svg) ||
      /\bon[a-z][\w:-]*\s*=/i.test(svg) ||
      /javascript\s*:/i.test(svg)
    ) {
      throw new ValidationError('Company logo SVG contains unsupported active content', 'file')
    }
    try {
      const validation = XMLValidator.validate(svg)
      if (validation !== true) throw new Error('Invalid SVG XML')
      const inspectedSvg = normalizeSvgReferenceEscapes(svg)
      if (/<\s*script\b/i.test(inspectedSvg) || /<\s*foreignObject\b/i.test(inspectedSvg)) {
        throw new Error('Active SVG content is not allowed')
      }
      assertNoExternalSvgResources(inspectedSvg, 'company-logo')
      if (/\bon[a-z][\w:-]*\s*=|javascript\s*:/i.test(inspectedSvg)) {
        throw new Error('Active SVG attribute is not allowed')
      }
      const dimensions = svgDimensions(svg)
      const maxDimension = Math.max(dimensions.width, dimensions.height)
      const density = 96 * Math.min(1, COMPANY_LOGO_MAX_EDGE / maxDimension)
      image = sharp(input, {
        density,
        failOn: 'error',
        limitInputPixels: COMPANY_LOGO_MAX_EDGE * COMPANY_LOGO_MAX_EDGE,
      })
    } catch {
      throw new ValidationError('Company logo SVG contains unsafe references or cannot be rasterized', 'file')
    }
  } else if (!mime || !COMPANY_LOGO_INPUT_MIME_TYPES.has(mime)) {
    throw new ValidationError('Company logo format is not supported', 'file')
  } else if (mime === 'image/x-icon' || mime === 'image/vnd.microsoft.icon') {
    image = await icoImage(input)
  } else {
    try {
      const metadata = await sharp(input, { failOn: 'error', limitInputPixels: COMPANY_LOGO_MAX_PIXELS }).metadata()
      if (!rasterFormatMatches(input, mime, metadata.format, metadata.compression)) {
        throw new ValidationError('Company logo format does not match its image data', 'file')
      }
      image = sharp(input, {
        failOn: 'error',
        limitInputPixels: COMPANY_LOGO_MAX_PIXELS,
        page: 0,
        pages: 1,
      })
    } catch (error) {
      if (error instanceof ValidationError) throw error
      throw new ValidationError('Company logo could not be decoded as a supported image', 'file')
    }
  }

  try {
    const result = await image!
      .rotate()
      .resize(COMPANY_LOGO_MAX_EDGE, COMPANY_LOGO_MAX_EDGE, {
        fit: 'inside',
        withoutEnlargement: true,
      })
      .webp({ quality: 88, effort: 4, alphaQuality: 100 })
      .toBuffer({ resolveWithObject: true })

    if (
      result.info.width < 1 || result.info.height < 1 ||
      result.info.width > COMPANY_LOGO_MAX_EDGE || result.info.height > COMPANY_LOGO_MAX_EDGE
    ) {
      throw new ValidationError('Company logo output exceeds the supported dimensions', 'file')
    }
    return {
      bytes: result.data,
      mime: 'image/webp',
      width: result.info.width,
      height: result.info.height,
    }
  } catch {
    throw new ValidationError('Company logo could not be decoded as a supported image', 'file')
  }
}
function stableFingerprint(value: unknown): string {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

function trimmed(value: string | null | undefined): string | null {
  const normalized = value?.trim()
  return normalized ? normalized : null
}

function composedAddress(input: {
  line_1: string | null
  line_2: string | null
  postal_code: string | null
  locality: string | null
  region: string | null
  country_code: string | null
}): string {
  const cityLine = [input.postal_code, input.locality].filter(Boolean).join(' ')
  return [input.line_1, input.line_2, cityLine || null, input.region, input.country_code]
    .filter((part): part is string => Boolean(part))
    .join('\n')
}

function addressValues(input: {
  line_1?: string | null
  line_2?: string | null
  postal_code?: string | null
  locality?: string | null
  region?: string | null
  country_code?: string | null
  label?: string | null
}) {
  const values = {
    line_1: trimmed(input.line_1),
    line_2: trimmed(input.line_2),
    postal_code: trimmed(input.postal_code),
    locality: trimmed(input.locality),
    region: trimmed(input.region),
    country_code: trimmed(input.country_code)?.toUpperCase() ?? 'AT',
    label: trimmed(input.label),
  }
  if (!values.line_1 && !values.locality) {
    throw new ValidationError('Street or locality is required', 'line_1')
  }
  return { ...values, value_raw: composedAddress(values) }
}

function addressFingerprint(rows: readonly CompanyProfileAddress[]): string | null {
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
  return stableFingerprint(stable)
}

function fingerprintAddressRow(row: CompanyProfileAddress): string {
  return stableFingerprint({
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
  })
}

function phoneFingerprint(rows: readonly CompanyProfilePhone[]): string | null {
  if (!rows.length) return null
  const stable = [...rows]
    .map((row) => ({
      id: row.id,
      value_norm: row.value_norm,
      label: row.label,
      primary: row.primary,
    }))
    .sort((a, b) => a.id.localeCompare(b.id))
  return stableFingerprint(stable)
}

function fingerprintPhoneRow(row: CompanyProfilePhone): string {
  return stableFingerprint({
    id: row.id,
    value_norm: row.value_norm,
    label: row.label,
    primary: row.primary,
  })
}

export class CompanyProfileService {
  async getListPrimaryAddressLocalityProjection(
    companyIds: readonly string[],
    tenantId: string
  ): Promise<Array<{ company_id: string; primary_address_locality: string | null }>> {
    if (companyIds.length === 0) return []
    const db = getDatabase()
    const result = await sql<{
      company_id: string
      primary_address_locality: string | null
    }>`
      SELECT DISTINCT ON (address.company_id)
        address.company_id,
        address.locality AS primary_address_locality
      FROM public.company_postal_address address
      JOIN public.company active_company
        ON active_company.tenant_id = address.tenant_id
        AND active_company.id = address.company_id
        AND active_company.deleted_at IS NULL
      WHERE address.tenant_id = ${tenantId}::uuid
        AND address.company_id = ANY(${companyIds}::uuid[])
        AND address.valid_to IS NULL
        AND address.is_primary
      ORDER BY address.company_id, address.created_at, address.id
    `.execute(db)
    return result.rows
  }

  async get(companyId: string, tenantId: string): Promise<CompanyProfileRead> {
    const db = getDatabase()
    const company = await db
      .selectFrom('company')
      .select(['id', 'logo_asset_id'])
      .where('id', '=', companyId)
      .where('tenant_id', '=', tenantId)
      .where('deleted_at', 'is', null)
      .executeTakeFirst()
    if (!company) throw new NotFoundError('Company')

    const [addresses, phones] = await Promise.all([
      sql<CompanyProfileAddress>`
        SELECT id, company_id, value_raw, line_1, line_2, locality, region, postal_code,
          country_code, label, is_primary AS primary, valid_from, valid_to
        FROM public.company_postal_address
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        ORDER BY valid_to NULLS FIRST, is_primary DESC, created_at, id
      `.execute(db),
      sql<CompanyProfilePhone>`
        SELECT l.id, l.company_id, l.contact_point_id, l.type, l.value_raw,
          p.value_norm, l.label, l.is_primary AS primary, l.verified, l.ambiguous,
          l.valid_from, l.valid_to
        FROM public.company_channel_link l
        JOIN public.contact_point p ON p.id = l.contact_point_id AND p.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId}::uuid AND l.company_id = ${companyId}::uuid
        ORDER BY l.valid_to NULLS FIRST, l.is_primary DESC, l.created_at, l.id
      `.execute(db),
    ])
    let logoAsset: CompanyProfileRead['logo_asset'] = null
    if (company.logo_asset_id) {
      const asset = await sql<NonNullable<CompanyProfileRead['logo_asset']>>`
        SELECT id, mime, status::text, size_bytes::text AS size_bytes, current_version,
          original_filename
        FROM public.assets
        WHERE tenant_id = ${tenantId}::uuid AND id = ${company.logo_asset_id}::uuid
          AND deleted_at IS NULL
      `.execute(db)
      logoAsset = asset.rows[0] ?? null
    }
    return {
      addresses: addresses.rows.map((row) => ({
        ...row,
        current_fingerprint: fingerprintAddressRow(row),
      })),
      phones: phones.rows.map((row) => ({
        ...row,
        current_fingerprint: fingerprintPhoneRow(row),
      })),
      logo_asset_id: company.logo_asset_id,
      logo_asset: logoAsset,
    }
  }

  async getActiveFingerprints(companyId: string, tenantId: string) {
    const profile = await this.get(companyId, tenantId)
    return {
      addresses: addressFingerprint(profile.addresses.filter((row) => row.valid_to === null)),
      phones: phoneFingerprint(profile.phones.filter((row) => row.valid_to === null)),
      logo_asset_id: profile.logo_asset_id,
    }
  }

  private async lockActiveCompany(
    trx: Transaction<Database>,
    companyId: string,
    tenantId: string
  ): Promise<{ id: string; logo_asset_id: string | null }> {
    const company = await sql<{ id: string; logo_asset_id: string | null }>`
      SELECT id, logo_asset_id FROM public.company
      WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid AND deleted_at IS NULL
      FOR UPDATE
    `.execute(trx)
    if (!company.rows[0]) throw new NotFoundError('Company')
    return company.rows[0]
  }

  private async activeAddresses(
    trx: Transaction<Database>,
    companyId: string,
    tenantId: string
  ): Promise<CompanyProfileAddress[]> {
    const rows = await sql<CompanyProfileAddress>`
      SELECT id, company_id, value_raw, line_1, line_2, locality, region, postal_code,
        country_code, label, is_primary AS primary, valid_from, valid_to
      FROM public.company_postal_address
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND valid_to IS NULL
      ORDER BY is_primary DESC, created_at, id
    `.execute(trx)
    return rows.rows
  }

  private async activePhones(
    trx: Transaction<Database>,
    companyId: string,
    tenantId: string
  ): Promise<CompanyProfilePhone[]> {
    const rows = await sql<CompanyProfilePhone>`
      SELECT l.id, l.company_id, l.contact_point_id, l.type, l.value_raw,
        p.value_norm, l.label, l.is_primary AS primary, l.verified, l.ambiguous,
        l.valid_from, l.valid_to
      FROM public.company_channel_link l
      JOIN public.contact_point p ON p.id = l.contact_point_id AND p.tenant_id = l.tenant_id
      WHERE l.tenant_id = ${tenantId}::uuid AND l.company_id = ${companyId}::uuid
        AND l.valid_to IS NULL
      ORDER BY l.is_primary DESC, l.created_at, l.id
    `.execute(trx)
    return rows.rows
  }

  private async insertAddressWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    values: ReturnType<typeof addressValues>,
    primary: boolean
  ): Promise<CompanyProfileAddress> {
    if (primary) {
      // The partial unique index allows one active primary. Demote before inserting the next one.
      await sql`
        UPDATE public.company_postal_address SET is_primary = false
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND valid_to IS NULL AND is_primary
      `.execute(trx)
    }
    const result = await sql<CompanyProfileAddress>`
      INSERT INTO public.company_postal_address
        (tenant_id, company_id, value_raw, line_1, line_2, postal_code, locality,
         region, country_code, label, is_primary)
      VALUES (${tenantId}::uuid, ${companyId}::uuid, ${values.value_raw}, ${values.line_1},
        ${values.line_2}, ${values.postal_code}, ${values.locality}, ${values.region},
        ${values.country_code}, ${values.label}, ${primary})
      RETURNING id, company_id, value_raw, line_1, line_2, locality, region, postal_code,
        country_code, label, is_primary AS primary, valid_from, valid_to
    `.execute(trx)
    const row = result.rows[0]
    if (!row) throw new Error('Company address insert returned no row')
    return row
  }

  private async setPrimaryAddress(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    addressId: string
  ): Promise<void> {
    await sql`
      UPDATE public.company_postal_address SET is_primary = false
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND valid_to IS NULL AND is_primary AND id <> ${addressId}::uuid
    `.execute(trx)
    await sql`
      UPDATE public.company_postal_address SET is_primary = true
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND id = ${addressId}::uuid AND valid_to IS NULL
    `.execute(trx)
  }

  private async insertPhoneWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    input: { value: string; label?: string | null; verified?: boolean | null; is_primary?: boolean },
    primary: boolean
  ): Promise<CompanyProfilePhone> {
    const raw = input.value.trim()
    const normalized = normalizeChannel('phone', raw)
    if (!normalized) throw new ValidationError('Phone number is required', 'value')

    // Match the canonical Contact writer order: demote before inserting the
    // next primary so the partial unique active-primary index stays satisfiable.
    if (primary) {
      await sql`
        UPDATE public.company_channel_link SET is_primary = false, updated_at = now()
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND type = 'phone' AND valid_to IS NULL AND is_primary
      `.execute(trx)
    }

    const pointId = await upsertPoint(trx, tenantId, 'phone', normalized, raw)
    const result = await sql<CompanyProfilePhone>`
      INSERT INTO public.company_channel_link
        (tenant_id, company_id, contact_point_id, type, value_raw, label, is_primary, verified)
      VALUES (${tenantId}::uuid, ${companyId}::uuid, ${pointId}::uuid, 'phone', ${raw},
        ${trimmed(input.label)}, ${primary}, ${input.verified ?? null})
      RETURNING id, company_id, contact_point_id, type, value_raw, ${normalized} AS value_norm,
        label, is_primary AS primary, verified, ambiguous, valid_from, valid_to
    `.execute(trx)
    const row = result.rows[0]
    if (!row) throw new Error('Company phone insert returned no row')
    return row
  }

  private async setPrimaryPhone(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    phoneId: string
  ): Promise<void> {
    await sql`
      UPDATE public.company_channel_link SET is_primary = false, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND type = 'phone' AND valid_to IS NULL AND is_primary AND id <> ${phoneId}::uuid
    `.execute(trx)
    await sql`
      UPDATE public.company_channel_link SET is_primary = true, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND type = 'phone' AND id = ${phoneId}::uuid AND valid_to IS NULL
    `.execute(trx)
  }

  private inTransaction<T>(within: Transaction<Database> | undefined, run: (trx: Transaction<Database>) => Promise<T>): Promise<T> {
    return within ? run(within) : getDatabase().transaction().execute(run)
  }

  async addAddress(
    tenantId: string,
    companyId: string,
    input: {
      line_1?: string | null
      line_2?: string | null
      postal_code?: string | null
      locality?: string | null
      region?: string | null
      country_code?: string | null
      label?: string | null
      primary?: boolean
    },
    within?: Transaction<Database>
  ): Promise<string> {
    const values = addressValues(input)
    try {
      return await this.inTransaction(within, async (trx) => {
        await this.lockActiveCompany(trx, companyId, tenantId)
        const active = await this.activeAddresses(trx, companyId, tenantId)
        const primary = input.primary ?? !active.some((address) => address.primary)
        const row = await this.insertAddressWithinTransaction(
          trx,
          tenantId,
          companyId,
          values,
          primary
        )
        return row.id
      })
    } catch (error) {
      const databaseError = error as { code?: string; constraint?: string }
      if (databaseError.code === '23505' && databaseError.constraint === 'company_postal_address_active_value_key') {
        throw new OperationError('This address is already linked to the company', 'COMPANY_PROFILE_ALREADY_LINKED', 409)
      }
      throw error
    }
  }

  async updateAddress(
    tenantId: string,
    companyId: string,
    addressId: string,
    input: Partial<{
      line_1: string | null
      line_2: string | null
      postal_code: string | null
      locality: string | null
      region: string | null
      country_code: string | null
      label: string | null
      primary: true
      expected_current_fingerprint: string
    }>,
    within?: Transaction<Database>
  ): Promise<void> {
    try {
      await this.inTransaction(within, async (trx) => {
        await this.lockActiveCompany(trx, companyId, tenantId)
        const row = await sql<CompanyProfileAddress>`
          SELECT id, company_id, value_raw, line_1, line_2, locality, region, postal_code,
            country_code, label, is_primary AS primary, valid_from, valid_to
          FROM public.company_postal_address
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${addressId}::uuid AND valid_to IS NULL
          FOR UPDATE
        `.execute(trx)
        const current = row.rows[0]
        if (!current) throw new NotFoundError('Company address')
        if (
          input.expected_current_fingerprint &&
          fingerprintAddressRow(current) !== input.expected_current_fingerprint
        ) {
          throw new OperationError('Company address changed; reload before saving', 'stale', 409)
        }
        const values = addressValues({
          line_1: input.line_1 ?? current.line_1 ?? '',
          line_2: input.line_2 === undefined ? current.line_2 : input.line_2,
          postal_code: input.postal_code === undefined ? current.postal_code : input.postal_code,
          locality: input.locality === undefined ? current.locality : input.locality,
          region: input.region === undefined ? current.region : input.region,
          country_code:
            input.country_code === undefined ? current.country_code : input.country_code,
          label: input.label === undefined ? current.label : input.label,
        })
        await sql`
          UPDATE public.company_postal_address
          SET value_raw = ${values.value_raw}, line_1 = ${values.line_1}, line_2 = ${values.line_2},
            postal_code = ${values.postal_code}, locality = ${values.locality},
            region = ${values.region}, country_code = ${values.country_code}, label = ${values.label}
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${addressId}::uuid AND valid_to IS NULL
        `.execute(trx)
        if (input.primary) await this.setPrimaryAddress(trx, tenantId, companyId, addressId)
      })
    } catch (error) {
      const databaseError = error as { code?: string; constraint?: string }
      if (databaseError.code === '23505' && databaseError.constraint === 'company_postal_address_active_value_key') {
        throw new OperationError('This address is already linked to the company', 'COMPANY_PROFILE_ALREADY_LINKED', 409)
      }
      throw error
    }
  }

  async endAddress(tenantId: string, companyId: string, addressId: string, within?: Transaction<Database>): Promise<void> {
    await this.inTransaction(within, async (trx) => {
      await this.lockActiveCompany(trx, companyId, tenantId)
      const row = await sql<{ id: string }>`
        UPDATE public.company_postal_address
        SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond')
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND id = ${addressId}::uuid AND valid_to IS NULL
        RETURNING id
      `.execute(trx)
      if (!row.rows[0]) throw new NotFoundError('Active company address')
    })
  }

  async addPhone(
    tenantId: string,
    companyId: string,
    input: { value: string; label?: string | null; primary?: boolean; verified?: boolean | null },
    within?: Transaction<Database>
  ): Promise<string> {
    const raw = input.value.trim()
    const normalized = normalizeChannel('phone', raw)
    if (!normalized) throw new ValidationError('Phone number is required', 'value')
    try {
      return await this.inTransaction(within, async (trx) => {
        await this.lockActiveCompany(trx, companyId, tenantId)
        const active = await this.activePhones(trx, companyId, tenantId)
        const duplicate = active.find((phone) => phone.value_norm === normalized)
        if (duplicate) {
          throw new OperationError('This phone is already linked to the company', 'COMPANY_PROFILE_ALREADY_LINKED', 409)
        }
        const primary = input.primary ?? !active.some((phone) => phone.primary)
        const row = await this.insertPhoneWithinTransaction(
          trx,
          tenantId,
          companyId,
          { ...input, value: raw },
          primary
        )
        return row.id
      })
    } catch (error) {
      const databaseError = error as { code?: string; constraint?: string }
      if (databaseError.code === '23505' && databaseError.constraint === 'company_channel_link_active_point_key') {
        throw new OperationError('This phone is already linked to the company', 'COMPANY_PROFILE_ALREADY_LINKED', 409)
      }
      throw error
    }
  }

  async updatePhone(
    tenantId: string,
    companyId: string,
    phoneId: string,
    input: {
      label?: string | null
      primary?: true
      verified?: boolean | null
      /** The page sends it. A change in the chat is bound to what was read there. */
      expected_current_fingerprint?: string
    },
    within?: Transaction<Database>
  ): Promise<void> {
    await this.inTransaction(within, async (trx) => {
      await this.lockActiveCompany(trx, companyId, tenantId)
      const result = await sql<CompanyProfilePhone>`
        SELECT l.id, l.company_id, l.contact_point_id, l.type, l.value_raw,
          p.value_norm, l.label, l.is_primary AS primary, l.verified, l.ambiguous,
          l.valid_from, l.valid_to
        FROM public.company_channel_link l
        JOIN public.contact_point p ON p.id = l.contact_point_id AND p.tenant_id = l.tenant_id
        WHERE l.tenant_id = ${tenantId}::uuid AND l.company_id = ${companyId}::uuid
          AND l.id = ${phoneId}::uuid AND l.type = 'phone' AND l.valid_to IS NULL
        FOR UPDATE OF l
      `.execute(trx)
      const current = result.rows[0]
      if (!current) throw new NotFoundError('Active company phone')
      if (input.expected_current_fingerprint !== undefined && fingerprintPhoneRow(current) !== input.expected_current_fingerprint) {
        throw new OperationError('Company phone changed; reload before saving', 'COMPANY_PROFILE_STALE', 409)
      }
      if (input.label !== undefined) {
        await sql`
          UPDATE public.company_channel_link SET label = ${trimmed(input.label)}, updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${phoneId}::uuid AND type = 'phone' AND valid_to IS NULL
        `.execute(trx)
      }
      if (input.verified !== undefined) {
        await sql`
          UPDATE public.company_channel_link SET verified = ${input.verified}, updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${phoneId}::uuid AND type = 'phone' AND valid_to IS NULL
        `.execute(trx)
      }
      if (input.primary) await this.setPrimaryPhone(trx, tenantId, companyId, phoneId)
    })
  }

  async endPhone(tenantId: string, companyId: string, phoneId: string, within?: Transaction<Database>): Promise<void> {
    await this.inTransaction(within, async (trx) => {
      await this.lockActiveCompany(trx, companyId, tenantId)
      const result = await sql<{ id: string }>`
        UPDATE public.company_channel_link
        SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
          updated_at = now()
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND id = ${phoneId}::uuid AND type = 'phone' AND valid_to IS NULL
        RETURNING id
      `.execute(trx)
      if (!result.rows[0]) throw new NotFoundError('Active company phone')
    })
  }

  /**
   * Applies an empty-field Setup fill by default. `allowReviewedReplacement` is reserved for the
   * authenticated human-review accept path; autonomous finding application must omit it.
   */
  async applySetupFindingWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    finding: CompanyProfileFinding,
    options: { allowReviewedReplacement?: boolean } = {}
  ): Promise<{ applied: true; currentFingerprint: string | null; entityId: string | null }> {
    const company = await this.lockActiveCompany(trx, companyId, tenantId)
    if (finding.field === 'logo') {
      if (company.logo_asset_id !== finding.observed_current_asset_id) {
        throw new OperationError('Company logo changed since this suggestion was reviewed', 'COMPANY_PROFILE_STALE', 409)
      }
      throw new OperationError(
        'Logo bytes must be fetched and uploaded before binding',
        'COMPANY_PROFILE_LOGO_NOT_READY',
        409
      )
    }

    if (finding.field === 'address') {
      const current = await this.activeAddresses(trx, companyId, tenantId)
      if (addressFingerprint(current) !== finding.observed_current_fingerprint) {
        throw new OperationError('Company address changed since this suggestion was reviewed', 'COMPANY_PROFILE_STALE', 409)
      }
      if (current.length && !options.allowReviewedReplacement) {
        throw new OperationError('Company address is no longer empty', 'COMPANY_PROFILE_NOT_EMPTY', 409)
      }
      const values = addressValues(finding.proposed_value)
      const existing = current.find((row) => row.value_raw === values.value_raw)
      if (existing) {
        const currentPrimary = current.find((row) => row.primary)
        if (currentPrimary && currentPrimary.id !== existing.id) {
          await sql`
            UPDATE public.company_postal_address
            SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
              is_primary = false
            WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
              AND id = ${currentPrimary.id}::uuid AND valid_to IS NULL
          `.execute(trx)
        }
        if (!existing.primary) {
          await this.setPrimaryAddress(trx, tenantId, companyId, existing.id)
        }
        const active = await this.activeAddresses(trx, companyId, tenantId)
        return {
          applied: true,
          currentFingerprint: addressFingerprint(active),
          entityId: existing.id,
        }
      }
      const currentPrimary = current.find((row) => row.primary)
      if (currentPrimary) {
        await sql`
          UPDATE public.company_postal_address
          SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
            is_primary = false
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${currentPrimary.id}::uuid AND valid_to IS NULL
        `.execute(trx)
      }
      const inserted = await this.insertAddressWithinTransaction(
        trx,
        tenantId,
        companyId,
        values,
        true
      )
      const active = await this.activeAddresses(trx, companyId, tenantId)
      return {
        applied: true,
        currentFingerprint: addressFingerprint(active),
        entityId: inserted.id,
      }
    }

    const current = await this.activePhones(trx, companyId, tenantId)
    if (phoneFingerprint(current) !== finding.observed_current_fingerprint) {
      throw new OperationError('Company phone changed since this suggestion was reviewed', 'COMPANY_PROFILE_STALE', 409)
    }
    if (current.length && !options.allowReviewedReplacement) {
      throw new OperationError('Company phone is no longer empty', 'COMPANY_PROFILE_NOT_EMPTY', 409)
    }
    const raw = finding.proposed_value.value.trim()
    const normalized = normalizeChannel('phone', raw)
    if (!normalized) throw new ValidationError('Phone number is required', 'value')
    const existing = current.find((row) => row.value_norm === normalized)
    if (existing) {
      const currentPrimary = current.find((row) => row.primary)
      if (currentPrimary && currentPrimary.id !== existing.id) {
        await sql`
          UPDATE public.company_channel_link
          SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
            is_primary = false, updated_at = now()
          WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
            AND id = ${currentPrimary.id}::uuid AND type = 'phone' AND valid_to IS NULL
        `.execute(trx)
      }
      if (!existing.primary) {
        await this.setPrimaryPhone(trx, tenantId, companyId, existing.id)
      }
      const active = await this.activePhones(trx, companyId, tenantId)
      return {
        applied: true,
        currentFingerprint: phoneFingerprint(active),
        entityId: existing.id,
      }
    }
    const currentPrimary = current.find((row) => row.primary)
    if (currentPrimary) {
      await sql`
        UPDATE public.company_channel_link
        SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
          is_primary = false, updated_at = now()
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND id = ${currentPrimary.id}::uuid AND type = 'phone' AND valid_to IS NULL
      `.execute(trx)
    }
    const inserted = await this.insertPhoneWithinTransaction(
      trx,
      tenantId,
      companyId,
      { ...finding.proposed_value, value: raw },
      true
    )
    const active = await this.activePhones(trx, companyId, tenantId)
    return {
      applied: true,
      currentFingerprint: phoneFingerprint(active),
      entityId: inserted.id,
    }
  }

  /**
   * Undo of a Setup fill of an empty address, phone or logo. Removes exactly what Setup created,
   * and only while the active state still is what Setup left (`expectedFingerprint`); otherwise
   * nothing changes and `undone` is false. The logo image asset itself is kept.
   */
  async undoSetupFillWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    fill: { field: 'address' | 'phone' | 'logo'; entityId: string; expectedFingerprint: string }
  ): Promise<{ undone: boolean }> {
    const company = await this.lockActiveCompany(trx, companyId, tenantId)
    if (fill.field === 'logo') {
      if (company.logo_asset_id !== fill.entityId) return { undone: false }
      await sql`
        UPDATE public.company SET logo_asset_id = NULL, updated_at = now()
        WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid AND deleted_at IS NULL
      `.execute(trx)
      return { undone: true }
    }
    if (fill.field === 'address') {
      const active = await this.activeAddresses(trx, companyId, tenantId)
      if (addressFingerprint(active) !== fill.expectedFingerprint) return { undone: false }
      const ended = await sql<{ id: string }>`
        UPDATE public.company_postal_address
        SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
          is_primary = false
        WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
          AND id = ${fill.entityId}::uuid AND valid_to IS NULL
        RETURNING id
      `.execute(trx)
      return { undone: Boolean(ended.rows[0]) }
    }
    const active = await this.activePhones(trx, companyId, tenantId)
    if (phoneFingerprint(active) !== fill.expectedFingerprint) return { undone: false }
    const ended = await sql<{ id: string }>`
      UPDATE public.company_channel_link
      SET valid_to = GREATEST(clock_timestamp(), valid_from + interval '1 millisecond'),
        is_primary = false, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND company_id = ${companyId}::uuid
        AND id = ${fill.entityId}::uuid AND type = 'phone' AND valid_to IS NULL
      RETURNING id
    `.execute(trx)
    return { undone: Boolean(ended.rows[0]) }
  }

  async bindLogoWithinTransaction(
    trx: Transaction<Database>,
    tenantId: string,
    companyId: string,
    expectedCurrentAssetId: string | null,
    uploadedAssetId: string
  ): Promise<{ applied: true; currentFingerprint: string; entityId: string }> {
    const company = await this.lockActiveCompany(trx, companyId, tenantId)
    if (company.logo_asset_id !== expectedCurrentAssetId) {
      throw new OperationError('Company logo changed since it was reviewed', 'COMPANY_PROFILE_STALE', 409)
    }
    const asset = await sql<{ id: string; status: string; mime: string }>`
      SELECT a.id, a.status::text, a.mime
      FROM public.assets a
      JOIN public.asset_entity_links link
        ON link.asset_id = a.id AND link.entity_type = 'company'
        AND link.entity_id = ${companyId}::uuid
      WHERE a.tenant_id = ${tenantId}::uuid AND a.id = ${uploadedAssetId}::uuid
        AND a.deleted_at IS NULL
        AND a.status IN ('uploaded', 'processing', 'ready')
        AND a.mime = 'image/webp'
      LIMIT 1
    `.execute(trx)
    if (!asset.rows[0]) {
      throw new OperationError(
        'The uploaded company logo is unavailable or is not linked to this company',
        'COMPANY_PROFILE_LOGO_NOT_READY',
        409
      )
    }
    await sql`
      UPDATE public.company SET logo_asset_id = ${uploadedAssetId}::uuid, updated_at = now()
      WHERE tenant_id = ${tenantId}::uuid AND id = ${companyId}::uuid AND deleted_at IS NULL
    `.execute(trx)
    return {
      applied: true,
      currentFingerprint: stableFingerprint({ asset_id: uploadedAssetId }),
      entityId: uploadedAssetId,
    }
  }

  async bindUploadedLogo(
    tenantId: string,
    companyId: string,
    expectedCurrentAssetId: string | null,
    uploadedAssetId: string
  ) {
    return getDatabase().transaction().execute((trx) =>
      this.bindLogoWithinTransaction(
        trx,
        tenantId,
        companyId,
        expectedCurrentAssetId,
        uploadedAssetId
      )
    )
  }
}

export const companyProfileService = new CompanyProfileService()
