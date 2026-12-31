import type { ThinkingProfileFields } from '../ai-runtime/capabilities/thinkingLevel'
import { notInProjectInbox } from './work/orderRules'
import { getDatabase } from '../config/database'
import { persistentAIWorkloadResolver } from '../ai-runtime/workloads'
import { NotFoundError, ValidationError } from '../utils/errors'
import crypto from 'crypto'
import { z } from 'zod'
import { createAIService } from './AIService'

type HatLinkEntityType =
  | 'contact'
  | 'company'
  | 'project'
  | 'task'
  | 'note'
  | 'email_thread'
  | 'calendar_event'
  | 'interaction'

interface HatExternalLink {
  label: string
  url: string
}

interface ContextPackOptions {
  // Deprecated knobs retained for caller compatibility; timeline/opportunity data are not embedded.
  limitTimeline?: number
  limitOpportunities?: number
  limitTasks?: number
  mode?: 'runtime' | 'debug'
}

type MandateIdentity = {
  user_first_name: string | null
  user_last_name: string | null
  title_before: string | null
  title_after: string | null
  hat_email?: string | null
  gender?: 'male' | 'female' | 'diverse' | null
  birthday?: string | null
  person_linkedin?: string | null
  person_links?: Array<{ label: string; url: string }>
  person_sources?: string[]
  company: {
    company_id: string | null
    legal_name: string
    brand_name: string | null
    website: string | null
    industry: string | null
    linkedin?: string | null
    links?: Array<{ label: string; url: string }>
    sources?: string[]
  }
  role: {
    title: string
  }
}

type MandateGoals = {
  now_90d: Array<{
    goal: string
    metric: string | null
    definition: string | null
    target: string | null
    cadence: 'weekly' | 'monthly' | 'quarterly' | null
    deadline: string | null
  }>
  year: Array<{
    goal: string
    metric: string | null
    definition: string | null
    target: string | null
    cadence: 'weekly' | 'monthly' | 'quarterly' | null
    deadline: string | null
  }>
  period_goals?: Array<{
    period_type: 'month' | 'quarter' | 'year' | 'three_years' | 'custom'
    end_date: string | null
    goals: Array<{
      goal: string
      metric: string | null
      definition: string | null
      target: string | null
      cadence: 'weekly' | 'monthly' | 'quarterly' | null
      deadline: string | null
    }>
  }>
}

type MandateConstraints = {
  constraints: string[]
  do_not_touch: Array<{ system: string; reason: string }>
}

type MandateOperatingModel = {
  initiatives?: Array<{
    name: string
    purpose_internal: string | null
    problem_external: string | null
    target_outcome: string | null
    target_date: string | null
    briefing: string | null
  }>
  workflows: {
    intake: string
    triage_rules: string[]
    approval_rules: string[]
    default_templates: string[]
  }
  stakeholders: Array<{
    contact_id: string | null
    name: string
    role: string
    influence: 'low' | 'medium' | 'high'
    comms_style: 'direct' | 'formal' | 'async' | 'sync'
  }>
}

type MandateSources = {
  folders: string[]
  docs: string[]
  systems: string[]
  urls: string[]
}

type MandateProfile = {
  identity: MandateIdentity | null
  goals: MandateGoals | null
  constraints: MandateConstraints | null
  operating_model: MandateOperatingModel | null
  sources: MandateSources | null
}

export type HatAutonomyLevel = 'manual' | 'supervised' | 'semi' | 'auto'
export type MandateSection = 'identity' | 'goals' | 'constraints' | 'operating_model' | 'sources'

export interface HatMandateProfileSummary {
  completeness: number
  autonomy_level: HatAutonomyLevel
}

const mandateIdentitySchema = z
  .object({
    user_first_name: z.string().max(200).nullable(),
    user_last_name: z.string().max(200).nullable(),
    title_before: z.string().max(200).nullable(),
    title_after: z.string().max(200).nullable(),
    hat_email: z.string().max(320).nullable().optional(),
    gender: z.enum(['male', 'female', 'diverse']).nullable().optional(),
    birthday: z.string().max(50).nullable().optional(),
    person_linkedin: z.string().max(500).nullable().optional(),
    person_links: z
      .array(
        z
          .object({
            label: z.string().max(200),
            url: z.string().max(500),
          })
          .strict()
      )
      .max(50)
      .optional(),
    person_sources: z.array(z.string().max(500)).max(100).optional(),
    company: z.object({
      company_id: z.string().uuid().nullable(),
      legal_name: z.string().max(200),
      brand_name: z.string().max(200).nullable(),
      website: z.string().max(500).nullable(),
      industry: z.string().max(255).nullable(),
      linkedin: z.string().max(500).nullable().optional(),
      links: z
        .array(
          z
            .object({
              label: z.string().max(200),
              url: z.string().max(500),
            })
            .strict()
        )
        .max(50)
        .optional(),
      sources: z.array(z.string().max(500)).max(100).optional(),
    }),
    role: z.object({
      title: z.string().max(200),
    }),
  })
  .strict()

const mandateGoalItemSchema = z
  .object({
    goal: z.string().max(300),
    metric: z.string().max(200).nullable(),
    definition: z.string().max(500).nullable(),
    target: z.string().max(200).nullable(),
    cadence: z.enum(['weekly', 'monthly', 'quarterly']).nullable(),
    deadline: z.string().max(50).nullable(),
  })
  .strict()

const mandateGoalsSchema = z
  .object({
    now_90d: z.array(mandateGoalItemSchema).max(20).optional().default([]),
    year: z.array(mandateGoalItemSchema).max(20).optional().default([]),
    period_goals: z
      .array(
        z
          .object({
            period_type: z.enum(['month', 'quarter', 'year', 'three_years', 'custom']),
            end_date: z.string().max(50).nullable(),
            goals: z.array(mandateGoalItemSchema).max(50),
          })
          .strict()
      )
      .max(30)
      .optional()
      .default([]),
  })
  .strict()

const mandateConstraintsSchema = z
  .object({
    constraints: z.array(z.string().max(300)).max(50),
    do_not_touch: z
      .array(
        z
          .object({
            system: z.string().max(200),
            reason: z.string().max(400),
          })
          .strict()
      )
      .max(30),
  })
  .strict()

const mandateOperatingModelSchema = z
  .object({
    initiatives: z
      .array(
        z
          .object({
            name: z.string().max(300),
            purpose_internal: z.string().max(2000).nullable().optional().default(null),
            problem_external: z.string().max(2000).nullable().optional().default(null),
            target_outcome: z.string().max(1000).nullable().optional().default(null),
            target_date: z.string().max(50).nullable().optional().default(null),
            briefing: z.string().max(4000).nullable().optional().default(null),
          })
          .strict()
      )
      .max(100)
      .optional()
      .default([]),
    workflows: z
      .object({
        intake: z.string().max(2000),
        triage_rules: z.array(z.string().max(300)).max(50),
        approval_rules: z.array(z.string().max(300)).max(50),
        default_templates: z.array(z.string().max(300)).max(50),
      })
      .strict()
      .optional()
      .default({
        intake: '',
        triage_rules: [],
        approval_rules: [],
        default_templates: [],
      }),
    stakeholders: z
      .array(
        z
          .object({
            contact_id: z.string().uuid().nullable(),
            name: z.string().max(200),
            role: z.string().max(200),
            influence: z.enum(['low', 'medium', 'high']),
            comms_style: z.enum(['direct', 'formal', 'async', 'sync']),
          })
          .strict()
      )
      .max(30)
      .optional()
      .default([]),
  })
  .strict()

