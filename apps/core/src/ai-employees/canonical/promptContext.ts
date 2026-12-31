import { francAll } from 'franc'
import { escapeXml } from './sources/shared/xml'
import { sql } from 'kysely'
import type { getDatabase } from '../../config/database'
import { DEFAULT_TIME_ZONE, isValidTimeZone } from '@sara/contracts'

type Db = ReturnType<typeof getDatabase>
export interface CanonicalPromptUserLanguage {
  primary_language: string | null
  ui_locale: string | null
}
export interface CanonicalPromptTemporalContext {
  time_zone: string
  source: 'settings' | 'browser' | 'server_fallback'
}
export interface CanonicalPromptPreferences {
  user_language: CanonicalPromptUserLanguage
  settings_time_zone: string | null
  /** Raw `additional_preferences.chat.live_thinking`; only the literal 'false' turns thinking off. */
  chat_live_thinking: string | null
  /** Raw additional_preferences.chat.streaming; only the literal 'false' turns streaming off. */
  chat_streaming: string | null
}
export interface CanonicalPromptContext {
  user_language: CanonicalPromptUserLanguage
  temporal_context: CanonicalPromptTemporalContext
  workspace_identity_block: string | null
}

function normalizeLanguageValue(value: unknown): string | null {
  return typeof value === 'string' && value.trim() ? value.trim().toLowerCase() : null
}

export function normalizeCanonicalPromptUserLanguage(input: {
  primaryLanguage: unknown
  uiLocale: unknown
}): CanonicalPromptUserLanguage {
  return {
    primary_language: normalizeLanguageValue(input.primaryLanguage),
    ui_locale: normalizeLanguageValue(input.uiLocale),
  }
}

export function resolveCanonicalPromptTemporalContext(input: {
  settingsTimeZone: unknown
  browserTimeZone: unknown
  serverTimeZone?: unknown
}): CanonicalPromptTemporalContext {
  if (isValidTimeZone(input.settingsTimeZone)) {
    return { time_zone: input.settingsTimeZone, source: 'settings' }
  }
  if (isValidTimeZone(input.browserTimeZone)) {
    return { time_zone: input.browserTimeZone, source: 'browser' }
  }
  const serverTimeZone = isValidTimeZone(input.serverTimeZone)
    ? input.serverTimeZone
    : DEFAULT_TIME_ZONE
  return { time_zone: serverTimeZone, source: 'server_fallback' }
}

export function resolveServerTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone
  } catch {
    return DEFAULT_TIME_ZONE
  }
}

export async function loadCanonicalPromptPreferences(
  db: Db,
  tenantId: string,
  requestedByUserId?: string | null
): Promise<CanonicalPromptPreferences> {
  if (!requestedByUserId) {
    return {
      user_language: { primary_language: null, ui_locale: null },
      settings_time_zone: null,
      chat_live_thinking: null,
      chat_streaming: null,
    }
  }
  const result = await sql<{
    primary_language: string | null
    ui_locale: string | null
    settings_time_zone: string | null
    chat_live_thinking: string | null
    chat_streaming: string | null
  }>`
    SELECT
      profile.language AS primary_language,
      preferences.ui_locale,
      preferences.additional_preferences #>> '{locale,time_zone}' AS settings_time_zone,
      preferences.additional_preferences #>> '{chat,live_thinking}' AS chat_live_thinking,
      preferences.additional_preferences #>> '{chat,streaming}' AS chat_streaming
    FROM user_profiles AS profile
    LEFT JOIN user_preferences AS preferences ON preferences.user_id = profile.user_id
    WHERE profile.tenant_id = ${tenantId}
      AND (profile.id = ${requestedByUserId} OR profile.user_id = ${requestedByUserId})
    LIMIT 1
  `.execute(db)
  return {
    user_language: normalizeCanonicalPromptUserLanguage({
      primaryLanguage: result.rows[0]?.primary_language,
      uiLocale: result.rows[0]?.ui_locale,
    }),
    settings_time_zone: result.rows[0]?.settings_time_zone ?? null,
    chat_live_thinking: result.rows[0]?.chat_live_thinking ?? null,
    chat_streaming: result.rows[0]?.chat_streaming ?? null,
  }
}

/**
 * The workspace-identity block from the one canonical source. Loaded lazily and fail-soft: a
 * missing block must never fail a chat turn, and the service bounds its own wait and its bytes.
 */
export async function loadCanonicalWorkspaceIdentityBlock(
  tenantId: string,
  requestedByUserId: string | null
): Promise<string | null> {
  if (!requestedByUserId) return null
  try {
    const { ownIdentityService } = await import('../../services/OwnIdentityService')
    return await ownIdentityService.getWorkspaceIdentityBlock(tenantId, requestedByUserId)
  } catch {
    console.error('[prompt-context] Workspace identity block unavailable', {
      tenantId,
      phase: 'workspace_identity',
      errorCode: 'unavailable',
    })
    return null
  }
}

export function formatCanonicalAgentLocalDateTime(instant: string, timeZone: string): string {
  const parsed = new Date(instant)
  if (!Number.isFinite(parsed.getTime()) || !isValidTimeZone(timeZone)) return instant
  return new Intl.DateTimeFormat('sv-SE', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hourCycle: 'h23',
    timeZoneName: 'longOffset',
  }).format(parsed)
}

