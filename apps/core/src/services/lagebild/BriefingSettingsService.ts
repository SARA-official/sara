import { effectiveCalendarSettings } from '../CalendarOwnerSettings'
import { z } from 'zod'
import { sql, type Kysely } from 'kysely'
import { getDatabase, type Database } from '../../config/database'
import { OperationError } from '../../utils/errors'
import { writeSettingsMutationAudit } from '../../settings/SettingsAuditService'
import { RuntimeProfileService } from '../../ai-runtime/profiles/RuntimeProfileService'
import { compareRuntimeBindingsWithinScope } from '../../ai-runtime/profiles/RuntimeProfileResolver'
import type { RuntimeProfileBinding } from '../../ai-runtime/profiles/types'
import { getProviderModelCapability } from '../../ai-runtime/capabilities'
import { LAGEBILD_HINT_COMPOSITION_INSTRUCTION } from '../../ai-runtime/workloads/lagebildHintComposition'
import { LAGEBILD_JUDGMENT_INSTRUCTIONS } from '../../ai-runtime/workloads/lagebildHintInstructions'
import { BRIEFING_STARTER_INSTRUCTION } from './BriefingStarterService'
import { BoardService } from '../BoardService'
import { getDatabaseTenantContext } from '../DatabaseTenantContext'
import { loadMailSourceIdentities } from '../MailIdentityService'
import type { LagebildScope } from './types'

export const BRIEFING_SECTION_IDS = ['calendar', 'tasks', 'important_mail', 'weekly_priorities', 'completed', 'hints', 'starters'] as const
export const BRIEFING_PROMPT_KEYS = ['composition', 'starters', 'appointment', 'marker', 'holiday', 'related', 'same_event', 'faithful', 'appointment_context'] as const
export const PROMPT_KEYS = BRIEFING_PROMPT_KEYS
export type BriefingSectionId = typeof BRIEFING_SECTION_IDS[number]
export type BriefingPromptKey = typeof BRIEFING_PROMPT_KEYS[number]
const HINT_TYPES = ['holiday', 'overlap', 'mail', 'calendar_change'] as const
const RUNTIME_KEY = 'lagebild.hint_semantics'
const DEFAULT_PROMPTS: Record<BriefingPromptKey, string> = {
  composition: LAGEBILD_HINT_COMPOSITION_INSTRUCTION,
  starters: BRIEFING_STARTER_INSTRUCTION,
  ...LAGEBILD_JUDGMENT_INSTRUCTIONS,
}
const boolShape = <T extends readonly string[]>(keys: T) => Object.fromEntries(keys.map(key => [key, z.boolean().optional()])) as Record<T[number], z.ZodOptional<z.ZodBoolean>>
const sourceSelection = z.array(z.string().uuid()).refine(ids => new Set(ids).size === ids.length, 'Duplicate source IDs').nullable()
export const briefingSettingsPatchSchema = z.object({
  sections: z.object(boolShape([...BRIEFING_SECTION_IDS, 'prep'] as const)).strict().optional(),
  order: z.array(z.enum(BRIEFING_SECTION_IDS)).length(BRIEFING_SECTION_IDS.length).refine(ids => new Set(ids).size === BRIEFING_SECTION_IDS.length, 'Order must contain each section once').optional(),
  horizon_days: z.number().int().min(0).max(31).optional(),
  refresh_minutes: z.number().int().min(1).optional(),
  prep_lead_minutes: z.number().int().min(5).max(60).optional(),
  hint_types: z.object(boolShape(HINT_TYPES)).strict().optional(),
  sources: z.object({ calendars: sourceSelection.optional(), mailboxes: sourceSelection.optional(), boards: sourceSelection.optional() }).strict().optional(),
  wording_profile_id: z.string().uuid().nullable().optional(),
  test_data: z.enum(['collapsed', 'expanded', 'hidden']).optional(),
  prompts: z.object(Object.fromEntries(BRIEFING_PROMPT_KEYS.map(key => [key, z.string().min(1).nullable().optional()])) as Record<BriefingPromptKey, z.ZodOptional<z.ZodNullable<z.ZodString>>>).strict().optional(),
}).strict()
export const briefingSettingsUpdateSchema = z.object({ expected_version: z.number().int().nonnegative(), patch: briefingSettingsPatchSchema }).strict()
export type BriefingSettingsPatch = z.infer<typeof briefingSettingsPatchSchema>
export interface BriefingPromptHistory { version: number; text: string | null; changed_at: string }
export interface BriefingPrompt { text: string | null; version: number; history: BriefingPromptHistory[]; effective_text: string }
export interface BriefingSettings {
  version: number
  sections: Record<BriefingSectionId | 'prep', boolean>
  order: BriefingSectionId[]
  horizon_days: number
  refresh_minutes: number
  prep_lead_minutes: number
  hint_types: Record<typeof HINT_TYPES[number], boolean>
  sources: { calendars: string[] | null; mailboxes: string[] | null; boards: string[] | null }
  wording_profile_id: string | null
  test_data: 'collapsed' | 'expanded' | 'hidden'
  prompts: Record<BriefingPromptKey, BriefingPrompt>
}
const object = (value: unknown): Record<string, any> => value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, any> : {}
const validVersion = (value: unknown): number => Number.isSafeInteger(value) && Number(value) >= 0 ? Number(value) : 0

