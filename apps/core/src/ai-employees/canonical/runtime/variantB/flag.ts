import { env } from '../../../../config/env'

/**
 * Variant B A/B/C arm selector.
 *
 * A is the default for everyone, including the owner and every account that is not explicitly
 * named as a test account. Only explicitly named test-account user ids can receive B or C.
 * An unknown arm, an incomplete environment or a missing user id resolves to A; it never falls
 * back to B. The selector is a test/A-B control, not a user-facing setting.
 */
export type VariantBContextArm = 'A' | 'B' | 'C'

export interface VariantBArmEnvironment {
  VARIANT_B_TEST_USER_ARMS?: string | null
  VARIANT_B_TEST_USER_IDS?: readonly string[] | string | null
  VARIANT_B_TEST_ARM?: string | null
  SARA_TURN_ENTRY_OWNER_USER_ID?: string | null
  SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID?: string | null
}

export interface VariantBArmInput {
  userId?: string | null
  owner?: boolean | null
  /** Canonical tenant role from the authenticated server context. */
  role?: string | null
  isPlatformAdmin?: boolean | null
  environment?: VariantBArmEnvironment
}

export interface VariantBArmCapabilities {
  minimalPrompt: boolean
  prewarm: boolean
  onDemandGate: boolean
}

const OWNER_ROLES = new Set(['owner', 'admin', 'platform_admin'])

const ARM_CAPABILITIES: Record<VariantBContextArm, VariantBArmCapabilities> = {
  A: { minimalPrompt: false, prewarm: false, onDemandGate: false },
  B: { minimalPrompt: true, prewarm: true, onDemandGate: true },
  C: { minimalPrompt: true, prewarm: false, onDemandGate: false },
}

function parseArm(value: unknown): VariantBContextArm | null {
  if (typeof value !== 'string') return null
  const arm = value.trim().toUpperCase()
  return arm === 'A' || arm === 'B' || arm === 'C' ? arm : null
}

function normalizeUser(value: unknown): string {
  return typeof value === 'string' ? value.trim() : ''
}

function parseUserArms(raw: unknown): Map<string, VariantBContextArm> {
  const result = new Map<string, VariantBContextArm>()
  if (typeof raw !== 'string') return result
  const text = raw.trim()
  if (!text) return result
  if (text.startsWith('{')) {
    try {
      const parsed = JSON.parse(text) as unknown
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return result
      for (const [key, value] of Object.entries(parsed)) {
        const userId = normalizeUser(key)
        if (!userId) continue
        result.set(userId, parseArm(value) ?? 'A')
      }
    } catch {
      return new Map()
    }
    return result
  }
  for (const entry of text.split(/[,;\n\r]+/u)) {
    const item = entry.trim()
    if (!item) continue
    const equals = item.indexOf('=')
    const colon = item.lastIndexOf(':')
    const separator = equals >= 0 ? equals : colon
    const userId = normalizeUser(separator >= 0 ? item.slice(0, separator) : item)
    const rawArm = separator >= 0 ? item.slice(separator + 1).trim() : undefined
    if (!userId) continue
    result.set(userId, parseArm(rawArm) ?? 'A')
  }
  return result
}

function parseUserIds(raw: unknown): string[] {
  if (Array.isArray(raw)) return raw.flatMap(value => parseUserIds(value))
  if (typeof raw !== 'string') return []
  return raw.split(/[,;\s]+/u).map(value => value.trim()).filter(Boolean)
}

function configuredOwnerIds(environment: VariantBArmEnvironment): string[] {
  const source = environment
  return [source.SARA_TURN_ENTRY_OWNER_USER_ID, source.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID]
    .map(normalizeUser)
    .filter(Boolean)
    .map(value => value.toLowerCase())
}

function defaultEnvironment(): VariantBArmEnvironment {
  return {
    VARIANT_B_TEST_USER_ARMS: process.env.VARIANT_B_TEST_USER_ARMS ?? env.VARIANT_B_TEST_USER_ARMS,
    VARIANT_B_TEST_USER_IDS: process.env.VARIANT_B_TEST_USER_IDS ?? env.VARIANT_B_TEST_USER_IDS,
    VARIANT_B_TEST_ARM: process.env.VARIANT_B_TEST_ARM ?? env.VARIANT_B_TEST_ARM,
    SARA_TURN_ENTRY_OWNER_USER_ID: process.env.SARA_TURN_ENTRY_OWNER_USER_ID,
    SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID: process.env.SARA_KNOWLEDGE_DOOR_ACTOR_USER_ID,
  }
}

/**
 * Resolves the arm for one actor. Missing environment or an unknown arm is always A.
 * The owner, platform admin and tenant admin/owner roles never receive an experiment arm.
 */
export function resolveVariantBContextArm(input: VariantBArmInput = {}): VariantBContextArm {
  const userId = normalizeUser(input.userId)
  const role = normalizeUser(input.role).toLowerCase()
  if (!userId || input.owner === true || input.isPlatformAdmin === true || OWNER_ROLES.has(role)) return 'A'
  const environment = input.environment ?? defaultEnvironment()
  if (configuredOwnerIds(environment).includes(userId.toLowerCase())) return 'A'
  const userArms = parseUserArms(environment.VARIANT_B_TEST_USER_ARMS)
  if (userArms.has(userId)) return userArms.get(userId) ?? 'A'
  if (parseUserIds(environment.VARIANT_B_TEST_USER_IDS).includes(userId)) {
    return parseArm(environment.VARIANT_B_TEST_ARM) ?? 'A'
  }
  return 'A'
}

export function variantBArmCapabilities(arm: VariantBContextArm): VariantBArmCapabilities {
  return ARM_CAPABILITIES[arm] ?? ARM_CAPABILITIES.A
}
