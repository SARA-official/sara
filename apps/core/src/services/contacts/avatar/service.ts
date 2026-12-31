import { createHash, randomUUID } from 'crypto'
import { sql } from 'kysely'
import sharp from 'sharp'
import { getDatabase } from '../../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { OperationError } from '../../../utils/errors'
import {
  assetService,
  AssetNotFoundError,
  readableImageAttachmentMail,
  imageAttachmentNoAi,
} from '../../AssetService'
import { avatarStorageService } from '../../AvatarStorageService'
import { contactService, getContactDetails } from '../../ContactService'
import type { RequestActorContext } from '../../logging/types'
import {
  mailAttachmentAssetAccessPredicate,
  resolvePreparedObjectMailboxAccess,
  type PreparedObjectMailboxAccess,
} from '../../prepared-metadata/PreparedObjectReadService'
import {
  assertProviderEgressEnvironmentAllowed,
  normalizeProviderUrl,
  providerFetch,
  ProviderEgressError,
} from '../../providerEgress'
import { extractContactAddresses } from '../../retrieval/contactAddresses'
import { tenantApiKeyService } from '../../TenantApiKeyService'

type AvatarCandidate = {
  id: string
  image_url: string
  source: 'external_contact' | 'gravatar' | 'serper' | 'duckduckgo'
  label: string
  confidence: number
  query?: string
  source_page_url?: string | null
}

function normalizeHttpsImageUrl(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const input = value.trim()
  if (!input) return null
  try {
    const parsed = new URL(input)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') return null
    if (parsed.protocol === 'http:') {
      parsed.protocol = 'https:'
    }
    return parsed.toString()
  } catch {
    return null
  }
}

function normalizeEmail(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const normalized = value.trim().toLowerCase()
  return normalized.length > 0 ? normalized : null
}

function extractFirstEmail(value: unknown): string | null {
  if (!value) return null
  if (typeof value === 'string') return normalizeEmail(value)
  if (Array.isArray(value)) {
    for (const entry of value) {
      const nested = extractFirstEmail(entry)
      if (nested) return nested
    }
    return null
  }
  if (typeof value === 'object') {
    const row = value as Record<string, unknown>
    return (
      normalizeEmail(row.email) ||
      normalizeEmail(row.address) ||
      normalizeEmail(row.value) ||
      normalizeEmail(row.raw)
    )
  }
  return null
}

function collectImageUrls(value: unknown, maxDepth = 4): string[] {
  const result = new Set<string>()
  const visited = new Set<unknown>()

  const walk = (input: unknown, depth: number) => {
    if (!input || depth > maxDepth || visited.has(input)) return
    if (typeof input === 'string') {
      const normalized = normalizeHttpsImageUrl(input)
      if (normalized && /\.(png|jpe?g|gif|webp|bmp|svg)(\?|$)/i.test(normalized)) {
        result.add(normalized)
      }
      return
    }

    if (Array.isArray(input)) {
      visited.add(input)
      for (const item of input) {
        walk(item, depth + 1)
      }
      return
    }

    if (typeof input === 'object') {
      visited.add(input)
      const row = input as Record<string, unknown>

      const directKeys = [
        'photo_url',
        'photoUrl',
        'picture',
        'avatar',
        'avatar_url',
        'url',
        'image',
        'image_url',
      ]
      for (const key of directKeys) {
        const normalized = normalizeHttpsImageUrl(row[key])
        if (normalized) {
          result.add(normalized)
        }
      }

      for (const nested of Object.values(row)) {
        walk(nested, depth + 1)
      }
    }
  }

  walk(value, 0)
  return Array.from(result)
}

function topBiasedSquareCrop(width: number, height: number) {
  const side = Math.min(width, height)
  const left = Math.max(0, Math.floor((width - side) / 2))
  const centeredTop = Math.max(0, Math.floor((height - side) / 2))
  const topBias = height > width ? Math.floor((height - side) * 0.2) : centeredTop
  const top = Math.max(0, Math.min(height - side, topBias))
  return { left, top, side }
}

