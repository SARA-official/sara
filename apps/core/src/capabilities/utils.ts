import { createHash } from 'crypto'
import { join } from 'path'
import { sql, type Kysely } from 'kysely'
import type { Database } from '../config/database'

export function sanitizeJsonString(value: string): string {
  let output = ''
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code === 0) {
      output += '\uFFFD'
      continue
    }
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = value.charCodeAt(index + 1)
      if (next >= 0xdc00 && next <= 0xdfff) {
        output += value[index] + value[index + 1]
        index += 1
      } else {
        output += '\uFFFD'
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) {
      output += '\uFFFD'
      continue
    }
    output += value[index]
  }
  return output
}

function sanitizeJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value == null) return null
  if (typeof value === 'string') return sanitizeJsonString(value)
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value === 'boolean') return value
  if (value instanceof Date) return value.toISOString()
  if (Array.isArray(value)) return value.map((item) => sanitizeJsonValue(item, seen))
  if (typeof value === 'object') {
    if (seen.has(value)) return null
    seen.add(value)
    return Object.fromEntries(
      Object.entries(value as Record<string, unknown>).map(([key, item]) => [
        sanitizeJsonString(key),
        sanitizeJsonValue(item, seen),
      ])
    )
  }
  return null
}

export function jsonb(value: unknown) {
  return sql`${JSON.stringify(sanitizeJsonValue(value ?? null))}::jsonb`
}

export function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex')
}

export function normalizeIntent(value: string): string {
  return value
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .toLowerCase()
    .replace(/[^a-z0-9\s]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
}

export function slugify(value: string, fallback = 'capability'): string {
  const slug = normalizeIntent(value).split(/\s+/).filter(Boolean).slice(0, 8).join('-')
  return slug || fallback
}

export function titleFromSlug(slug: string): string {
  return slug
    .split('-')
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join(' ')
}

export function capabilityArtifactRoot(): string {
  return (
    process.env.CAPABILITY_ARTIFACT_DIR || join(process.cwd(), '.runtime', 'capability-artifacts')
  )
}

export function artifactLocalPath(input: {
  tenantId: string
  capabilityId: string
  version: number
  attemptNumber: number
  entrypoint: string
}): string {
  return join(
    capabilityArtifactRoot(),
    input.tenantId,
    input.capabilityId,
    `v${input.version}`,
    `attempt-${input.attemptNumber}`,
    input.entrypoint
  )
}

export function artifactRef(input: {
  tenantId: string
  capabilityId: string
  version: number
  attemptNumber: number
  entrypoint: string
}): string {
  return `local-artifact://tenant/${input.tenantId}/capabilities/${input.capabilityId}/v${input.version}/attempt-${input.attemptNumber}/${input.entrypoint}`
}

const ARTIFACT_REF_UUID_SEGMENT = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu
const ARTIFACT_REF_VERSION_SEGMENT = /^v([1-9][0-9]*)$/u
const ARTIFACT_REF_ATTEMPT_SEGMENT = /^attempt-(0|[1-9][0-9]*)$/u
const ARTIFACT_REF_ID_SEGMENT = /^[A-Za-z0-9-]+$/
const ARTIFACT_REF_ENTRYPOINT = /^[A-Za-z0-9_][A-Za-z0-9_.-]*$/

export function pathFromArtifactRef(ref: string): string | null {
  const prefix = 'local-artifact://tenant/'
  if (!ref.startsWith(prefix)) return null
  const parts = ref.slice(prefix.length).split('/')
  if (parts.length !== 6) return null
  const [tenantId, capabilitiesLiteral, capabilityId, versionPart, attemptPart, entrypoint] = parts
  if (capabilitiesLiteral !== 'capabilities') return null
  const versionMatch = ARTIFACT_REF_VERSION_SEGMENT.exec(versionPart ?? '')
  const attemptMatch = ARTIFACT_REF_ATTEMPT_SEGMENT.exec(attemptPart ?? '')
  if (
    !tenantId ||
    !capabilityId ||
    !entrypoint ||
    !ARTIFACT_REF_UUID_SEGMENT.test(tenantId) ||
    !ARTIFACT_REF_UUID_SEGMENT.test(capabilityId) ||
    !versionMatch ||
    !attemptMatch ||
    !ARTIFACT_REF_ENTRYPOINT.test(entrypoint) ||
    entrypoint.includes('..')
  ) {
    return null
  }
  const version = Number(versionMatch[1])
  const attemptNumber = Number(attemptMatch[1])
  if (!Number.isSafeInteger(version) || !Number.isSafeInteger(attemptNumber)) return null
  return artifactLocalPath({
    tenantId,
    capabilityId,
    version,
    attemptNumber,
    entrypoint,
  })
}

/**
 * Strict canonical comparison: `ref` is accepted only when it is byte-for-byte the ref that
 * `artifactRef` writes for these row values. No alias forms (`v01`, `attempt-01`), no foreign
 * tenant/capability/version segments, no path-like ids or entrypoints. Deliberately independent of
 * `pathFromArtifactRef`, so repairing that parser cannot widen what a caller is allowed to read.
 */
export function canonicalArtifactRefMatches(
  ref: string,
  expected: {
    tenantId: string
    capabilityId: string
    version: number
    attemptNumber: number
    entrypoint: string
  }
): boolean {
  if (
    !ARTIFACT_REF_ID_SEGMENT.test(expected.tenantId) ||
    !ARTIFACT_REF_ID_SEGMENT.test(expected.capabilityId) ||
    !Number.isSafeInteger(expected.version) ||
    expected.version < 1 ||
    !Number.isSafeInteger(expected.attemptNumber) ||
    expected.attemptNumber < 1 ||
    !ARTIFACT_REF_ENTRYPOINT.test(expected.entrypoint) ||
    expected.entrypoint.includes('..')
  ) {
    return false
  }
  return ref === artifactRef(expected)
}

/**
 * Binds a stored artifact row's `content_ref` to the row itself before anything reads through it:
 * the expected ref is recomputed from the row's own tenant, capability, version number and attempt
 * number, all looked up under the row's tenant. A row without an attempt cannot be bound.
 */
export async function artifactRefBoundToRow(
  db: Kysely<Database>,
  artifact: {
    tenant_id: string
    capability_id: string
    capability_version_id: string
    attempt_id: string | null
    entrypoint: string | null
    content_ref: string
  }
): Promise<boolean> {
  if (!artifact.attempt_id || !artifact.entrypoint) return false
  const version = await db
    .selectFrom('capability_versions')
    .select(['version'])
    .where('tenant_id', '=', artifact.tenant_id)
    .where('capability_id', '=', artifact.capability_id)
    .where('id', '=', artifact.capability_version_id)
    .executeTakeFirst()
  if (!version) return false
  const attempt = await db
    .selectFrom('capability_attempts')
    .select(['attempt_number'])
    .where('tenant_id', '=', artifact.tenant_id)
    .where('capability_id', '=', artifact.capability_id)
    .where('capability_version_id', '=', artifact.capability_version_id)
    .where('id', '=', artifact.attempt_id)
    .executeTakeFirst()
  if (!attempt) return false
  return canonicalArtifactRefMatches(artifact.content_ref, {
    tenantId: artifact.tenant_id,
    capabilityId: artifact.capability_id,
    version: Number(version.version),
    attemptNumber: Number(attempt.attempt_number),
    entrypoint: artifact.entrypoint,
  })
}