const mandateSourcesSchema = z
  .object({
    folders: z.array(z.string().max(500)).max(50),
    docs: z.array(z.string().max(500)).max(50),
    systems: z.array(z.string().max(200)).max(50),
    urls: z.array(z.string().max(500)).max(50),
  })
  .strict()

const mandatePatchSchema = z
  .object({
    identity: mandateIdentitySchema.nullable().optional(),
    goals: mandateGoalsSchema.nullable().optional(),
    constraints: mandateConstraintsSchema.nullable().optional(),
    operating_model: mandateOperatingModelSchema.nullable().optional(),
    sources: mandateSourcesSchema.nullable().optional(),
  })
  .strict()

const MANDATE_KEYS = [
  'mandate.identity',
  'mandate.goals',
  'mandate.constraints',
  'mandate.operating_model',
  'mandate.sources',
] as const

const PG_UNDEFINED_TABLE = '42P01'
const PG_UNDEFINED_COLUMN = '42703'

function normalizeHatExternalLinks(input: unknown): HatExternalLink[] {
  if (!Array.isArray(input)) return []
  return input
    .map((item) => {
      if (!item || typeof item !== 'object') return null
      const row = item as Record<string, unknown>
      const label = typeof row.label === 'string' ? row.label.trim() : ''
      const url = typeof row.url === 'string' ? row.url.trim() : ''
      if (!label || !url) return null
      return { label, url }
    })
    .filter((item): item is HatExternalLink => Boolean(item))
}

function normalizeRequestedFields(fields?: string[]): string[] {
  const allowed = new Set([
    'summary',
    'goals',
    'current_priorities',
    'constraints',
    'stakeholders',
    'default_workflows',
  ])
  const requested = Array.isArray(fields) && fields.length > 0 ? fields : ['summary']
  const deduped = Array.from(new Set(requested.map((value) => value.trim()).filter(Boolean)))
  return deduped.filter((value) => allowed.has(value))
}

function isSchemaNotReadyError(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false
  const code = (error as { code?: string }).code
  return code === PG_UNDEFINED_TABLE || code === PG_UNDEFINED_COLUMN
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value)
  }
  if (Array.isArray(value)) {
    return `[${value.map((item) => stableStringify(item)).join(',')}]`
  }
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) =>
    a.localeCompare(b)
  )
  return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${stableStringify(v)}`).join(',')}}`
}

function compactJson(value: unknown): unknown {
  if (value === null || value === undefined) return undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    return trimmed.length > 0 ? trimmed : undefined
  }
  if (typeof value === 'number' || typeof value === 'boolean') return value
  if (Array.isArray(value)) {
    const next = value.map((item) => compactJson(item)).filter((item) => item !== undefined)
    return next.length > 0 ? next : undefined
  }
  if (typeof value === 'object') {
    const entries = Object.entries(value as Record<string, unknown>)
      .map(([key, entry]) => [key, compactJson(entry)] as const)
      .filter(([, entry]) => entry !== undefined)
    if (entries.length === 0) return undefined
    return Object.fromEntries(entries)
  }
  return undefined
}

function isEmptyObject(value: unknown): boolean {
  return Boolean(
    value &&
    typeof value === 'object' &&
    !Array.isArray(value) &&
    Object.keys(value as Record<string, unknown>).length === 0
  )
}

export class HatContextHubService {
  private compactMandateSection(value: unknown): unknown {
    const compacted = compactJson(value)
    return compacted === undefined ? {} : compacted
  }

  private compactMandateProfileForOutput(profile: MandateProfile): Record<string, unknown> {
    const compacted = compactJson(profile)
    if (!compacted || typeof compacted !== 'object' || Array.isArray(compacted)) return {}
    return compacted as Record<string, unknown>
  }