export type AvatarCropHint = {
  zoom?: number
  offset_x?: number
  offset_y?: number
}

function clampNumber(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value))
}

function userAdjustedSquareCrop(
  width: number,
  height: number,
  hint: AvatarCropHint
): { left: number; top: number; side: number } {
  const minSide = Math.min(width, height)
  const rawZoom = typeof hint.zoom === 'number' ? hint.zoom : 1
  const zoom = clampNumber(rawZoom, 1, 2.5)
  const side = Math.max(1, Math.floor(minSide / zoom))

  const maxLeft = Math.max(0, width - side)
  const maxTop = Math.max(0, height - side)
  const baseLeft = maxLeft / 2
  const baseTop = maxTop > 0 ? maxTop * 0.2 : 0

  const offsetX = clampNumber(typeof hint.offset_x === 'number' ? hint.offset_x : 0, -100, 100)
  const offsetY = clampNumber(typeof hint.offset_y === 'number' ? hint.offset_y : 0, -100, 100)

  const left = Math.round(clampNumber(baseLeft + (offsetX / 100) * (maxLeft / 2), 0, maxLeft))
  const top = Math.round(clampNumber(baseTop + (offsetY / 100) * (maxTop / 2), 0, maxTop))

  return { left, top, side }
}

async function processAvatarTo256Webp(input: Buffer, hint?: AvatarCropHint): Promise<Buffer> {
  const image = sharp(input, { failOn: 'none' }).rotate()
  const metadata = await image.metadata()
  const width = metadata.width || 0
  const height = metadata.height || 0

  if (!width || !height) {
    throw new Error('Unsupported or unreadable image')
  }

  const crop =
    hint && Object.keys(hint).length > 0
      ? userAdjustedSquareCrop(width, height, hint)
      : topBiasedSquareCrop(width, height)
  return image
    .extract({
      left: crop.left,
      top: crop.top,
      width: crop.side,
      height: crop.side,
    })
    .resize(256, 256, { fit: 'cover' })
    .webp({ quality: 82, effort: 5 })
    .toBuffer()
}

const MAX_AVATAR_DOWNLOAD_BYTES = 12 * 1024 * 1024

function fetchAvatarUrl(url: string, init: RequestInit, probe = false) {
  return providerFetch(normalizeProviderUrl(url).href, init, {
    serverPurpose: 'public_contact_avatar_image',
    maxRedirects: 20,
    // Reachability uses the response headers and cancels any body without reading it.
    maxBytes: probe ? Infinity : MAX_AVATAR_DOWNLOAD_BYTES,
    streamResponse: probe,
  })
}

async function fetchImageBufferFromUrl(url: string): Promise<Buffer> {
  const controller = new AbortController()
  const timeout = setTimeout(() => controller.abort(), 12_000)

  try {
    const response = await fetchAvatarUrl(url, {
      method: 'GET',
      signal: controller.signal,
      headers: {
        Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
      },
    })

    if (!response.ok) {
      throw new Error(`Failed to download image (${response.status})`)
    }

    const contentType = String(response.headers.get('content-type') || '')
    if (!contentType.toLowerCase().startsWith('image/')) {
      throw new Error('URL does not point to an image')
    }

    const bytes = Buffer.from(await response.arrayBuffer())
    if (bytes.length <= 0) {
      throw new Error('Downloaded image is empty')
    }
    if (bytes.length > MAX_AVATAR_DOWNLOAD_BYTES) {
      throw new Error('Image too large. Maximum size is 12MB')
    }
    return bytes
  } catch (error) {
    if (error instanceof ProviderEgressError && error.code === 'PROVIDER_EGRESS_RESPONSE_TOO_LARGE') {
      throw new Error('Image too large. Maximum size is 12MB')
    }
    throw error
  } finally {
    clearTimeout(timeout)
  }
}