/** Stored tenant namespace lives inside the existing user-owned preferences row. */
export function normalizeBriefingSettings(value: unknown, legacy: unknown = {}, defaults: Record<BriefingPromptKey, string> = DEFAULT_PROMPTS): BriefingSettings {
  const raw = object(value)
  const parsed = briefingSettingsPatchSchema.safeParse(Object.fromEntries(Object.entries(raw).filter(([key]) => !['version', 'prompts'].includes(key))))
  const patch = parsed.success ? parsed.data : {}
  const legacyHints = object(object(legacy).hint_types)
  const prompts = Object.fromEntries(BRIEFING_PROMPT_KEYS.map(key => {
    const prompt = object(object(raw.prompts)[key])
    const text = typeof prompt.text === 'string' ? prompt.text : null
    const history: BriefingPromptHistory[] = Array.isArray(prompt.history) ? prompt.history.filter((entry: any) => entry && Number.isSafeInteger(entry.version) && (entry.text === null || typeof entry.text === 'string') && typeof entry.changed_at === 'string').map((entry: any) => ({ version: entry.version, text: entry.text, changed_at: entry.changed_at })) : []
    return [key, { text, version: validVersion(prompt.version), history, effective_text: text ?? defaults[key] }]
  })) as Record<BriefingPromptKey, BriefingPrompt>
  return {
    version: validVersion(raw.version),
    sections: { ...Object.fromEntries(BRIEFING_SECTION_IDS.map(key => [key, true])) as Record<BriefingSectionId, boolean>, prep: true, ...patch.sections },
    order: patch.order ?? [...BRIEFING_SECTION_IDS], horizon_days: patch.horizon_days ?? 7, refresh_minutes: patch.refresh_minutes ?? 15, prep_lead_minutes: patch.prep_lead_minutes ?? 15,
    hint_types: Object.fromEntries(HINT_TYPES.map(key => [key, patch.hint_types?.[key] ?? (typeof legacyHints[key] === 'boolean' ? legacyHints[key] : true)])) as BriefingSettings['hint_types'],
    sources: { calendars: null, mailboxes: null, boards: null, ...patch.sources },
    wording_profile_id: patch.wording_profile_id ?? null, test_data: patch.test_data ?? 'collapsed', prompts,
  }
}

export class BriefingSettingsService {
  constructor(private readonly db: Kysely<Database> = getDatabase()) {}

  private assertScope(scope: LagebildScope): void {
    const actor = getDatabaseTenantContext()
    if (!actor?.tenantId || !actor.userId || actor.tenantId !== scope.tenantId || actor.userId !== scope.userId) {
      throw new OperationError('Briefing settings require the authenticated tenant and user', 'FORBIDDEN', 403)
    }
  }