  private mandateProfileFromMeta(metaByKey: Map<string, unknown>): MandateProfile {
    const rawIdentity = ((metaByKey.get('mandate.identity') as Record<string, any> | null) ??
      null) as Record<string, any> | null
    const rawGoals = ((metaByKey.get('mandate.goals') as Record<string, any> | null) ??
      null) as Record<string, any> | null
    const rawOperatingModel = ((metaByKey.get('mandate.operating_model') as Record<
      string,
      any
    > | null) ?? null) as Record<string, any> | null

    const legacyFullName =
      typeof rawIdentity?.user_name === 'string' && rawIdentity.user_name.trim().length > 0
        ? rawIdentity.user_name.trim()
        : null
    const legacyFirstName = legacyFullName ? legacyFullName.split(/\s+/)[0] : null
    const legacyLastName = legacyFullName
      ? legacyFullName.split(/\s+/).slice(1).join(' ') || null
      : null

    const identity = rawIdentity
      ? ({
          user_first_name:
            typeof rawIdentity.user_first_name === 'string' &&
            rawIdentity.user_first_name.trim().length > 0
              ? rawIdentity.user_first_name
              : legacyFirstName,
          user_last_name:
            typeof rawIdentity.user_last_name === 'string' &&
            rawIdentity.user_last_name.trim().length > 0
              ? rawIdentity.user_last_name
              : legacyLastName,
          title_before:
            typeof rawIdentity.title_before === 'string' &&
            rawIdentity.title_before.trim().length > 0
              ? rawIdentity.title_before
              : null,
          title_after:
            typeof rawIdentity.title_after === 'string' && rawIdentity.title_after.trim().length > 0
              ? rawIdentity.title_after
              : null,
          hat_email:
            typeof rawIdentity.hat_email === 'string' && rawIdentity.hat_email.trim().length > 0
              ? rawIdentity.hat_email
              : null,
          gender:
            rawIdentity.gender === 'male' ||
            rawIdentity.gender === 'female' ||
            rawIdentity.gender === 'diverse'
              ? rawIdentity.gender
              : null,
          birthday:
            typeof rawIdentity.birthday === 'string' && rawIdentity.birthday.trim().length > 0
              ? rawIdentity.birthday
              : null,
          person_linkedin:
            typeof rawIdentity.person_linkedin === 'string' &&
            rawIdentity.person_linkedin.trim().length > 0
              ? rawIdentity.person_linkedin
              : null,
          person_links: Array.isArray(rawIdentity.person_links)
            ? rawIdentity.person_links
                .map((entry: any) => ({
                  label: typeof entry?.label === 'string' ? entry.label : '',
                  url: typeof entry?.url === 'string' ? entry.url : '',
                }))
                .filter(
                  (entry: any) => entry.label.trim().length > 0 || entry.url.trim().length > 0
                )
            : [],
          person_sources: Array.isArray(rawIdentity.person_sources)
            ? rawIdentity.person_sources
                .map((entry: any) => (typeof entry === 'string' ? entry : String(entry ?? '')))
                .filter((entry: string) => entry.trim().length > 0)
            : [],
          company: {
            company_id:
              typeof rawIdentity.company?.company_id === 'string' &&
              rawIdentity.company.company_id.trim().length > 0
                ? rawIdentity.company.company_id
                : null,
            legal_name:
              typeof rawIdentity.company?.legal_name === 'string'
                ? rawIdentity.company.legal_name
                : '',
            brand_name:
              typeof rawIdentity.company?.brand_name === 'string' &&
              rawIdentity.company.brand_name.trim().length > 0
                ? rawIdentity.company.brand_name
                : null,
            website:
              typeof rawIdentity.company?.website === 'string' &&
              rawIdentity.company.website.trim().length > 0
                ? rawIdentity.company.website
                : null,
            industry:
              typeof rawIdentity.company?.industry === 'string' &&
              rawIdentity.company.industry.trim().length > 0
                ? rawIdentity.company.industry
                : typeof rawIdentity.company?.domain === 'string' &&
                    rawIdentity.company.domain.trim().length > 0
                  ? rawIdentity.company.domain
                  : null,
            linkedin:
              typeof rawIdentity.company?.linkedin === 'string' &&
              rawIdentity.company.linkedin.trim().length > 0
                ? rawIdentity.company.linkedin
                : null,
            links: Array.isArray(rawIdentity.company?.links)
              ? rawIdentity.company.links
                  .map((entry: any) => ({
                    label: typeof entry?.label === 'string' ? entry.label : '',
                    url: typeof entry?.url === 'string' ? entry.url : '',
                  }))
                  .filter(
                    (entry: any) => entry.label.trim().length > 0 || entry.url.trim().length > 0
                  )
              : [],
            sources: Array.isArray(rawIdentity.company?.sources)
              ? rawIdentity.company.sources
                  .map((entry: any) => (typeof entry === 'string' ? entry : String(entry ?? '')))
                  .filter((entry: string) => entry.trim().length > 0)
              : [],
          },
          role: {
            title: typeof rawIdentity.role?.title === 'string' ? rawIdentity.role.title : '',
          },
        } satisfies MandateIdentity)
      : null

    const normalizeGoalItem = (item: any) => ({
      goal: typeof item?.goal === 'string' ? item.goal : '',
      metric: typeof item?.metric === 'string' ? item.metric : null,
      definition: typeof item?.definition === 'string' ? item.definition : null,
      target: typeof item?.target === 'string' ? item.target : null,
      cadence:
        item?.cadence === 'weekly' || item?.cadence === 'monthly' || item?.cadence === 'quarterly'
          ? item.cadence
          : null,
      deadline: typeof item?.deadline === 'string' ? item.deadline : null,
    })

    const goals = rawGoals
      ? (() => {
          const now90 = Array.isArray(rawGoals.now_90d)
            ? rawGoals.now_90d.map(normalizeGoalItem)
            : []
          const year = Array.isArray(rawGoals.year) ? rawGoals.year.map(normalizeGoalItem) : []
          const periodGoals = Array.isArray(rawGoals.period_goals)
            ? rawGoals.period_goals.map((item: any) => ({
                period_type:
                  item?.period_type === 'month' ||
                  item?.period_type === 'quarter' ||
                  item?.period_type === 'year' ||
                  item?.period_type === 'three_years' ||
                  item?.period_type === 'custom'
                    ? item.period_type
                    : 'quarter',
                end_date:
                  typeof item?.end_date === 'string'
                    ? item.end_date
                    : Array.isArray(item?.goals) && typeof item.goals?.[0]?.deadline === 'string'
                      ? item.goals[0].deadline
                      : null,
                goals: Array.isArray(item?.goals) ? item.goals.map(normalizeGoalItem) : [],
              }))
            : []

          const canonicalPeriodGoals =
            periodGoals.length > 0
              ? periodGoals
              : [
                  ...(now90.length > 0
                    ? [{ period_type: 'quarter' as const, end_date: null, goals: now90 }]
                    : []),
                  ...(year.length > 0
                    ? [{ period_type: 'year' as const, end_date: null, goals: year }]
                    : []),
                ]

          // Canonical output uses period_goals to avoid duplicate goal payloads in runtime/debug packs.
          return {
            now_90d: [],
            year: [],
            period_goals: canonicalPeriodGoals,
          } satisfies MandateGoals
        })()
      : null

    return {
      identity,
      goals,
      constraints: (metaByKey.get('mandate.constraints') as MandateConstraints | null) ?? null,
      operating_model: rawOperatingModel
        ? ({
            initiatives: Array.isArray(rawOperatingModel.initiatives)
              ? rawOperatingModel.initiatives
              : [],
            workflows:
              rawOperatingModel.workflows && typeof rawOperatingModel.workflows === 'object'
                ? {
                    intake:
                      typeof rawOperatingModel.workflows.intake === 'string'
                        ? rawOperatingModel.workflows.intake
                        : '',
                    triage_rules: Array.isArray(rawOperatingModel.workflows.triage_rules)
                      ? rawOperatingModel.workflows.triage_rules
                          .map((entry: any) => (typeof entry === 'string' ? entry : ''))
                          .filter((entry: string) => entry.trim().length > 0)
                      : [],
                    approval_rules: Array.isArray(rawOperatingModel.workflows.approval_rules)
                      ? rawOperatingModel.workflows.approval_rules
                          .map((entry: any) => (typeof entry === 'string' ? entry : ''))
                          .filter((entry: string) => entry.trim().length > 0)
                      : [],
                    default_templates: Array.isArray(rawOperatingModel.workflows.default_templates)
                      ? rawOperatingModel.workflows.default_templates
                          .map((entry: any) => (typeof entry === 'string' ? entry : ''))
                          .filter((entry: string) => entry.trim().length > 0)
                      : [],
                  }
                : {
                    intake: '',
                    triage_rules: [],
                    approval_rules: [],
                    default_templates: [],
                  },
            stakeholders: Array.isArray(rawOperatingModel.stakeholders)
              ? rawOperatingModel.stakeholders
              : [],
          } as MandateOperatingModel)
        : null,
      sources: (metaByKey.get('mandate.sources') as MandateSources | null) ?? null,
    }
  }

  private isPresent(value: unknown): boolean {
    if (!value || typeof value !== 'object') return false
    if (Array.isArray(value)) return value.length > 0
    return Object.values(value as Record<string, unknown>).some((entry) => {
      if (Array.isArray(entry)) return entry.length > 0
      if (entry && typeof entry === 'object') {
        return Object.values(entry).some((nested) => {
          if (Array.isArray(nested)) return nested.length > 0
          return nested !== null && String(nested).trim().length > 0
        })
      }
      return entry !== null && String(entry).trim().length > 0
    })
  }

  private computeMandateCompleteness(profile: MandateProfile): number {
    let score = 0
    if (this.isPresent(profile.identity)) score += 20
    if (this.isPresent(profile.goals)) score += 20
    if (this.isPresent(profile.constraints)) score += 20
    if (this.isPresent(profile.operating_model)) score += 20
    if (this.isPresent(profile.sources)) score += 20
    return score
  }

  private hasConstraintsDefined(profile: MandateProfile): boolean {
    const constraints = profile.constraints
    if (!constraints) return false
    const hard = Array.isArray(constraints.constraints) && constraints.constraints.length > 0
    const doNotTouch =
      Array.isArray(constraints.do_not_touch) && constraints.do_not_touch.length > 0
    return hard || doNotTouch
  }

  private hasGoalsDefined(profile: MandateProfile): boolean {
    const goals = profile.goals
    if (!goals) return false
    return (
      (Array.isArray(goals.now_90d) && goals.now_90d.length > 0) ||
      (Array.isArray(goals.year) && goals.year.length > 0) ||
      (Array.isArray(goals.period_goals) && goals.period_goals.length > 0)
    )
  }