async function isReachableImageUrl(url: string): Promise<boolean> {
  const tryRequest = async (method: 'HEAD' | 'GET') => {
    const controller = new AbortController()
    const timeout = setTimeout(() => controller.abort(), 4_000)
    try {
      const response = await fetchAvatarUrl(url, {
        method,
        redirect: 'follow',
        signal: controller.signal,
        headers:
          method === 'GET'
            ? {
                Accept: 'image/avif,image/webp,image/apng,image/*,*/*;q=0.8',
                Range: 'bytes=0-2048',
              }
            : undefined,
      }, true)
      await response.body?.cancel()

      if (!response.ok) return false
      const contentType = String(response.headers.get('content-type') || '').toLowerCase()
      return contentType.startsWith('image/')
    } catch {
      return false
    } finally {
      clearTimeout(timeout)
    }
  }

  // Some hosts block HEAD, so we fallback to GET-range probe.
  const headOk = await tryRequest('HEAD')
  if (headOk) return true
  return tryRequest('GET')
}

export async function searchDuckDuckGoImages(
  query: string,
  limit: number
): Promise<AvatarCandidate[]> {
  assertProviderEgressEnvironmentAllowed()
  const encodedQuery = encodeURIComponent(query)
  const htmlResponse = await fetch(`https://duckduckgo.com/?q=${encodedQuery}`, {
    method: 'GET',
    headers: {
      Accept: 'text/html',
    },
  })
  if (!htmlResponse.ok) return []
  const html = await htmlResponse.text()
  const vqdMatch = html.match(/vqd="([^"]+)"/)
  if (!vqdMatch?.[1]) return []

  const vqd = encodeURIComponent(vqdMatch[1])
  const imageResponse = await fetch(
    `https://duckduckgo.com/i.js?l=wt-wt&o=json&q=${encodedQuery}&vqd=${vqd}&f=,,,,&p=1`,
    {
      method: 'GET',
      headers: {
        Accept: 'application/json, text/javascript,*/*;q=0.01',
        Referer: 'https://duckduckgo.com/',
      },
    }
  )
  if (!imageResponse.ok) return []

  const payload = (await imageResponse.json().catch(() => null)) as {
    results?: Array<{
      image?: string
      title?: string
      url?: string
      width?: number
      height?: number
    }>
  } | null

  const results = (payload?.results || []).slice(0, Math.max(1, limit))
  return results
    .map((row) => ({
      row,
      normalized: normalizeHttpsImageUrl(row.image),
    }))
    .filter((entry) => Boolean(entry.normalized))
    .map((row, index) => {
      const width = Number(row.row.width || 0)
      const height = Number(row.row.height || 0)
      const aspect = width > 0 && height > 0 ? width / height : 1
      const portraitBonus = aspect >= 0.7 && aspect <= 1.35 ? 0.08 : 0
      const resolutionBonus = width >= 256 && height >= 256 ? 0.05 : 0

      return {
        id: randomUUID(),
        image_url: row.normalized as string,
        source: 'duckduckgo' as const,
        label: row.row.title || `Web image ${index + 1}`,
        confidence: Math.min(0.75, 0.5 + portraitBonus + resolutionBonus),
        query,
        source_page_url: row.row.url || null,
      }
    })
}

export async function requestContactImagesFromSerper(
  apiKey: string,
  query: string,
  count: number
): Promise<Response> {
  assertProviderEgressEnvironmentAllowed()
  return fetch('https://google.serper.dev/images', {
    method: 'POST',
    headers: {
      'X-API-KEY': apiKey,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ q: query, num: count }),
  })
}

async function ensureContactImagesFolderId(
  tenantId: string,
  userId: string
): Promise<string | null> {
  try {
    const folders = await assetService.listFolders(tenantId)
    const existing = folders.find(
      (folder) =>
        String(folder.name || '')
          .trim()
          .toLowerCase() === 'contact images' && !folder.parent_id
    )
    if (existing?.id) {
      return existing.id
    }

    const created = await assetService.createFolder({
      tenant_id: tenantId,
      actor_id: userId,
      name: 'Contact Images',
      parent_id: null,
    })
    return created?.id || null
  } catch {
    return null
  }
}