  private async runtimeMetadata(scope: LagebildScope) {
    const [profiles, bindings] = await Promise.all([
      this.db.selectFrom('ai_runtime_profile').select(['id', 'profile_key', 'label', 'provider', 'model', 'protocol', 'is_enabled', 'runtime_flags']).where('tenant_id', '=', scope.tenantId).execute(),
      this.db.selectFrom('ai_runtime_profile_binding').selectAll().where('tenant_id', '=', scope.tenantId).where('runtime_key', 'in', [RUNTIME_KEY, 'lagebild.hint_judgment']).where('is_active', '=', true).execute(),
    ])
    const applicable = (key: string) => bindings.filter(binding => binding.runtime_key === key && (binding.scope_type === 'global' || (binding.scope_type === 'user' && binding.scope_id === scope.userId)) && Object.keys(object(binding.condition)).length === 0).sort((a, b) => (a.scope_type === 'user' ? 0 : 1) - (b.scope_type === 'user' ? 0 : 1) || compareRuntimeBindingsWithinScope(a as RuntimeProfileBinding, b as RuntimeProfileBinding))
    const compositionBinding = applicable(RUNTIME_KEY)[0]
    const composition = profiles.find(profile => profile.id === compositionBinding?.profile_id) ?? profiles.find(profile => profile.profile_key === RUNTIME_KEY)
    const judgmentBinding = applicable('lagebild.hint_judgment')[0]
    const judgment = profiles.find(profile => profile.id === judgmentBinding?.profile_id) ?? profiles.find(profile => profile.profile_key === 'lagebild.hint_judgment')
    const defaults = { ...DEFAULT_PROMPTS }
    const instructions = object(composition?.runtime_flags).instructions
    if (typeof instructions === 'string' && instructions.trim()) defaults.composition = instructions
    const judgments = object(object(judgment?.runtime_flags).judgment_instructions)
    for (const key of Object.keys(LAGEBILD_JUDGMENT_INSTRUCTIONS) as Array<keyof typeof LAGEBILD_JUDGMENT_INSTRUCTIONS>) if (typeof judgments[key] === 'string' && judgments[key].trim()) defaults[key] = judgments[key]
    const model_options = profiles.filter(profile => this.usableWordingProfile(profile)).map(profile => ({ id: profile.id, label: profile.label, provider: profile.provider, model: profile.model, protocol: profile.protocol }))
    return { defaults, model_options }
  }

  private usableWordingProfile(profile: {is_enabled: boolean; profile_key: string; provider: string; model: string; protocol: string}): boolean {
    const capability = getProviderModelCapability({provider: profile.provider, model: profile.model})
    return profile.is_enabled && profile.profile_key !== 'youtube.analysis' && Boolean(capability) && capability?.protocol === profile.protocol && profile.protocol !== 'typesafe_systemone'
  }

  async load(scope: LagebildScope): Promise<BriefingSettings> {
    this.assertScope(scope)
    const [row, runtime] = await Promise.all([
      this.db.selectFrom('user_preferences').select('additional_preferences').where('user_id', '=', scope.userId).executeTakeFirst(),
      this.runtimeMetadata(scope),
    ])
    const preferences = object(row?.additional_preferences)
    const settings = normalizeBriefingSettings(object(preferences.briefing)[scope.tenantId], preferences.lagebild, runtime.defaults)
    return settings
  }

  private async sourceOptions(scope: LagebildScope) {
    const [calendars, mailboxes, boards] = await Promise.all([
      this.db.selectFrom('external_container').select(['id', 'name', 'owner_settings', 'source_provider', 'source_account_id']).where('tenant_id', '=', scope.tenantId).where('user_id', '=', scope.userId).where('product', '=', 'calendar').where('container_type', '=', 'calendar').where('deleted_at', 'is', null).where('sync_state', '!=', 'tombstoned').orderBy('name').execute(),
      loadMailSourceIdentities(scope.tenantId, scope.userId, this.db),
      new BoardService(this.db).list(scope.tenantId),
    ])
    return {
      calendars: calendars.map(calendar => ({ id: calendar.id, label: effectiveCalendarSettings(calendar).display_name, provider: calendar.source_provider, account_id: calendar.source_account_id })),
      mailboxes: mailboxes.map(mailbox => ({ id: mailbox.source_account_id, label: mailbox.account_label ?? mailbox.account_email, email: mailbox.account_email, provider: mailbox.provider, status: mailbox.status })),
      boards: boards.map(board => ({ id: board.id, label: board.name })),
    }
  }

  async read(scope: LagebildScope) {
    this.assertScope(scope)
    const [settings, runtime, source_options] = await Promise.all([this.load(scope), this.runtimeMetadata(scope), this.sourceOptions(scope)])
    return { settings, defaults: normalizeBriefingSettings({}, {}, runtime.defaults), source_options, model_options: runtime.model_options }
  }