  private hasStakeholdersDefined(profile: MandateProfile): boolean {
    const operatingModel = profile.operating_model
    if (!operatingModel) return false
    return Array.isArray(operatingModel.stakeholders) && operatingModel.stakeholders.length > 0
  }

  private deriveAutonomyLevel(profile: MandateProfile, completeness: number): HatAutonomyLevel {
    if (completeness < 40) return 'manual'
    if (completeness < 70) return 'supervised'

    const constraintsDefined = this.hasConstraintsDefined(profile)
    const goalsDefined = this.hasGoalsDefined(profile)
    const stakeholdersDefined = this.hasStakeholdersDefined(profile)

    if (completeness >= 85 && constraintsDefined && goalsDefined && stakeholdersDefined) {
      return 'auto'
    }
    if (constraintsDefined) return 'semi'
    return 'supervised'
  }

  private buildMandateProfileFromRows<
    T extends {
      key: string
      value_json: unknown
      source?: string | null
    },
  >(rows: T[]) {
    const latestByKey = new Map<string, T>()
    for (const row of rows) {
      if (!latestByKey.has(row.key)) latestByKey.set(row.key, row)
    }
    const metaByKey = new Map<string, unknown>()
    latestByKey.forEach((row, key) => metaByKey.set(key, row.value_json))
    const profile = this.mandateProfileFromMeta(metaByKey)
    const completeness = this.computeMandateCompleteness(profile)
    const autonomyLevel = this.deriveAutonomyLevel(profile, completeness)
    const provenance: Partial<Record<MandateSection, 'human' | 'ai'>> = {
      identity:
        (latestByKey.get('mandate.identity')?.source as 'human' | 'ai' | undefined) ?? undefined,
      goals: (latestByKey.get('mandate.goals')?.source as 'human' | 'ai' | undefined) ?? undefined,
      constraints:
        (latestByKey.get('mandate.constraints')?.source as 'human' | 'ai' | undefined) ?? undefined,
      operating_model:
        (latestByKey.get('mandate.operating_model')?.source as 'human' | 'ai' | undefined) ??
        undefined,
      sources:
        (latestByKey.get('mandate.sources')?.source as 'human' | 'ai' | undefined) ?? undefined,
    }
    return {
      profile,
      completeness,
      autonomy_level: autonomyLevel,
      provenance,
      rows: Array.from(latestByKey.values()),
    }
  }

  async getMandateProfile(tenantId: string, hatId: string) {
    await this.assertHat(tenantId, hatId)
    const db = getDatabase()
    const rows = await db
      .selectFrom('hat_meta')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('key', 'in', MANDATE_KEYS as unknown as string[])
      .orderBy('created_at', 'desc')
      .execute()
      .catch((error) => {
        if (isSchemaNotReadyError(error)) return []
        throw error
      })

    return this.buildMandateProfileFromRows(rows)
  }

  /**
   * Reads mandate summaries for an already tenant-authorized hat set in one statement.
   * The list route supplies IDs returned by HatService.list; the explicit tenant predicate keeps
   * the read RLS-compatible, while the same canonical normalization and scoring helpers as the
   * single-profile API preserve result parity.
   */
  async getMandateProfileSummaries(
    tenantId: string,
    hatIds: string[]
  ): Promise<Map<string, HatMandateProfileSummary>> {
    const uniqueHatIds = Array.from(new Set(hatIds))
    if (uniqueHatIds.length === 0) return new Map()

    const rows = await getDatabase()
      .selectFrom('hat_meta')
      .select(['hat_id', 'key', 'value_json', 'source', 'created_at'])
      .where('tenant_id', '=', tenantId)
      .where('hat_id', 'in', uniqueHatIds)
      .where('key', 'in', MANDATE_KEYS as unknown as string[])
      .orderBy('created_at', 'desc')
      .execute()
      .catch((error) => {
        if (isSchemaNotReadyError(error)) return []
        throw error
      })

    const rowsByHatId = new Map<string, typeof rows>()
    for (const row of rows) {
      const hatRows = rowsByHatId.get(row.hat_id) ?? []
      hatRows.push(row)
      rowsByHatId.set(row.hat_id, hatRows)
    }

    const summaries = new Map<string, HatMandateProfileSummary>()
    for (const hatId of uniqueHatIds) {
      const mandate = this.buildMandateProfileFromRows(rowsByHatId.get(hatId) ?? [])
      summaries.set(hatId, {
        completeness: mandate.completeness,
        autonomy_level: mandate.autonomy_level,
      })
    }
    return summaries
  }