async function ingestContactAvatarToDam(input: {
  tenantId: string
  userId: string
  contactId: string
  fullName: string
  imageBuffer: Buffer
  log: AvatarLogger
}): Promise<string | null> {
  try {
    const folderId = await ensureContactImagesFolderId(input.tenantId, input.userId)

    const init = await assetService.initUpload({
      tenant_id: input.tenantId,
      owner_id: input.userId,
      filename: `contact-${input.contactId}.webp`,
      mime: 'image/webp',
      size: input.imageBuffer.length,
      title: `${input.fullName} Avatar`,
      description: 'Contact profile image',
      entity_links: [{ entity_type: 'contact', entity_id: input.contactId }],
    })

    const uploadResponse = await fetch(init.signed_upload_url, {
      method: 'PUT',
      headers: {
        'content-type': 'image/webp',
      },
      body: input.imageBuffer,
    })

    if (!uploadResponse.ok) {
      throw new Error(`DAM signed upload failed (${uploadResponse.status})`)
    }

    const asset = await assetService.finalizeUpload({
      tenant_id: input.tenantId,
      actor_id: input.userId,
      asset_id: init.asset_id,
      asset_version_id: init.asset_version_id,
      actual_size: input.imageBuffer.length,
      detected_mime: 'image/webp',
    })

    if (folderId) {
      const existingFolders = Array.isArray(asset?.folders)
        ? asset.folders
            .map((folder: any) => folder?.id)
            .filter((id: unknown): id is string => typeof id === 'string')
        : []

      await assetService.updateAsset({
        tenant_id: input.tenantId,
        actor_id: input.userId,
        asset_id: asset.id,
        folder_ids: Array.from(new Set([...existingFolders, folderId])),
      })
    }

    return asset?.id || null
  } catch (error) {
    input.log.warn(
      { error, contactId: input.contactId },
      'Contact avatar saved but DAM ingestion failed'
    )
    return null
  }
}