export async function loadCanonicalPromptContext(
  db: Db,
  input: {
    tenantId: string
    userId: string | null
    browserTimeZone?: string | null
  }
): Promise<CanonicalPromptContext> {
  const [preferences, workspace_identity_block] = await Promise.all([
    loadCanonicalPromptPreferences(db, input.tenantId, input.userId),
    loadCanonicalWorkspaceIdentityBlock(input.tenantId, input.userId),
  ])
  return {
    user_language: preferences.user_language,
    temporal_context: resolveCanonicalPromptTemporalContext({
      settingsTimeZone: preferences.settings_time_zone,
      browserTimeZone: input.browserTimeZone,
      serverTimeZone: resolveServerTimeZone(),
    }),
    workspace_identity_block,
  }
}

function field(name: string, value: string | null | undefined): string {
  return value == null || value === ''
    ? `  <${name} />`
    : `  <${name}>${escapeXml(value)}</${name}>`
}
export const CANONICAL_RESPONSE_LANGUAGE_RULE =
  'New visible text uses fresh-message language, else primary_language then ui_locale; preserve persisted content.'

/** A best-effort observation of this message only; unknown never means the profile language. */
export function detectCurrentMessageLanguage(message: string): string | null {
  const words = message.toLowerCase().match(/\p{L}+/gu) ?? []
  const english = new Set(['the', 'and', 'what', 'which', 'our', 'my', 'your', 'please', 'hello', 'thanks', 'with', 'about', 'does', 'are'])
  const german = new Set(['der', 'die', 'das', 'und', 'was', 'welche', 'unsere', 'meine', 'deine', 'bitte', 'hallo', 'danke', 'mit', 'über', 'ist', 'sind'])
  const en = words.filter(word => english.has(word)).length
  const de = words.filter(word => german.has(word)).length
  if (en > de && (en >= 2 || words.length === 1)) return 'en'
  if (de > en && (de >= 2 || words.length === 1)) return 'de'
  // Short names and ambiguous acknowledgements carry no reliable statistical language.
  const [first, second] = francAll(message, { minLength: 40 })
  if (!first || first[0] === 'und' || (second && first[1] - second[1] < 0.1)) return null
  return ({ eng: 'en', deu: 'de' } as Record<string, string>)[first[0]] ?? first[0]
}

export function renderCanonicalPromptLanguage(
  context: Pick<CanonicalPromptContext, 'user_language'>,
  currentUserMessage?: string
): string[] {
  if (currentUserMessage !== undefined) return [
    '<response_language source="current_user_message">',
    field('detected_language', detectCurrentMessageLanguage(currentUserMessage)),
    // The ambiguity fallback rides here instead of a separate per-turn language-authority line.
    field('profile_primary_language', context.user_language?.primary_language),
    field('fallback_language', 'de'),
    '</response_language>',
  ]
  return [
    '<response_language source="server_verified">',
    field('primary_language', context.user_language?.primary_language),
    field('ui_locale', context.user_language?.ui_locale),
    '</response_language>',
  ]
}
export function renderCanonicalPromptTime(
  context: Pick<CanonicalPromptContext, 'temporal_context'> & Partial<Pick<CanonicalPromptContext, 'user_language'>>,
  instant: string
): string[] {
  const zone = context.temporal_context?.time_zone ?? DEFAULT_TIME_ZONE
  let locale = 'en'
  for (const language of [context.user_language?.primary_language, context.user_language?.ui_locale]) {
    if (!language) continue
    try {
      if (Intl.DateTimeFormat.supportedLocalesOf(language).length) {
        locale = language
        break
      }
    } catch { /* An invalid preference must not break the current turn. */ }
  }
  const parsed = new Date(instant)
  const localDateHuman = Number.isFinite(parsed.getTime()) && isValidTimeZone(zone)
    ? new Intl.DateTimeFormat(locale, {
      timeZone: zone, weekday: 'long', day: '2-digit', month: '2-digit', year: 'numeric',
    }).format(parsed)
    : instant
  return [
    '<current_time_context clock_source="server">',
    field('instant_utc', instant),
    field('time_zone', zone),
    field('time_zone_source', context.temporal_context?.source ?? 'server_fallback'),
    field('local_datetime', formatCanonicalAgentLocalDateTime(instant, zone)),
    field('local_date_human', localDateHuman),
    field('source_time_display', 'Use the *_local fields in tool results for every time shown to the user, verbatim and for every item alike; never convert UTC yourself when a *_local field exists. Otherwise, for user-facing mail and source times, interpret Z as UTC and explicit offsets as absolute instants; convert into the resolved time_zone using the offset and daylight-saving rules at the source date, not the current clock offset. Never present UTC clock digits as local time. If the user requests UTC or another zone, use and label that zone explicitly. Do not infer a zone for unzoned calendar text or convert date-only values. Preserve quoted source wording and original absolute instants/offsets in source data and tool writes.'),
    '</current_time_context>',
  ]
}
export function renderCanonicalPromptContext(
  context: CanonicalPromptContext | undefined,
  instant: string
): string {
  const value = context ?? {
    user_language: { primary_language: null, ui_locale: null },
    temporal_context: { time_zone: DEFAULT_TIME_ZONE, source: 'server_fallback' as const },
    workspace_identity_block: null,
  }
  return [
    ...renderCanonicalPromptLanguage(value),
    CANONICAL_RESPONSE_LANGUAGE_RULE,
    ...renderCanonicalPromptTime(value, instant),
    ...(value.workspace_identity_block ? [value.workspace_identity_block] : []),
  ].join('\n')
}