  async saveMandateProfile(input: {
    tenantId: string
    hatId: string
    source?: 'human' | 'ai'
    profile: Partial<MandateProfile>
    proposalId?: string | null
  }) {
    await this.assertHat(input.tenantId, input.hatId)
    const normalizedProfile: Partial<MandateProfile> = { ...input.profile }
    ;(['identity', 'goals', 'constraints', 'operating_model', 'sources'] as const).forEach(
      (section) => {
        if (isEmptyObject(normalizedProfile[section])) {
          normalizedProfile[section] = null as any
        }
      }
    )
    const parsed = mandatePatchSchema.safeParse(normalizedProfile)
    if (!parsed.success) {
      const details = parsed.error.issues
        .slice(0, 5)
        .map((issue) => `${issue.path.join('.') || '(root)'}: ${issue.message}`)
        .join('; ')
      throw new ValidationError(
        details ? `Invalid mandate profile payload (${details})` : 'Invalid mandate profile payload'
      )
    }
    const validated = parsed.data
    const db = getDatabase()
    const now = new Date()
    const source = input.source ?? 'human'
    const payloadRows: Array<{ key: string; value_json: unknown }> = []
    if (validated.identity !== undefined) {
      payloadRows.push({
        key: 'mandate.identity',
        value_json: this.compactMandateSection(validated.identity),
      })
    }
    if (validated.goals !== undefined) {
      payloadRows.push({
        key: 'mandate.goals',
        value_json: this.compactMandateSection(validated.goals),
      })
    }
    if (validated.constraints !== undefined) {
      payloadRows.push({
        key: 'mandate.constraints',
        value_json: this.compactMandateSection(validated.constraints),
      })
    }
    if (validated.operating_model !== undefined) {
      payloadRows.push({
        key: 'mandate.operating_model',
        value_json: this.compactMandateSection(validated.operating_model),
      })
    }
    if (validated.sources !== undefined) {
      payloadRows.push({
        key: 'mandate.sources',
        value_json: this.compactMandateSection(validated.sources),
      })
    }

    for (const row of payloadRows) {
      await db
        .insertInto('hat_meta')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          key: row.key,
          value_json: (row.value_json ?? null) as any,
          source,
          proposal_id: input.proposalId ?? null,
          created_at: now,
        })
        .execute()
    }

    return this.getMandateProfile(input.tenantId, input.hatId)
  }

  private async assertHat(tenantId: string, hatId: string) {
    const db = getDatabase()
    const hat = await db
      .selectFrom('hats')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', hatId)
      .executeTakeFirst()
    if (!hat) {
      throw new NotFoundError('Hat not found')
    }
    return hat
  }

  private async assertEntityExists(
    tenantId: string,
    entityType: HatLinkEntityType,
    entityId: string
  ): Promise<void> {
    const db = getDatabase()
    const exists = async (table: string) => {
      const row = await db
        .selectFrom(table as any)
        .select(['id'])
        .where('id', '=', entityId)
        .where('tenant_id', '=', tenantId)
        .executeTakeFirst()
      return Boolean(row)
    }

    let valid = false
    switch (entityType) {
      case 'contact':
        valid = await exists('contact')
        break
      case 'company':
        valid = await exists('company')
        break
      case 'project':
        valid = await exists('project')
        break
      case 'task':
        valid = await exists('task')
        break
      case 'note':
        valid = await exists('notes')
        break
      case 'email_thread':
        valid = await exists('email_thread')
        break
      case 'calendar_event':
        valid = await exists('calendar_event')
        break
      case 'interaction':
        valid = await exists('interaction')
        break
      default:
        valid = false
        break
    }

    if (!valid) {
      throw new ValidationError(`Linked entity not found for ${entityType}:${entityId}`)
    }
  }

  async listLinks(tenantId: string, hatId: string) {
    await this.assertHat(tenantId, hatId)
    const db = getDatabase()
    try {
      return await db
        .selectFrom('hat_links')
        .selectAll()
        .where('tenant_id', '=', tenantId)
        .where('hat_id', '=', hatId)
        .orderBy('created_at', 'desc')
        .execute()
    } catch (error) {
      if (isSchemaNotReadyError(error)) {
        return []
      }
      throw error
    }
  }

  async addLink(input: {
    tenantId: string
    hatId: string
    entityType: HatLinkEntityType
    entityId: string
    tag?: string | null
    createdBy?: string | null
  }) {
    await this.assertHat(input.tenantId, input.hatId)
    await this.assertEntityExists(input.tenantId, input.entityType, input.entityId)
    const db = getDatabase()
    const existing = await db
      .selectFrom('hat_links')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('entity_type', '=', input.entityType)
      .where('entity_id', '=', input.entityId)
      .where('tag', '=', input.tag?.trim() || null)
      .executeTakeFirst()

    if (existing) {
      return existing
    }

    return await db
      .insertInto('hat_links')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        entity_type: input.entityType,
        entity_id: input.entityId,
        tag: input.tag?.trim() || null,
        created_by: input.createdBy || null,
        created_at: new Date(),
      })
      .returningAll()
      .executeTakeFirstOrThrow()
  }

  async removeLink(tenantId: string, hatId: string, linkId: string) {
    await this.assertHat(tenantId, hatId)
    const db = getDatabase()
    const deleted = await db
      .deleteFrom('hat_links')
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('id', '=', linkId)
      .returning(['id'])
      .executeTakeFirst()
    if (!deleted) {
      throw new NotFoundError('Link not found')
    }
    return deleted
  }

  async updateExternalLinks(tenantId: string, hatId: string, links: unknown) {
    await this.assertHat(tenantId, hatId)
    const normalized = normalizeHatExternalLinks(links)
    const db = getDatabase()
    try {
      return await db
        .updateTable('hats')
        .set({
          links: normalized as any,
          updated_at: new Date(),
        })
        .where('tenant_id', '=', tenantId)
        .where('id', '=', hatId)
        .returningAll()
        .executeTakeFirstOrThrow()
    } catch (error) {
      if (isSchemaNotReadyError(error)) {
        throw new ValidationError(
          'Hat links are unavailable until hats context migration is applied'
        )
      }
      throw error
    }
  }

  async getContextPack(tenantId: string, hatId: string, options?: ContextPackOptions) {
    const db = getDatabase()
    const hat = await this.assertHat(tenantId, hatId)
    const taskLimit = Math.min(Math.max(options?.limitTasks ?? 20, 1), 100)

    const hatLinks = await this.listLinks(tenantId, hatId)
    const contactLinks = await db
      .selectFrom('contact_hats')
      .innerJoin('contact', 'contact.id', 'contact_hats.contact_id')
      .select([
        'contact_hats.contact_id as contact_id',
        'contact_hats.role_in_context as role_in_context',
      ])
      .where('contact.tenant_id', '=', tenantId)
      .where('contact_hats.hat_id', '=', hatId)
      .execute()
    const companyLinks = await db
      .selectFrom('company_hats')
      .innerJoin('company', 'company.id', 'company_hats.company_id')
      .select(['company_hats.company_id as company_id'])
      .where('company.tenant_id', '=', tenantId)
      .where('company_hats.hat_id', '=', hatId)
      .execute()

    const contactIds = Array.from(new Set(contactLinks.map((item) => item.contact_id)))
    const companyIds = Array.from(new Set(companyLinks.map((item) => item.company_id)))

    const people = contactIds.length
      ? await db
          .selectFrom('contact')
          .select(['id', 'first_name', 'last_name', 'contacts'])
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', contactIds)
          .execute()
      : []
    const companies = companyIds.length
      ? await db
          .selectFrom('company')
          .select(['id', 'name', 'industry', 'website'])
          .where('tenant_id', '=', tenantId)
          .where('id', 'in', companyIds)
          .execute()
      : []

    const tasks = await db
      .selectFrom('task')
      .select(['id', 'title', 'status', 'priority', 'due_date', 'updated_at'])
      .where('tenant_id', '=', tenantId)
      .where('hat_id', '=', hatId)
      .where('status', 'not in', ['done', 'cancelled'])
      .where(notInProjectInbox('task'))
      .orderBy('updated_at', 'desc')
      .limit(taskLimit)
      .execute()

    const latestMetaRows = await (async () => {
      try {
        return await db
          .selectFrom('hat_meta')
          .selectAll()
          .where('tenant_id', '=', tenantId)
          .where('hat_id', '=', hatId)
          .where('key', 'not in', ['mail.preferences.v1', 'onboarding.sent_mail_state.v1'])
          .orderBy('created_at', 'desc')
          .limit(200)
          .execute()
      } catch (error) {
        if (isSchemaNotReadyError(error)) {
          return []
        }
        throw error
      }
    })()
    const metaByKey = new Map<string, (typeof latestMetaRows)[number]>()
    for (const row of latestMetaRows) {
      if (!metaByKey.has(row.key)) {
        metaByKey.set(row.key, row)
      }
    }

    const activeTeam = await (async () => {
      try {
        return await db
          .selectFrom('team_config')
          .select(['id', 'version', 'status', 'activated_at'])
          .where('tenant_id', '=', tenantId)
          .where('status', '=', 'active')
          .orderBy('version', 'desc')
          .executeTakeFirst()
      } catch (error) {
        if (isSchemaNotReadyError(error)) {
          return undefined
        }
        throw error
      }
    })()
    const enabledMembers = activeTeam
      ? await (async () => {
          try {
            return await db
              .selectFrom('agent_team_membership')
              .innerJoin('agent', 'agent.id', 'agent_team_membership.agent_id')
              .select([
                'agent.id',
                'agent.name',
                'agent.agent_key',
                'agent.status',
                'agent.policy_id',
                'agent_team_membership.sort_order',
              ])
              .where('agent_team_membership.team_config_id', '=', activeTeam.id)
              .where('agent_team_membership.is_enabled', '=', true)
              .orderBy('agent_team_membership.sort_order', 'asc')
              .execute()
          } catch (error) {
            if (isSchemaNotReadyError(error)) {
              return []
            }
            throw error
          }
        })()
      : []
    const policyAssignments = await (async () => {
      try {
        return await db
          .selectFrom('policy_assignment')
          .select([
            'id',
            'principal_type',
            'principal_id',
            'policy_id',
            'scope_hat_id',
            'created_at',
          ])
          .where('tenant_id', '=', tenantId)
          .where((eb) => eb.or([eb('scope_hat_id', '=', hatId), eb('scope_hat_id', 'is', null)]))
          .orderBy('created_at', 'desc')
          .limit(100)
          .execute()
      } catch (error) {
        if (isSchemaNotReadyError(error)) {
          return []
        }
        throw error
      }
    })()

    const mandate = await this.getMandateProfile(tenantId, hatId)
    const linkedEntitiesSummary = {
      companies: companies.map((row) => ({
        id: row.id,
        name: row.name,
        industry: row.industry,
        website: row.website,
      })),
      persons: people.map((row) => ({
        id: row.id,
        name: `${row.first_name} ${row.last_name}`.trim(),
        email: (row.contacts as any)?.email ?? null,
        role_in_context:
          contactLinks.find((link) => link.contact_id === row.id)?.role_in_context ?? null,
      })),
      projects: hatLinks
        .filter((row) => row.entity_type === 'project')
        .map((row) => ({
          id: row.entity_id,
          tag: row.tag,
        })),
      tasks: tasks.map((task) => ({
        id: task.id,
        title: task.title,
        status: task.status,
        priority: task.priority,
      })),
    }

    const compactMandateProfile = this.compactMandateProfileForOutput(mandate.profile)
    const contextPack = {
      generated_at: new Date().toISOString(),
      hat: {
        id: hat.id,
        tenant_id: hat.tenant_id,
        name: hat.name,
        description: hat.description,
        links: normalizeHatExternalLinks(hat.links),
        icon: hat.icon,
        color: hat.color,
        is_default: hat.is_default,
      },
      mandate_profile: compactMandateProfile,
      mandate_completeness: mandate.completeness,
      autonomy_level: mandate.autonomy_level,
      linked_entities_summary: linkedEntitiesSummary,
      linked_entities: {
        persons: people.map((row) => ({
          id: row.id,
          name: `${row.first_name} ${row.last_name}`.trim(),
          email: (row.contacts as any)?.email ?? null,
          tag: contactLinks.find((link) => link.contact_id === row.id)?.role_in_context ?? null,
        })),
        companies: companies.map((row) => ({
          id: row.id,
          name: row.name,
          industry: row.industry,
          website: row.website,
        })),
        links: hatLinks.map((row) => ({
          id: row.id,
          entity_type: row.entity_type,
          entity_id: row.entity_id,
          tag: row.tag,
          created_at: row.created_at,
        })),
      },
      open_tasks: tasks,
      policy_team_summary: {
        active_team: activeTeam
          ? {
              id: activeTeam.id,
              version: activeTeam.version,
              activated_at: activeTeam.activated_at,
            }
          : null,
        enabled_members: enabledMembers,
        policy_assignments: policyAssignments,
      },
      meta: Object.fromEntries(
        Array.from(metaByKey.entries())
          .map(([key, row]) => {
            const value = key === 'onboarding.memory.v1' ? { ...row.value_json } : row.value_json
            if (key === 'onboarding.memory.v1') delete value.effective_filter_profile
            const compacted = this.compactMandateSection(value)
            if (
              compacted &&
              typeof compacted === 'object' &&
              !Array.isArray(compacted) &&
              Object.keys(compacted as Record<string, unknown>).length === 0
            ) {
              return null
            }
            return [
              key,
              {
                value_json: compacted,
                source: row.source,
                created_at: row.created_at,
                proposal_id: row.proposal_id,
              },
            ] as const
          })
          .filter((entry): entry is NonNullable<typeof entry> => entry !== null)
      ),
    }

    const injectionPayload = {
      hat_id: hat.id,
      mandate_profile: contextPack.mandate_profile,
      mandate_completeness: contextPack.mandate_completeness,
      autonomy_level: contextPack.autonomy_level,
      linked_entities_summary: contextPack.linked_entities_summary,
    }
    const injectionHash = crypto
      .createHash('sha256')
      .update(stableStringify(injectionPayload))
      .digest('hex')
    ;(contextPack as any).injection_hash = injectionHash

    if (options?.mode === 'debug') {
      return contextPack
    }

    return {
      generated_at: contextPack.generated_at,
      hat: {
        name: contextPack.hat.name,
        description: contextPack.hat.description,
        links: contextPack.hat.links,
        is_default: contextPack.hat.is_default,
      },
      mandate_profile: contextPack.mandate_profile,
      mandate_completeness: contextPack.mandate_completeness,
      autonomy_level: contextPack.autonomy_level,
      injection_hash: (contextPack as any).injection_hash,
    }
  }

  async proposeEnrichment(input: {
    tenantId: string
    hatId: string
    fields?: string[]
    createdBy?: string | null
  }) {
    const db = getDatabase()
    const hat = await this.assertHat(input.tenantId, input.hatId)
    const contextPack = await this.getContextPack(input.tenantId, input.hatId, {
      limitTasks: 10,
      mode: 'debug',
    })
    if (!('linked_entities' in contextPack) || !('open_tasks' in contextPack)) {
      throw new Error('Debug hat context pack did not include linked entities and open tasks')
    }
    const requestedFields = normalizeRequestedFields(input.fields)
    const existingMandate = await this.getMandateProfile(input.tenantId, input.hatId)
    const proposal: Record<string, unknown> = {}
    const contactCount = contextPack.linked_entities.persons.length
    const companyCount = contextPack.linked_entities.companies.length

    if (!existingMandate.profile.identity || requestedFields.includes('summary')) {
      proposal['mandate.identity'] = {
        user_first_name: null,
        user_last_name: null,
        title_before: null,
        title_after: null,
        company: {
          company_id: contextPack.linked_entities.companies[0]?.id ?? null,
          legal_name: contextPack.linked_entities.companies[0]?.name ?? hat.name,
          brand_name: null,
          website: contextPack.linked_entities.companies[0]?.website ?? null,
          industry: contextPack.linked_entities.companies[0]?.industry ?? null,
        },
        role: {
          title: hat.name,
        },
      }
    }

    if (!existingMandate.profile.goals || requestedFields.includes('goals')) {
      proposal['mandate.goals'] = {
        now_90d: contextPack.open_tasks.slice(0, 3).map((task) => ({
          goal: task.title,
          metric: null,
          definition: null,
          target: null,
          cadence: null,
          deadline: task.due_date ? new Date(task.due_date).toISOString().slice(0, 10) : null,
        })),
        year: [],
        period_goals: [],
      }
    }

    if (!existingMandate.profile.constraints || requestedFields.includes('constraints')) {
      proposal['mandate.constraints'] = {
        constraints: [
          'No legal commitments without approval.',
          'No destructive actions without explicit confirmation.',
        ],
        do_not_touch: [],
      }
    }

    if (!existingMandate.profile.operating_model || requestedFields.includes('default_workflows')) {
      proposal['mandate.operating_model'] = {
        initiatives: [],
        workflows: {
          intake: 'Review context pack first.',
          triage_rules: ['Prioritize urgent open tasks.'],
          approval_rules: ['Request approval for external commitments.'],
          default_templates: [],
        },
        stakeholders: contextPack.linked_entities.persons.slice(0, 5).map((person) => ({
          contact_id: person.id,
          name: person.name,
          role: person.tag || 'stakeholder',
          influence: 'medium',
          comms_style: 'async',
        })),
      }
    }

    if (!existingMandate.profile.sources || requestedFields.includes('current_priorities')) {
      proposal['mandate.sources'] = {
        folders: [],
        docs: normalizeHatExternalLinks(hat.links).map((row) => row.url),
        systems: ['supabase'],
        urls: normalizeHatExternalLinks(hat.links).map((row) => row.url),
      }
    }

    for (const field of requestedFields) {
      switch (field) {
        case 'summary':
          proposal.summary =
            hat.description ||
            `${hat.name} context with ${contactCount} linked people and ${companyCount} linked companies.`
          break
        case 'goals':
          proposal.goals = contextPack.open_tasks.slice(0, 5).map((task) => task.title)
          break
        case 'current_priorities':
          proposal.current_priorities = contextPack.open_tasks.slice(0, 5).map((task) => ({
            task_id: task.id,
            title: task.title,
            status: task.status,
            priority: task.priority,
          }))
          break
        case 'constraints':
          proposal.constraints = [
            'Respect tenant policy and assignment boundaries.',
            'Avoid destructive actions without explicit confirmation.',
          ]
          break
        case 'stakeholders':
          proposal.stakeholders = [
            ...contextPack.linked_entities.persons.map((person) => ({
              entity_type: 'contact',
              id: person.id,
              name: person.name,
              tag: person.tag,
            })),
            ...contextPack.linked_entities.companies.map((company) => ({
              entity_type: 'company',
              id: company.id,
              name: company.name,
              tag: null,
            })),
          ]
          break
        case 'default_workflows':
          proposal.default_workflows = [
            'Review context pack before command execution.',
            'Prioritize open tasks by urgency and due date.',
            'Escalate proposal-required actions to approval flow.',
          ]
          break
        default:
          break
      }
    }

    const created = await db
      .insertInto('hat_enrichment_proposal')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        fields: requestedFields,
        proposal_json: proposal as any,
        status: 'proposed',
        created_by: input.createdBy || null,
        created_at: new Date(),
        applied_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      proposal_id: created.id,
      hat_id: created.hat_id,
      fields: created.fields,
      proposal: created.proposal_json,
      status: created.status,
      created_at: created.created_at,
    }
  }

  async applyEnrichment(input: {
    tenantId: string
    hatId: string
    proposalId: string
    acceptedKeys?: string[]
  }) {
    const db = getDatabase()
    await this.assertHat(input.tenantId, input.hatId)

    const proposal = await db
      .selectFrom('hat_enrichment_proposal')
      .selectAll()
      .where('id', '=', input.proposalId)
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .executeTakeFirst()

    if (!proposal) {
      throw new NotFoundError('Enrichment proposal not found')
    }
    if (proposal.status !== 'proposed') {
      throw new ValidationError('Enrichment proposal is already applied or discarded')
    }

    const payload = proposal.proposal_json as Record<string, unknown>
    const acceptedKeys = input.acceptedKeys
    const entries = Object.entries(payload)
      .filter(([key]) => key.trim().length > 0)
      .filter(([key]) => !acceptedKeys || acceptedKeys.includes(key))
    const now = new Date()

    for (const [key, value] of entries) {
      await db
        .insertInto('hat_meta')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          key,
          value_json: value as any,
          source: 'ai',
          proposal_id: proposal.id,
          created_at: now,
        })
        .execute()
    }

    await db
      .updateTable('hat_enrichment_proposal')
      .set({
        status: 'applied',
        applied_at: now,
      })
      .where('id', '=', proposal.id)
      .execute()

    return {
      proposal_id: proposal.id,
      status: 'applied',
      applied_at: now.toISOString(),
      applied_entries: entries.map(([key]) => key),
    }
  }

  async generateMandateProposal(input: {
    tenantId: string
    userId: string
    hatId: string
    mode: 'conservative' | 'strategic'
    generationModel: string
    promptOverride?: string | null
    selectedUrls: string[]
  }) {
    const db = getDatabase()
    const hat = await this.assertHat(input.tenantId, input.hatId)
    const base = await this.proposeEnrichment({
      tenantId: input.tenantId,
      hatId: input.hatId,
      fields: ['summary', 'goals', 'constraints', 'default_workflows'],
      createdBy: input.userId,
    })
    const baseProposal = base.proposal as Record<string, unknown>
    const existing = await this.getMandateProfile(input.tenantId, input.hatId)
    const allowedUrls = new Set([
      ...normalizeHatExternalLinks(hat.links).map((item) => item.url),
      ...((existing.profile.sources?.urls ?? []) as string[]),
    ])
    const selectedUrls = Array.from(
      new Set(input.selectedUrls.map((item) => item.trim()).filter((item) => allowedUrls.has(item)))
    ).slice(0, 50)

    let proposedMandate: MandateProfile = {
      identity:
        (baseProposal['mandate.identity'] as MandateIdentity | null) ?? existing.profile.identity,
      goals: (baseProposal['mandate.goals'] as MandateGoals | null) ?? existing.profile.goals,
      constraints:
        (baseProposal['mandate.constraints'] as MandateConstraints | null) ??
        existing.profile.constraints,
      operating_model:
        (baseProposal['mandate.operating_model'] as MandateOperatingModel | null) ??
        existing.profile.operating_model,
      sources: {
        ...(existing.profile.sources ?? { folders: [], docs: [], systems: [], urls: [] }),
        urls: selectedUrls,
      },
    }

    const warnings: string[] = []
    const runtimeAuth = await this.resolveModelRuntimeAuth({
      userId: input.userId,
      tenantId: input.tenantId,
      model: input.generationModel,
    })
    if (runtimeAuth) {
      try {
        const ai = createAIService({
          tenantId: input.tenantId,
          actorUserId: input.userId,
          workload: 'hat.context_hub',
          runtimeKey: 'hat.context_hub',
          model: runtimeAuth.model,
          maxTokens: 1800,
          resolvedProvider: runtimeAuth.providerName,
          credentialId: runtimeAuth.credentialId,
          thinking: runtimeAuth.thinking,
          apiKey: runtimeAuth.apiKey,
          ...(runtimeAuth.baseURL ? { baseURL: runtimeAuth.baseURL } : {}),
          ...(runtimeAuth.provider ? { provider: runtimeAuth.provider } : {}),
        })
        const result = await ai.chatCompletion(
          [
            {
              role: 'system',
              content: [
                'You generate mandate proposals for enterprise agent governance.',
                'Output strict JSON only with object keys:',
                'identity, goals, constraints, operating_model, sources.',
                'No markdown and no prose outside JSON.',
                input.mode === 'conservative'
                  ? 'Mode conservative: use only grounded facts from provided data.'
                  : 'Mode strategic: use grounded facts plus clearly labeled inference.',
                input.promptOverride?.trim()
                  ? `Prompt override:\n${input.promptOverride.trim()}`
                  : '',
              ]
                .filter(Boolean)
                .join('\n'),
            },
            {
              role: 'user',
              content: [
                `Hat context JSON:\n${JSON.stringify(existing.profile).slice(0, 12000)}`,
                `Selected URLs JSON:\n${JSON.stringify(selectedUrls)}`,
                `Seed proposal JSON:\n${JSON.stringify(baseProposal).slice(0, 12000)}`,
              ].join('\n\n'),
            },
          ],
          undefined,
          'structure'
        )
        const content = result.content.trim()
        const parsed = this.extractJsonObject(content)
        const parsedMandate = mandatePatchSchema.parse(parsed)
        proposedMandate = {
          identity: parsedMandate.identity ?? proposedMandate.identity,
          goals: parsedMandate.goals ?? proposedMandate.goals,
          constraints: parsedMandate.constraints ?? proposedMandate.constraints,
          operating_model: parsedMandate.operating_model ?? proposedMandate.operating_model,
          sources: parsedMandate.sources ?? proposedMandate.sources,
        }
      } catch (error) {
        warnings.push(
          `Generation model fallback used (${error instanceof Error ? error.message : 'unknown error'}).`
        )
      }
    } else {
      warnings.push('No runtime API key found for selected model. Used deterministic fallback.')
    }

    const confidenceBySection: Record<MandateSection, number> = {
      identity: proposedMandate.identity ? 0.74 : 0.2,
      goals: proposedMandate.goals ? 0.72 : 0.2,
      constraints: proposedMandate.constraints ? 0.78 : 0.2,
      operating_model: proposedMandate.operating_model ? 0.68 : 0.2,
      sources: proposedMandate.sources ? 0.9 : 0.2,
    }

    const evidence = selectedUrls.slice(0, 20).flatMap((url) => [
      {
        section: 'identity',
        field: 'company.website',
        source_url: url,
        snippet: `URL selected: ${url}`,
      },
      {
        section: 'sources',
        field: 'urls',
        source_url: url,
        snippet: `Included source URL: ${url}`,
      },
    ])

    const payload = {
      proposed_mandate: proposedMandate,
      confidence_by_section: confidenceBySection,
      evidence,
      warnings,
      generation: {
        mode: input.mode,
        generation_model: input.generationModel,
        prompt_override_used: Boolean(input.promptOverride?.trim()),
        prompt_override: input.promptOverride?.trim() || null,
        selected_urls: selectedUrls,
      },
    }

    const created = await db
      .insertInto('hat_enrichment_proposal')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        fields: [
          'mandate.identity',
          'mandate.goals',
          'mandate.constraints',
          'mandate.operating_model',
          'mandate.sources',
        ],
        proposal_json: payload as any,
        status: 'proposed',
        created_by: input.userId || null,
        created_at: new Date(),
        applied_at: null,
      })
      .returningAll()
      .executeTakeFirstOrThrow()

    return {
      proposal_id: created.id,
      hat_id: created.hat_id,
      status: created.status,
      created_at: created.created_at,
      ...payload,
    }
  }

  private extractJsonObject(raw: string): Record<string, unknown> {
    const trimmed = raw.trim()
    const cleaned = trimmed
      .replace(/^```json\s*/i, '')
      .replace(/^```\s*/i, '')
      .replace(/```$/i, '')
    const start = cleaned.indexOf('{')
    const end = cleaned.lastIndexOf('}')
    if (start === -1 || end === -1 || end <= start) throw new ValidationError('Invalid JSON output')
    return JSON.parse(cleaned.slice(start, end + 1)) as Record<string, unknown>
  }

  private async resolveModelRuntimeAuth(input: {
    userId: string
    tenantId: string
    model: string
  }): Promise<{
    /** The model the resolver actually settled on, which is not always the requested one: a stale
     *  or dropped id resolves to the tenant's bound profile instead. Callers must use this and not
     *  their own request value, or the credential and the model can disagree. */
    model: string
    apiKey: string
    baseURL?: string
    provider?: 'openai' | 'anthropic'
    providerName: string
    credentialId: string
    thinking?: ThinkingProfileFields
  } | null> {
    try {
      const { execution: runtime } = await persistentAIWorkloadResolver.resolve({
        workload: 'hat.context_hub',
        userId: input.userId,
        tenantId: input.tenantId,
        overrideModel: input.model,
        overrideSource: 'operation_override',
      })
      return {
        model: runtime.model,
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL || undefined,
        provider: runtime.provider === 'anthropic' ? 'anthropic' : 'openai',
        providerName: runtime.provider_name,
        credentialId: runtime.credentialId,
        thinking: runtime.thinking,
      }
    } catch {
      return null
    }
  }

  async applyMandateProposal(input: {
    tenantId: string
    hatId: string
    proposalId: string
    selectedSections: MandateSection[]
  }) {
    const db = getDatabase()
    await this.assertHat(input.tenantId, input.hatId)
    const proposal = await db
      .selectFrom('hat_enrichment_proposal')
      .selectAll()
      .where('id', '=', input.proposalId)
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .executeTakeFirst()
    if (!proposal) throw new NotFoundError('Mandate proposal not found')
    if (proposal.status !== 'proposed') {
      throw new ValidationError('Mandate proposal is already applied or discarded')
    }
    const payload = proposal.proposal_json as Record<string, any>
    const proposed = (payload.proposed_mandate || {}) as Partial<MandateProfile>
    const sectionToKey: Record<MandateSection, string> = {
      identity: 'mandate.identity',
      goals: 'mandate.goals',
      constraints: 'mandate.constraints',
      operating_model: 'mandate.operating_model',
      sources: 'mandate.sources',
    }
    const now = new Date()
    for (const section of input.selectedSections) {
      const key = sectionToKey[section]
      const value = proposed[section]
      if (value === undefined) continue
      await db
        .insertInto('hat_meta')
        .values({
          id: crypto.randomUUID(),
          tenant_id: input.tenantId,
          hat_id: input.hatId,
          key,
          value_json: value as any,
          source: 'ai',
          proposal_id: proposal.id,
          created_at: now,
        })
        .execute()
    }
    await db
      .updateTable('hat_enrichment_proposal')
      .set({ status: 'applied', applied_at: now })
      .where('id', '=', proposal.id)
      .execute()
    const mandate = await this.getMandateProfile(input.tenantId, input.hatId)
    return {
      proposal_id: proposal.id,
      status: 'applied',
      applied_sections: input.selectedSections,
      mandate_completeness: mandate.completeness,
      autonomy_level: mandate.autonomy_level,
    }
  }

  async getMandateSectionHistory(input: {
    tenantId: string
    hatId: string
    section: MandateSection
    limit?: number
  }) {
    const keyBySection: Record<MandateSection, string> = {
      identity: 'mandate.identity',
      goals: 'mandate.goals',
      constraints: 'mandate.constraints',
      operating_model: 'mandate.operating_model',
      sources: 'mandate.sources',
    }
    const key = keyBySection[input.section]
    const limit = Math.min(10, Math.max(1, input.limit ?? 10))
    const rows = await getDatabase()
      .selectFrom('hat_meta')
      .selectAll()
      .where('tenant_id', '=', input.tenantId)
      .where('hat_id', '=', input.hatId)
      .where('key', '=', key)
      .orderBy('created_at', 'desc')
      .limit(limit)
      .execute()
    return rows
  }

  async revertMandateSection(input: {
    tenantId: string
    hatId: string
    section: MandateSection
    historyId: string
  }) {
    const rows = await this.getMandateSectionHistory({
      tenantId: input.tenantId,
      hatId: input.hatId,
      section: input.section,
      limit: 10,
    })
    const selected = rows.find((row) => row.id === input.historyId)
    if (!selected) throw new NotFoundError('History item not found')
    await getDatabase()
      .insertInto('hat_meta')
      .values({
        id: crypto.randomUUID(),
        tenant_id: input.tenantId,
        hat_id: input.hatId,
        key: selected.key,
        value_json: selected.value_json as any,
        source: 'human',
        proposal_id: selected.proposal_id,
        created_at: new Date(),
      })
      .execute()
    return this.getMandateProfile(input.tenantId, input.hatId)
  }
}

export const hatContextHubService = new HatContextHubService()