async function listWebAvatarCandidates(
  tenantId: string,
  details: NonNullable<Awaited<ReturnType<typeof getContactDetails>>>
) {
  const person = details.person as Record<string, any>
  const fullName = [person.title_before, person.first_name, person.last_name, person.title_after]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
  const company =
    details.companies?.[0]?.name ||
    person.external_contact?.org_name ||
    person.contacts?.organization ||
    null

  const email =
    normalizeEmail(person?.contacts?.email) ||
    extractFirstEmail(person?.contacts?.emails) ||
    extractFirstEmail(person?.external_contact?.emails)

  const dedup = new Set<string>()
  const candidates: AvatarCandidate[] = []
  const blockedImageHosts = new Set(['media.licdn.com', 'licdn.com'])

  const addCandidate = (candidate: Omit<AvatarCandidate, 'id'>) => {
    const normalizedUrl = normalizeHttpsImageUrl(candidate.image_url)
    if (!normalizedUrl) return
    let host = ''
    try {
      host = new URL(normalizedUrl).hostname.toLowerCase()
    } catch {
      return
    }
    if (blockedImageHosts.has(host) || host.endsWith('.licdn.com')) return
    if (dedup.has(normalizedUrl)) return
    const normalizedSourceUrl = normalizeHttpsImageUrl(candidate.source_page_url || null)
    dedup.add(normalizedUrl)
    candidates.push({
      id: randomUUID(),
      ...candidate,
      image_url: normalizedUrl,
      source_page_url: normalizedSourceUrl,
    })
  }

  const externalUrls = collectImageUrls(person?.external_contact)
  externalUrls.slice(0, 6).forEach((url, index) =>
    addCandidate({
      image_url: url,
      source: 'external_contact',
      label: `Imported contact image ${index + 1}`,
      confidence: 0.85,
    })
  )

  if (email) {
    const hash = createHash('md5').update(email).digest('hex')
    addCandidate({
      image_url: `https://www.gravatar.com/avatar/${hash}?s=512&d=404`,
      source: 'gravatar',
      label: 'Gravatar',
      confidence: 0.55,
    })
  }

  const serperApiKey = await tenantApiKeyService.findActiveSearchKey(tenantId, 'serper')
  const queryParts = [email, fullName, company].filter(
    (part): part is string => typeof part === 'string' && part.trim().length > 0
  )
  const exactQuery = queryParts.join(' ')
  const mediumQuery = [fullName, company].filter(Boolean).join(' ')
  const broadQuery = fullName
  const queries = [exactQuery, mediumQuery, broadQuery].filter(
    (value, index, arr) => value.length > 0 && arr.indexOf(value) === index
  )

  if (serperApiKey) {
    for (let i = 0; i < queries.length; i++) {
      const query = queries[i]
      try {
        const response = await requestContactImagesFromSerper(serperApiKey, query, i === 0 ? 8 : 5)
        if (!response.ok) {
          continue
        }

        const payload = (await response.json().catch(() => null)) as {
          images?: Array<{ imageUrl?: string; sourceUrl?: string; title?: string }>
        } | null

        for (const image of payload?.images || []) {
          if (!image?.imageUrl) continue
          addCandidate({
            image_url: image.imageUrl,
            source: 'serper',
            label: image.title || `Search result (${i + 1})`,
            confidence: i === 0 ? 0.72 : i === 1 ? 0.62 : 0.52,
            query,
            source_page_url: image.sourceUrl || null,
          })
        }
      } catch {
        // Ignore individual search errors and continue.
      }
    }
  } else {
    // Keyless fallback for best-effort web suggestions in dev and non-Serper setups.
    for (let i = 0; i < queries.length; i++) {
      const query = queries[i]
      try {
        const ddg = await searchDuckDuckGoImages(query, i === 0 ? 8 : 5)
        for (const candidate of ddg) {
          addCandidate({
            image_url: candidate.image_url,
            source: candidate.source,
            label: candidate.label,
            confidence: i === 0 ? Math.max(candidate.confidence, 0.66) : candidate.confidence,
            query: candidate.query,
            source_page_url: candidate.source_page_url,
          })
        }
      } catch {
        // Ignore fallback search failures.
      }
    }
  }

  // Return only candidates that actually resolve to image content.
  const validatedCandidates = await Promise.all(
    candidates.slice(0, 24).map(async (candidate) => ({
      candidate,
      ok: await isReachableImageUrl(candidate.image_url),
    }))
  )

  const filteredCandidates = validatedCandidates
    .filter((entry) => entry.ok)
    .map((entry) => entry.candidate)
    .sort((a, b) => b.confidence - a.confidence)
    .slice(0, 12)

  return {
    full_name: fullName,
    company,
    email,
    has_serper: Boolean(serperApiKey),
    candidates: filteredCandidates,
  }
}

export type ContactAvatarSource =
  | { kind: 'upload'; bytes: Buffer }
  | { kind: 'url'; image_url: string }
  | { kind: 'asset'; asset_id: string; email_attachment_id?: string }
  | { kind: 'mail_attachment'; email_attachment_id: string }

type AvatarLogger = {
  warn(context: { error: unknown; contactId: string }, message: string): void
}

type ContactAvatarPrincipal = {
  tenantId: string
  principalUserId: string
  contactId: string
  aiCaller: boolean
}

type MailAvatarCandidate = {
  source: 'mail'
  asset_id: string | null
  email_attachment_id: string
  email_message_id: string
  filename: string | null
  mime: string
  is_inline: boolean
  sent_at: string | null
  subject: string | null
  filename_mentions_contact: boolean
  preview_url: string | null
}

type MailAvatarSourceDetails = {
  asset_id: string | null
  filename: string | null
  email_message_id: string | null
  sent_at: string | null
  subject: string | null
}

async function contactMailboxAccess(input: ContactAvatarPrincipal) {
  return resolvePreparedObjectMailboxAccess(getDatabase(), { use: 'reading',
    tenantId: input.tenantId,
    userId: input.principalUserId,
  })
}