  async update(scope: LagebildScope, input: { expected_version: number; patch: BriefingSettingsPatch }, requestId: string): Promise<BriefingSettings> {
    this.assertScope(scope)
    const {expected_version, patch} = briefingSettingsUpdateSchema.parse(input)
    return this.db.transaction().execute(async trx => {
      await trx.insertInto('user_preferences').values({user_id: scope.userId, ui_locale: sql<string>`DEFAULT`, additional_preferences: {}}).onConflict(oc => oc.column('user_id').doNothing()).execute()
      const row = await trx.selectFrom('user_preferences').select('additional_preferences').where('user_id', '=', scope.userId).forUpdate().executeTakeFirstOrThrow()
      const service = new BriefingSettingsService(trx)
      const before = await service.load(scope)
      if (before.version !== expected_version) throw new OperationError('Briefing settings changed', 'VERSION_CONFLICT', 409)
      if (patch.sources) {
        const options = await service.sourceOptions(scope)
        for (const key of ['calendars', 'mailboxes', 'boards'] as const) {
          const selected = patch.sources[key]
          if (selected && selected.some(id => !options[key].some(option => option.id === id))) throw new OperationError('Briefing source is not available in this scope', 'VALIDATION_ERROR', 400)
        }
      }
      if (patch.wording_profile_id !== undefined) await service.setWordingProfile(scope, patch.wording_profile_id)
      const next: BriefingSettings = { ...before, ...patch, version: before.version + 1,
        sections: {...before.sections, ...patch.sections}, hint_types: {...before.hint_types, ...patch.hint_types}, sources: {...before.sources, ...patch.sources}, prompts: structuredClone(before.prompts),
      }
      const now = new Date().toISOString()
      const runtime = await service.runtimeMetadata(scope)
      for (const key of BRIEFING_PROMPT_KEYS) {
        const text = patch.prompts?.[key]
        if (text !== undefined && text !== before.prompts[key].text) {
          const version = before.prompts[key].version + 1
          next.prompts[key] = { text, version, history: [...before.prompts[key].history, {version, text, changed_at: now}], effective_text: text ?? runtime.defaults[key] }
        } else next.prompts[key].effective_text = next.prompts[key].text ?? runtime.defaults[key]
      }
      const preferences = object(row.additional_preferences)
      const stored = { ...next, prompts: Object.fromEntries(BRIEFING_PROMPT_KEYS.map(key => { const {effective_text, ...prompt} = next.prompts[key]; return [key, prompt] })) }
      await trx.updateTable('user_preferences').set({ additional_preferences: { ...preferences, briefing: {...object(preferences.briefing), [scope.tenantId]: stored} }, updated_at: new Date() }).where('user_id', '=', scope.userId).execute()
      await writeSettingsMutationAudit(trx, { tenantId: scope.tenantId, actorUserId: scope.userId, scope: 'user', capability: 'briefing.settings.manage', settingKey: 'briefing', operation: 'update', beforeValue: before, afterValue: next, reason: 'User updated Briefing settings', requestId, revision: next.version })
      return next
    })
  }

  private async setWordingProfile(scope: LagebildScope, profileId: string | null) {
    const bindings = await this.db.selectFrom('ai_runtime_profile_binding').selectAll().where('tenant_id', '=', scope.tenantId).where('runtime_key', '=', RUNTIME_KEY).where('scope_type', '=', 'user').where('scope_id', '=', scope.userId).execute()
    const service = new RuntimeProfileService(this.db)
    if (profileId === null) {
      for (const binding of bindings.filter(binding => Object.keys(object(binding.condition)).length === 0)) await service.deleteBinding(scope.tenantId, binding.id)
      return
    }
    const profile = await this.db.selectFrom('ai_runtime_profile').select(['is_enabled', 'profile_key', 'provider', 'model', 'protocol']).where('tenant_id', '=', scope.tenantId).where('id', '=', profileId).executeTakeFirst()
    if (!profile || !this.usableWordingProfile(profile)) throw new OperationError('Briefing wording profile is not compatible', 'VALIDATION_ERROR', 400)
    const existing = bindings.filter(binding => Object.keys(object(binding.condition)).length === 0).sort((a,b) => compareRuntimeBindingsWithinScope(a as RuntimeProfileBinding,b as RuntimeProfileBinding))[0]
    const priority = Math.min(100, ...bindings.filter(binding => binding.id !== existing?.id).map(binding => binding.priority - 1))
    if (existing) await service.updateBinding(scope.tenantId, existing.id, {profile_id: profileId, is_active: true, priority})
    else await service.createBinding(scope.tenantId, {runtime_key: RUNTIME_KEY, scope_type: 'user', scope_id: scope.userId, profile_id: profileId, priority, condition: {}, is_active: true})
  }
}