async function findContactMailImages(
  input: ContactAvatarPrincipal,
  mailboxAccess: PreparedObjectMailboxAccess,
  contactAddresses: unknown,
  emailAttachmentId?: string
) {
  if (!mailboxAccess.hasActiveMailbox) return []
  const addresses = extractContactAddresses(contactAddresses)
  return getDatabase()
    .selectFrom('email_attachment as ea')
    .innerJoin('email_message as em', (join) =>
      join
        .onRef('em.id', '=', 'ea.email_message_id')
        .onRef('em.tenant_id', '=', 'ea.tenant_id')
        .onRef('em.user_id', '=', 'ea.user_id')
        .onRef('em.source_account_id', '=', 'ea.source_account_id')
        .onRef('em.source_provider', '=', 'ea.source_provider')
    )
    .leftJoin('assets as a', (join) =>
      join
        .onRef('a.id', '=', 'ea.asset_id')
        .onRef('a.tenant_id', '=', 'ea.tenant_id')
        .on('a.deleted_at', 'is', null)
        .on('a.status', '!=', 'deleted')
    )
    .leftJoin('asset_versions as av', (join) =>
      join
        .onRef('av.asset_id', '=', 'a.id')
        .onRef('av.version_number', '=', 'a.current_version')
        .on('av.deleted_at', 'is', null)
        .on('av.status', '!=', 'deleted')
    )
    .select([
      'a.id as asset_id',
      'ea.id as email_attachment_id',
      'em.id as email_message_id',
      'ea.filename',
      'ea.mime_type as mime',
      'ea.is_inline',
      'em.sent_at',
      'em.subject',
      'a.status as asset_status',
      'av.status as version_status',
      sql<string | null>`ea.dam_error->>'code'`.as('provider_failure'),
      sql<boolean>`(COALESCE(a.no_ai_usage, false) OR ${imageAttachmentNoAi('em', 'ea.id')})`.as(
        'no_ai_usage'
      ),
    ])
    .where('ea.tenant_id', '=', input.tenantId)
    .where('ea.mime_type', 'like', 'image/%')
    .where('ea.deleted_at', 'is', null)
    .where(readableImageAttachmentMail('em', mailboxAccess))
    .where((eb) =>
      eb.or([
        eb('a.id', 'is', null),
        mailAttachmentAssetAccessPredicate(
          { tenantId: 'ea.tenant_id', assetId: 'a.id' },
          mailboxAccess
        ),
      ])
    )
    .where((eb) => {
      const senderLink = eb.exists(
        eb
          .selectFrom('email_contact_link as link')
          .select('link.email_message_id')
          .whereRef('link.tenant_id', '=', 'em.tenant_id')
          .whereRef('link.email_message_id', '=', 'em.id')
          .where('link.contact_id', '=', input.contactId)
          .where('link.link_role', '=', 'from')
      )
      return addresses.length
        ? eb.or([eb('em.from_email_norm', 'in', addresses), senderLink])
        : senderLink
    })
    .$if(emailAttachmentId !== undefined, (query) => query.where('ea.id', '=', emailAttachmentId!))
    .execute()
}

export async function listContactAvatarCandidates(
  input: ContactAvatarPrincipal & {
    mailboxAccess?: PreparedObjectMailboxAccess
  }
) {
  const details = await getContactDetails(input.contactId, input.tenantId)
  if (!details) throw new OperationError('Person not found', 'NOT_FOUND', 404)
  if (input.aiCaller) await assertAvatarContactAiVisible(input)

  const mailboxAccess = input.mailboxAccess ?? (await contactMailboxAccess(input))
  const rows = await findContactMailImages(input, mailboxAccess, details.person.contacts)
  const reasons: Record<string, number> = {}
  let unavailable = 0
  let withheldNoAi = 0
  const names = [details.person.first_name, details.person.last_name]
    .filter((name): name is string => typeof name === 'string' && name.trim().length > 0)
    .map((name) => name.trim().normalize('NFC').toLowerCase())

  const mailCandidates: MailAvatarCandidate[] = []
  for (const row of rows) {
    if (input.aiCaller && row.no_ai_usage) {
      withheldNoAi++
      continue
    }
    if (
      (row.provider_failure === 'ATTACHMENT_DELETED_AT_PROVIDER' ||
        row.provider_failure === 'ATTACHMENT_BYTES_UNAVAILABLE') &&
      row.version_status !== 'ready' &&
      row.version_status !== 'processing'
    ) {
      unavailable++
      reasons[row.provider_failure] = (reasons[row.provider_failure] ?? 0) + 1
      continue
    }
    let previewUrl: string | null = null
    if (row.asset_id && row.asset_status === 'ready' && row.version_status === 'ready') {
      try {
        const asset = await assetService.getById(input.tenantId, row.asset_id, {
          mailbox_access: mailboxAccess,
        })
        previewUrl = asset.thumbnail_image_url ?? null
      } catch (error) {
        if (!(error instanceof AssetNotFoundError)) throw error
      }
    }
    const filename = row.filename?.normalize('NFC').toLowerCase() ?? ''
    mailCandidates.push({
      source: 'mail',
      asset_id: row.asset_id,
      email_attachment_id: row.email_attachment_id,
      email_message_id: row.email_message_id,
      filename: row.filename,
      mime: row.mime!,
      is_inline: row.is_inline,
      sent_at: row.sent_at?.toISOString() ?? null,
      subject: row.subject,
      filename_mentions_contact: names.some((name) => filename.includes(name)),
      preview_url: previewUrl,
    })
  }
  mailCandidates.sort(
    (first, second) =>
      Number(second.filename_mentions_contact) - Number(first.filename_mentions_contact) ||
      Number(first.is_inline) - Number(second.is_inline) ||
      (second.sent_at ?? '').localeCompare(first.sent_at ?? '') ||
      (first.filename ?? '').localeCompare(second.filename ?? '') ||
      first.email_attachment_id.localeCompare(second.email_attachment_id)
  )
  const web = await listWebAvatarCandidates(input.tenantId, details)

  return {
    ...web,
    candidates: [...mailCandidates, ...web.candidates],
    mail_images_unavailable: { count: unavailable, reasons },
    withheld_no_ai: withheldNoAi,
  }
}

async function assertAvatarContactAiVisible(input: ContactAvatarPrincipal) {
  const visible = await getDatabase()
    .selectFrom('contact')
    .select('contact.id')
    .where('contact.tenant_id', '=', input.tenantId)
    .where('contact.id', '=', input.contactId)
    .where(
      connectorContactAiVisibilityPredicate({
        tenantIdColumn: 'contact.tenant_id',
        contactIdColumn: 'contact.id',
      })
    )
    .where((eb) =>
      eb.not(
        eb.exists(
          eb
            .selectFrom('object_ref as ref')
            .select('ref.id')
            .whereRef('ref.tenant_id', '=', 'contact.tenant_id')
            .where('ref.object_type', '=', 'contact')
            .whereRef('ref.object_id', '=', 'contact.id')
            .where((ref) =>
              ref.or([ref('ref.no_ai_usage', '=', true), ref('ref.deleted_at', 'is not', null)])
            )
        )
      )
    )
    .executeTakeFirst()
  if (!visible) {
    throw new OperationError('This contact is excluded from AI use.', 'POLICY_DENIED', 403)
  }
}

export async function setContactAvatar(
  input: ContactAvatarPrincipal & {
    source: ContactAvatarSource
    crop?: AvatarCropHint
    urlSource?: string
    actorContext: RequestActorContext
    log?: AvatarLogger
    beforeMailRead?: () => Promise<void>
  }
) {
  const { tenantId, principalUserId: userId, contactId: id } = input
  const person = await contactService.getByIdForTenant(id, tenantId)
  if (!person) throw new OperationError('Person not found', 'NOT_FOUND', 404)
  if (person.deleted_at) {
    throw new OperationError(
      'Contact is in the trash; restore it before changing its avatar',
      'CONTACT_IN_TRASH',
      409
    )
  }
  if (input.aiCaller) await assertAvatarContactAiVisible(input)

  let bytes: Buffer
  let source: string
  let sourceDetails: MailAvatarSourceDetails | null = null
  let sourceAttachmentId: string | null = null
  const actor = { tenantId, userId, aiCaller: input.aiCaller }
  if (input.source.kind === 'upload') {
    bytes = input.source.bytes
    source = 'upload'
  } else if (input.source.kind === 'url') {
    bytes = await fetchImageBufferFromUrl(input.source.image_url)
    const urlSource = input.urlSource?.trim()
    source = urlSource === 'mail' || urlSource === 'dam' ? 'url' : input.urlSource || 'url'
  } else if (input.source.kind === 'asset') {
    const { asset_id } = input.source
    const image = await assetService.readImageBytesForPrincipal({
      ...actor,
      assetId: asset_id,
      preferredEmailAttachmentId: input.source.email_attachment_id,
      beforeMailRead: input.beforeMailRead,
    })
    if (!image) throw new OperationError('Image not found', 'NOT_FOUND', 404)
    bytes = image.bytes
    source = image.mail ? 'mail' : 'dam'
    sourceAttachmentId = image.mail?.email_attachment_id ?? null
    sourceDetails = {
      asset_id,
      filename: image.filename,
      email_message_id: image.mail?.email_message_id ?? null,
      sent_at: image.mail?.sent_at?.toISOString() ?? null,
      subject: image.mail?.subject ?? null,
    }
  } else {
    await input.beforeMailRead?.()
    const access = await contactMailboxAccess(input)
    const [mail] = await findContactMailImages(
      input,
      access,
      person.contacts,
      input.source.email_attachment_id
    )
    if (!mail) throw new OperationError('Image not found', 'NOT_FOUND', 404)
    if (input.aiCaller && mail.no_ai_usage) {
      throw new OperationError('This image is excluded from AI use.', 'POLICY_DENIED', 403)
    }
    const image = mail.asset_id
      ? await assetService.readImageBytesForPrincipal({ ...actor, assetId: mail.asset_id })
      : await assetService.readMailAttachmentImageBytesForPrincipal({
          ...actor,
          emailAttachmentId: mail.email_attachment_id,
        })
    if (!image) throw new OperationError('Image not found', 'NOT_FOUND', 404)
    bytes = image.bytes
    source = 'mail'
    sourceAttachmentId = mail.email_attachment_id
    sourceDetails = {
      asset_id: mail.asset_id,
      filename: mail.filename || image.filename,
      email_message_id: mail.email_message_id,
      sent_at: mail.sent_at?.toISOString() ?? null,
      subject: mail.subject,
    }
  }

  const processedBuffer = await processAvatarTo256Webp(bytes, input.crop)
  const avatar = await avatarStorageService.storeAvatar({
    kind: 'contact',
    tenantId,
    subjectId: id,
    bytes: processedBuffer,
    contentType: 'image/webp',
  })

  const fullName = [person.title_before, person.first_name, person.last_name, person.title_after]
    .filter((part) => typeof part === 'string' && part.trim().length > 0)
    .join(' ')
  // The legacy upload and URL flows keep their DAM copy. An existing asset or private
  // mailbox attachment is already a source and only needs its private contact avatar copy.
  const damAssetId = sourceDetails
    ? null
    : await ingestContactAvatarToDam({
        tenantId,
        userId,
        contactId: id,
        fullName: fullName || `${person.first_name} ${person.last_name}`,
        imageBuffer: processedBuffer,
        log: input.log ?? console,
      })

  const metadata = {
    ...(person.metadata && typeof person.metadata === 'object' ? person.metadata : {}),
    avatar_source: source,
    avatar_asset_id: damAssetId,
    avatar_updated_at: new Date().toISOString(),
    avatar_source_asset_id: sourceDetails?.asset_id ?? null,
    avatar_source_email_message_id: sourceDetails?.email_message_id ?? null,
    avatar_source_email_attachment_id: sourceAttachmentId,
  }
  const updated = await contactService.update(
    id,
    { avatar_url: avatar.url, metadata },
    tenantId,
    input.actorContext
  )
  await avatarStorageService.setContactAvatarReference({ tenantId, contactId: id, avatar })

  return {
    avatar_url: updated.avatar_url || avatar.url,
    dam_asset_id: damAssetId,
    source,
    ...(sourceDetails ? { source_details: sourceDetails } : {}),
  }
}
