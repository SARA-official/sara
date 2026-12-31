import { randomUUID } from 'crypto'
import { Kysely } from 'kysely'
import { sql } from 'kysely'
import { Database, getDatabase } from '../config/database'
import {
  ContactKnowledgeVariant,
  ContactRecipeConfig,
  ContactSourceConfig,
  ContactSourceGroupKey,
  ContactSourceGroupTier,
  buildContactLabItemKey,
  getKnowledgeGenerationService,
  type KnowledgeGenerationService,
} from './KnowledgeGenerationService'
import { tenantVisibleKnowledgeRecordSql } from './KnowledgeMailScope'
import { getKnowledgeRecordService } from './KnowledgeRecordService'

export interface KnowledgeLabContactSearchResult {
  id: string
  label: string
  primary_email: string | null
  extra_emails: string[]
  company_names: string[]
  has_general: boolean
  has_latest_status: boolean
}

export interface KnowledgeLabInventoryGroup {
  key: ContactSourceGroupKey
  title: string
  description: string
  directness: 'direct' | 'indirect'
  count: number
  default_tier: ContactSourceGroupTier
  items: Array<Record<string, unknown>>
}

export interface KnowledgeLabGraphNode {
  id: string
  node_type: string
  label: string
  subtitle: string | null
  directness: 'direct' | 'supporting' | 'indirect'
  signal_band: 'high' | 'medium' | 'low'
  signal_strength: number
  why_included: string
}

export interface KnowledgeLabGraphEdge {
  id: string
  source: string
  target: string
  edge_type: string
  directness: 'direct' | 'supporting' | 'indirect'
  signal_strength: number
  why_included: string
  time_window: string | null
}

export interface KnowledgeLabRecipeRow {
  id: string
  tenant_id: string
  user_id: string | null
  entity_type: string
  recipe_type: string
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  base_prompt_version: string
  custom_prompt: string | null
  selected_model: string | null
  source_groups_json: Record<string, unknown>
  context_caps_json: Record<string, unknown>
  item_overrides_json: Record<string, unknown>
  notes: string | null
  created_at: Date
  updated_at: Date
  archived_at: Date | null
}

export interface KnowledgeSourceRecipeRow {
  id: string
  tenant_id: string
  user_id: string | null
  entity_type: string
  name: string
  description: string | null
  is_personal: boolean
  is_active_default: boolean
  source_groups_json: Record<string, unknown>
  context_caps_json: Record<string, unknown>
  item_overrides_json: Record<string, unknown>
  rules_json: Record<string, unknown>
  notes: string | null
  created_at: Date
  updated_at: Date
  archived_at: Date | null
}

interface ContactSourceBase {
  contact: {
    id: string
    label: string
    primary_email: string | null
    known_emails: string[]
    company_names: string[]
    inferred_company_names: string[]
    high_confidence_affiliations: string[]
  }
  communication_stats: Record<string, unknown> | null
  groups: KnowledgeLabInventoryGroup[]
  current_records: Awaited<
    ReturnType<ReturnType<typeof getKnowledgeRecordService>['getCurrentByEntity']>
  >
}

function classifySignal(score: number): 'high' | 'medium' | 'low' {
  if (score >= 70) return 'high'
  if (score >= 40) return 'medium'
  return 'low'
}

function attachLabMetadata(
  groupKey: ContactSourceGroupKey,
  item: Record<string, unknown>,
  options: {
    signalStrength?: number
    reasonIncluded?: string
    riskFlags?: string[]
  } = {}
) {
  const signalStrength = options.signalStrength ?? 50
  return {
    ...item,
    lab_item_key: buildContactLabItemKey(groupKey, item),
    signal_strength: signalStrength,
    signal_band: classifySignal(signalStrength),
    reason_included: options.reasonIncluded || 'Included by current collector',
    risk_flags: options.riskFlags || [],
  }
}

const GROUP_META: Record<
  ContactSourceGroupKey,
  { title: string; description: string; directness: 'direct' | 'indirect' }
> = {
  direct_contact_identity: {
    title: 'Direct Contact Identity',
    description: 'CRM identity data, known emails, and direct contact fields.',
    directness: 'direct',
  },
  confirmed_company_links: {
    title: 'Confirmed Company Links',
    description: 'Direct company relations already linked to this contact.',
    directness: 'direct',
  },
  inferred_affiliation_hints: {
    title: 'Inferred Affiliation Hints',
    description: 'Repeated organization context inferred from communication patterns.',
    directness: 'indirect',
  },
  direct_multi_message_threads: {
    title: 'Direct Conversation Threads',
    description: 'Multi-message threads directly involving this contact.',
    directness: 'direct',
  },
  one_off_emails: {
    title: 'One-off Emails',
    description: 'Single-message thread objects involving this contact.',
    directness: 'direct',
  },
  direct_workstreams: {
    title: 'Direct Workstreams',
    description: 'Communication workstreams directly linked to this contact.',
    directness: 'direct',
  },
  direct_recent_interactions: {
    title: 'Recent Interactions',
    description: 'Recent direct email interactions involving this contact.',
    directness: 'direct',
  },
  cohorts: {
    title: 'Cohorts',
    description: 'Shared relationship clusters containing this contact.',
    directness: 'indirect',
  },
  graph_edges: {
    title: 'Graph Edges',
    description: 'Direct graph connections from this contact to other nodes.',
    directness: 'indirect',
  },
  linked_tasks: {
    title: 'Linked Tasks',
    description: 'Tasks directly linked to this contact.',
    directness: 'direct',
  },
  linked_notes: {
    title: 'Linked Notes',
    description: 'Notes directly linked to this contact.',
    directness: 'direct',
  },
  linked_calendar_events: {
    title: 'Linked Calendar Events',
    description: 'Calendar events directly matching this contact.',
    directness: 'direct',
  },
}

export class KnowledgeLabService {
  private readonly db: Kysely<Database>

  constructor(db?: Kysely<Database>) {
    this.db = db ?? getDatabase()
  }

  async searchContacts(
    tenantId: string,
    query: string,
    limit = 20
  ): Promise<KnowledgeLabContactSearchResult[]> {
    const q = query.trim().toLowerCase()
    if (!q) return []
    const rows = await this.db
      .selectFrom('contact as c')
      .leftJoin('ai_knowledge_record as general', (join) =>
        join
          .on(sql<boolean>`general.primary_entity_id = c.id::text`)
          .on('general.primary_entity_type', '=', 'contact')
          .on('general.record_type', '=', 'contact_rollup')
          .on('general.is_current', '=', sql<boolean>`true`)
          .on('general.tenant_id', '=', tenantId)
          .on(tenantVisibleKnowledgeRecordSql('general', tenantId))
      )
      .leftJoin('ai_knowledge_record as latest', (join) =>
        join
          .on(sql<boolean>`latest.primary_entity_id = c.id::text`)
          .on('latest.primary_entity_type', '=', 'contact')
          .on('latest.record_type', '=', 'contact_latest_status')
          .on('latest.is_current', '=', sql<boolean>`true`)
          .on('latest.tenant_id', '=', tenantId)
          .on(tenantVisibleKnowledgeRecordSql('latest', tenantId))
      )
      .select([
        'c.id',
        'c.title_before',
        'c.first_name',
        'c.last_name',
        'c.title_after',
        'c.contacts',
        'general.id as general_id',
        'latest.id as latest_id',
      ])
      .where('c.tenant_id', '=', tenantId)
      .where((eb) =>
        eb.or([
          eb(
            sql<string>`lower(coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, ''))`,
            'like',
            `%${q}%`
          ),
          eb(sql<string>`lower(coalesce(c.contacts->>'email', ''))`, 'like', `%${q}%`),
          eb(
            sql<string>`lower(coalesce(c.title_before, '') || ' ' || coalesce(c.first_name, '') || ' ' || coalesce(c.last_name, '') || ' ' || coalesce(c.title_after, ''))`,
            'like',
            `%${q}%`
          ),
        ])
      )
      .orderBy('c.updated_at', 'desc')
      .limit(limit)
      .execute()

    const ids = rows.map((row) => row.id)
    const companyRows = ids.length
      ? await this.db
          .selectFrom('contact_company as cc')
          .innerJoin('company as co', 'co.id', 'cc.company_id')
          .select(['cc.contact_id', 'co.name'])
          .where('cc.tenant_id', '=', tenantId)
          .where('cc.contact_id', 'in', ids)
          .where('cc.is_current', '=', true)
          .execute()
      : []

    const companiesByContact = new Map<string, string[]>()
    for (const row of companyRows) {
      const bucket = companiesByContact.get(row.contact_id) || []
      bucket.push(row.name)
      companiesByContact.set(row.contact_id, bucket)
    }

    return rows.map((row) => {
      const contacts = (row.contacts || {}) as Record<string, any>
      const email = typeof contacts.email === 'string' ? contacts.email : null
      const extraEmails = Array.isArray(contacts.emails)
        ? contacts.emails
            .map((entry: any) =>
              typeof entry === 'string' ? entry : entry?.value || entry?.email || null
            )
            .filter(Boolean)
            .filter((value: string) => value !== email)
            .slice(0, 5)
        : []
      const label = [row.title_before, row.first_name, row.last_name, row.title_after]
        .filter(Boolean)
        .join(' ')
        .trim()
      return {
        id: row.id,
        label,
        primary_email: email,
        extra_emails: extraEmails,
        company_names: companiesByContact.get(row.id) || [],
        has_general: Boolean(row.general_id),
        has_latest_status: Boolean(row.latest_id),
      }
    })
  }

  async getContactInventory(tenantId: string, contactId: string, variant: ContactKnowledgeVariant) {
    const generation = getKnowledgeGenerationService()
    const inputs = await generation.getContactKnowledgeInputsForLab(tenantId, contactId)
    if (!inputs) return null
    const defaults = generation.getDefaultContactRecipeConfig(variant)
    return this.buildInventoryFromInputs(tenantId, contactId, inputs, defaults.sourceGroups || {})
  }

  async getContactSourceInventory(
    tenantId: string,
    contactId: string,
    sourceConfig?: ContactSourceConfig | null
  ) {
    const generation = getKnowledgeGenerationService()
    const effectiveSourceConfig = sourceConfig || generation.getDefaultContactSourceConfig()
    const inputs = await generation.getContactKnowledgeInputsForLab(tenantId, contactId)
    if (!inputs) return null
    const base = await this.buildInventoryFromInputs(
      tenantId,
      contactId,
      inputs,
      effectiveSourceConfig.sourceGroups || {}
    )
    if (!base) return null
    return this.applySourceConfigToInventory(base, effectiveSourceConfig)
  }

  private applySourceConfigToInventory(
    base: ContactSourceBase,
    sourceConfig: ContactSourceConfig
  ): ContactSourceBase {
    const defaults = getKnowledgeGenerationService().getDefaultContactSourceConfig()
    const sourceGroups = { ...(defaults.sourceGroups || {}), ...(sourceConfig.sourceGroups || {}) }
    const contextCaps = { ...(defaults.contextCaps || {}), ...(sourceConfig.contextCaps || {}) }
    const itemOverrides = sourceConfig.itemOverrides || {}
    const rules = { ...(defaults.rules || {}), ...(sourceConfig.rules || {}) }

    const withinRecency = (value: unknown) => {
      if (!rules.recencyDays || rules.recencyDays <= 0) return true
      if (!value) return true
      const parsed = value instanceof Date ? value : new Date(String(value))
      if (Number.isNaN(parsed.getTime())) return false
      const cutoff = Date.now() - rules.recencyDays * 24 * 60 * 60 * 1000
      return parsed.getTime() >= cutoff
    }
    const capItems = (key: ContactSourceGroupKey, rows: Array<Record<string, unknown>>) => {
      const limit = Math.max(0, Number(contextCaps[key] || rows.length))
      return rows.slice(0, limit)
    }
    const timeForItem = (item: Record<string, unknown>) =>
      item.timestamp ||
      item.last_activity_at ||
      item.last_message_at ||
      item.last_seen_at ||
      item.updated_at ||
      item.start_time ||
      item.end_time ||
      null

    const groups = base.groups
      .map((group) => {
        const tier = (sourceGroups[group.key] ||
          group.default_tier ||
          'off') as ContactSourceGroupTier
        if (tier === 'off') {
          return {
            ...group,
            default_tier: tier,
            count: 0,
            items: [],
          }
        }

        const filtered = group.items.filter((item) => {
          const itemKey =
            typeof item.lab_item_key === 'string'
              ? item.lab_item_key
              : buildContactLabItemKey(group.key, item)
          const override = itemOverrides[itemKey]
          if (override?.include === false) return false
          if (rules.includeIndirect === false && group.directness === 'indirect') return false
          if (
            rules.includeLowSignalOneOffEmails === false &&
            group.key === 'one_off_emails' &&
            String(item.waiting_on || 'none') === 'none'
          ) {
            return false
          }
          if (
            typeof rules.minSignalStrength === 'number' &&
            Number(item.signal_strength || 0) < rules.minSignalStrength
          ) {
            return false
          }
          if (!withinRecency(timeForItem(item))) return false
          return true
        })

        return {
          ...group,
          default_tier: tier,
          count: filtered.length,
          items: capItems(group.key, filtered),
        }
      })
      .filter(Boolean)

    return {
      ...base,
      groups,
    }
  }

  private async buildInventoryFromInputs(
    tenantId: string,
    contactId: string,
    inputs: NonNullable<
      Awaited<ReturnType<KnowledgeGenerationService['getContactKnowledgeInputsForLab']>>
    >,
    defaultTiers: Partial<Record<ContactSourceGroupKey, ContactSourceGroupTier>>
  ) {
    const groups: KnowledgeLabInventoryGroup[] = [
      {
        key: 'direct_contact_identity',
        ...GROUP_META.direct_contact_identity,
        count: 1,
        default_tier: defaultTiers.direct_contact_identity || 'primary',
        items: [
          attachLabMetadata(
            'direct_contact_identity',
            {
              name: inputs.displayName,
              primary_email: inputs.primaryEmail,
              known_emails: inputs.knownEmails,
              language: inputs.contact.preferred_language || null,
              crm_role: inputs.contact.contacts?.role || null,
            },
            {
              signalStrength: 95,
              reasonIncluded: 'Canonical contact identity is always available as direct evidence.',
            }
          ),
        ],
      },
      {
        key: 'confirmed_company_links',
        ...GROUP_META.confirmed_company_links,
        count: inputs.companies.length,
        default_tier: defaultTiers.confirmed_company_links || 'primary',
        items: inputs.companies.map((row) =>
          attachLabMetadata(
            'confirmed_company_links',
            {
              company_id: row.company_id,
              company_name: row.company_name,
              role_title: row.role_title,
            },
            {
              signalStrength: 90,
              reasonIncluded: 'Explicit contact-company relation in CRM.',
            }
          )
        ),
      },
      {
        key: 'inferred_affiliation_hints',
        ...GROUP_META.inferred_affiliation_hints,
        count: inputs.highConfidenceAffiliations.length + inputs.inferredCompanyNames.length,
        default_tier: defaultTiers.inferred_affiliation_hints || 'supporting',
        items: [
          ...inputs.highConfidenceAffiliations.map((name) =>
            attachLabMetadata(
              'inferred_affiliation_hints',
              { id: `high:${name}`, name, strength: 'high' },
              {
                signalStrength: 72,
                reasonIncluded:
                  'Repeated communication context plus business-domain evidence suggests affiliation.',
              }
            )
          ),
          ...inputs.inferredCompanyNames
            .filter((name) => !inputs.highConfidenceAffiliations.includes(name))
            .map((name) =>
              attachLabMetadata(
                'inferred_affiliation_hints',
                { id: `inferred:${name}`, name, strength: 'inferred' },
                {
                  signalStrength: 48,
                  reasonIncluded: 'Repeated indirect organization context, not yet confirmed.',
                  riskFlags: ['inferred_only'],
                }
              )
            ),
        ],
      },
      {
        key: 'direct_multi_message_threads',
        ...GROUP_META.direct_multi_message_threads,
        count: inputs.topThreads.length,
        default_tier: defaultTiers.direct_multi_message_threads || 'primary',
        items: inputs.topThreads.map((row) =>
          attachLabMetadata(
            'direct_multi_message_threads',
            {
              id: row.id,
              title: row.subject_canonical,
              message_count: row.message_count,
              waiting_on: row.waiting_on,
              thread_state: row.thread_state,
              ai_summary: row.ai_summary,
            },
            {
              signalStrength: Math.min(95, 45 + Number(row.message_count || 0) * 5),
              reasonIncluded: 'Direct multi-message conversation involving the selected contact.',
            }
          )
        ),
      },
      {
        key: 'one_off_emails',
        ...GROUP_META.one_off_emails,
        count: inputs.oneOffThreads.length,
        default_tier: defaultTiers.one_off_emails || 'supporting',
        items: inputs.oneOffThreads.map((row) =>
          attachLabMetadata(
            'one_off_emails',
            {
              id: row.id,
              title: row.subject_canonical,
              message_count: row.message_count,
              waiting_on: row.waiting_on,
            },
            {
              signalStrength: row.waiting_on && row.waiting_on !== 'none' ? 74 : 42,
              reasonIncluded:
                row.waiting_on && row.waiting_on !== 'none'
                  ? 'Single-message exchange with an open loop; may be high-signal despite being one-off.'
                  : 'Single-message exchange involving the selected contact.',
            }
          )
        ),
      },
      {
        key: 'direct_workstreams',
        ...GROUP_META.direct_workstreams,
        count: inputs.topWorkstreams.length,
        default_tier: defaultTiers.direct_workstreams || 'primary',
        items: inputs.topWorkstreams.map((row) =>
          attachLabMetadata(
            'direct_workstreams',
            {
              id: row.id,
              title: row.title,
              purpose_label: row.purpose_label,
              business_stage: row.business_stage,
              active_state: row.active_state,
              waiting_on: row.waiting_on,
              thread_count: row.thread_count,
            },
            {
              signalStrength: Math.min(95, 50 + Number(row.thread_count || 0) * 4),
              reasonIncluded:
                'Derived workstream directly linked through this contact’s communication.',
            }
          )
        ),
      },
      {
        key: 'direct_recent_interactions',
        ...GROUP_META.direct_recent_interactions,
        count: inputs.recentInteractions.length,
        default_tier: defaultTiers.direct_recent_interactions || 'supporting',
        items: inputs.recentInteractions.map((row) =>
          attachLabMetadata(
            'direct_recent_interactions',
            {
              id: row.id,
              subject: row.subject,
              direction: row.direction,
              timestamp: row.timestamp,
              snippet: row.snippet,
            },
            {
              signalStrength: 80,
              reasonIncluded: 'Recent direct email interaction involving this contact.',
            }
          )
        ),
      },
      {
        key: 'cohorts',
        ...GROUP_META.cohorts,
        count: inputs.topCohorts.length,
        default_tier: defaultTiers.cohorts || 'weak',
        items: inputs.topCohorts.map((row) =>
          attachLabMetadata(
            'cohorts',
            {
              id: row.id,
              cohort_type: row.cohort_type,
              dominant_topics: row.dominant_topics,
              thread_count: row.thread_count,
              message_count: row.message_count,
            },
            {
              signalStrength: 38,
              reasonIncluded: 'Indirect shared communication cluster containing this contact.',
              riskFlags: ['indirect_cluster'],
            }
          )
        ),
      },
      {
        key: 'graph_edges',
        ...GROUP_META.graph_edges,
        count: inputs.topGraphEdges.length,
        default_tier: defaultTiers.graph_edges || 'weak',
        items: inputs.topGraphEdges.map((row) =>
          attachLabMetadata(
            'graph_edges',
            {
              node_type: row.node_type,
              node_id: row.node_id,
              label: row.label,
              related_contact_name: row.related_contact_name,
              related_company_name: row.related_company_name,
              relationship_strength_score: row.relationship_strength_score,
              thread_count: row.thread_count,
              message_count: row.message_count,
            },
            {
              signalStrength: Math.max(
                25,
                Math.min(70, Number(row.relationship_strength_score || 0))
              ),
              reasonIncluded: 'Graph connection derived from repeated communication patterns.',
              riskFlags: ['graph_inference'],
            }
          )
        ),
      },
      {
        key: 'linked_tasks',
        ...GROUP_META.linked_tasks,
        count: inputs.tasks.length,
        default_tier: defaultTiers.linked_tasks || 'supporting',
        items: inputs.tasks.map((row) =>
          attachLabMetadata('linked_tasks', row as Record<string, unknown>, {
            signalStrength: 78,
            reasonIncluded: 'Explicit task linked to this contact.',
          })
        ),
      },
      {
        key: 'linked_notes',
        ...GROUP_META.linked_notes,
        count: inputs.notes.length,
        default_tier: defaultTiers.linked_notes || 'supporting',
        items: inputs.notes.map((row) =>
          attachLabMetadata('linked_notes', row as Record<string, unknown>, {
            signalStrength: 68,
            reasonIncluded: 'Explicit note linked to this contact.',
          })
        ),
      },
      {
        key: 'linked_calendar_events',
        ...GROUP_META.linked_calendar_events,
        count: inputs.calendarEvents.length,
        default_tier: defaultTiers.linked_calendar_events || 'supporting',
        items: inputs.calendarEvents.map((row) =>
          attachLabMetadata('linked_calendar_events', row as Record<string, unknown>, {
            signalStrength: 82,
            reasonIncluded: 'Calendar evidence directly matched to the contact.',
          })
        ),
      },
    ]

    const currentRecords = await getKnowledgeRecordService(this.db).getCurrentByEntity(
      tenantId,
      'contact',
      contactId
    )

    return {
      contact: {
        id: inputs.contact.id,
        label: inputs.displayName,
        primary_email: inputs.primaryEmail,
        known_emails: inputs.knownEmails,
        company_names: inputs.companyNames,
        inferred_company_names: inputs.inferredCompanyNames,
        high_confidence_affiliations: inputs.highConfidenceAffiliations,
      },
      communication_stats: inputs.communicationStats,
      groups,
      current_records: currentRecords,
    }
  }

  async previewContactSources(
    tenantId: string,
    contactId: string,
    sourceConfig?: ContactSourceConfig | null
  ) {
    const liveInventory = await this.getContactSourceInventory(tenantId, contactId)
    if (!liveInventory) return null
    const simulatedInventory = await this.getContactSourceInventory(
      tenantId,
      contactId,
      sourceConfig
    )
    const liveGraph = await this.getContactSourceGraph(tenantId, contactId)
    const simulatedGraph = await this.getContactSourceGraph(tenantId, contactId, sourceConfig)
    return {
      live_inventory: liveInventory,
      simulated_inventory: simulatedInventory,
      live_graph: liveGraph,
      simulated_graph: simulatedGraph,
      effective_source_config:
        sourceConfig || getKnowledgeGenerationService().getDefaultContactSourceConfig(),
    }
  }

  async previewContact(
    tenantId: string,
    contactId: string,
    userId: string | null,
    recipeConfig: ContactRecipeConfig,
    sourceMode: 'live' | 'simulated' = 'live',
    sourceConfig?: ContactSourceConfig | null
  ) {
    const generation = getKnowledgeGenerationService()
    const effectiveSimulatedSourceConfig =
      sourceMode === 'simulated' ? sourceConfig || generation.getDefaultContactSourceConfig() : null
    const effectiveRecipeConfig: ContactRecipeConfig =
      sourceMode === 'simulated'
        ? { ...recipeConfig, sourceConfig: effectiveSimulatedSourceConfig || undefined }
        : recipeConfig
    const inventory =
      sourceMode === 'simulated'
        ? await this.getContactSourceInventory(tenantId, contactId, effectiveSimulatedSourceConfig)
        : await this.getContactSourceInventory(tenantId, contactId)
    if (!inventory) return null
    const preview = await generation.previewContactKnowledgeVariant({
      tenantId,
      contactId,
      userId,
      variant: recipeConfig.recipeType,
      recipeConfig: effectiveRecipeConfig,
      promptOverride: recipeConfig.promptOverride || undefined,
    })
    if (!preview) return null

    const sections = {
      runtime_time_context: {
        included: true,
        items: preview.context.metadata?.runtime_time_context
          ? [preview.context.metadata.runtime_time_context as Record<string, unknown>]
          : [],
      },
      source_time_context: {
        included: true,
        items: preview.context.metadata?.source_time_context
          ? [preview.context.metadata.source_time_context as Record<string, unknown>]
          : [],
      },
      confirmed_identity: {
        included: true,
        items: [inventory.contact],
      },
      confirmed_company_links: {
        included: (recipeConfig.sourceGroups?.confirmed_company_links || 'primary') !== 'off',
        items:
          inventory.groups.find((group) => group.key === 'confirmed_company_links')?.items || [],
      },
      inferred_affiliations: {
        included: (recipeConfig.sourceGroups?.inferred_affiliation_hints || 'supporting') !== 'off',
        items:
          inventory.groups.find((group) => group.key === 'inferred_affiliation_hints')?.items || [],
      },
      direct_threads: {
        included: (recipeConfig.sourceGroups?.direct_multi_message_threads || 'primary') !== 'off',
        items:
          inventory.groups.find((group) => group.key === 'direct_multi_message_threads')?.items ||
          [],
      },
      one_off_emails: {
        included: (recipeConfig.sourceGroups?.one_off_emails || 'off') !== 'off',
        items: inventory.groups.find((group) => group.key === 'one_off_emails')?.items || [],
      },
      direct_workstreams: {
        included: (recipeConfig.sourceGroups?.direct_workstreams || 'primary') !== 'off',
        items: inventory.groups.find((group) => group.key === 'direct_workstreams')?.items || [],
      },
      direct_recent_interactions: {
        included:
          (recipeConfig.sourceGroups?.direct_recent_interactions ||
            (recipeConfig.recipeType === 'latest_status' ? 'primary' : 'supporting')) !== 'off',
        items:
          inventory.groups.find((group) => group.key === 'direct_recent_interactions')?.items || [],
      },
      cohorts: {
        included: (recipeConfig.sourceGroups?.cohorts || 'weak') !== 'off',
        items: inventory.groups.find((group) => group.key === 'cohorts')?.items || [],
      },
      graph_edges: {
        included: (recipeConfig.sourceGroups?.graph_edges || 'weak') !== 'off',
        items: inventory.groups.find((group) => group.key === 'graph_edges')?.items || [],
      },
      linked_tasks: {
        included:
          (recipeConfig.sourceGroups?.linked_tasks ||
            (recipeConfig.recipeType === 'latest_status' ? 'primary' : 'supporting')) !== 'off',
        items: inventory.groups.find((group) => group.key === 'linked_tasks')?.items || [],
      },
      linked_notes: {
        included: (recipeConfig.sourceGroups?.linked_notes || 'supporting') !== 'off',
        items: inventory.groups.find((group) => group.key === 'linked_notes')?.items || [],
      },
      linked_calendar_events: {
        included:
          (recipeConfig.sourceGroups?.linked_calendar_events ||
            (recipeConfig.recipeType === 'latest_status' ? 'primary' : 'supporting')) !== 'off',
        items:
          inventory.groups.find((group) => group.key === 'linked_calendar_events')?.items || [],
      },
    }

    const attribution = inventory.groups.map((group) => ({
      key: group.key,
      title: group.title,
      directness: group.directness,
      tier: recipeConfig.sourceGroups?.[group.key] || group.default_tier,
      count: group.count,
    }))

    return {
      inventory,
      preview,
      prompt_input_sections: sections,
      attribution,
      source_mode: sourceMode,
    }
  }

  async getContactGraph(
    tenantId: string,
    contactId: string,
    variant: ContactKnowledgeVariant
  ): Promise<{ nodes: KnowledgeLabGraphNode[]; edges: KnowledgeLabGraphEdge[] } | null> {
    const inventory = await this.getContactInventory(tenantId, contactId, variant)
    if (!inventory) return null
    return this.buildGraphFromInventory(inventory)
  }

  async getContactSourceGraph(
    tenantId: string,
    contactId: string,
    sourceConfig?: ContactSourceConfig | null
  ): Promise<{ nodes: KnowledgeLabGraphNode[]; edges: KnowledgeLabGraphEdge[] } | null> {
    const inventory = await this.getContactSourceInventory(tenantId, contactId, sourceConfig)
    if (!inventory) return null
    return this.buildGraphFromInventory(inventory)
  }

  private buildGraphFromInventory(
    inventory: NonNullable<Awaited<ReturnType<KnowledgeLabService['getContactInventory']>>>
  ): { nodes: KnowledgeLabGraphNode[]; edges: KnowledgeLabGraphEdge[] } {
    const rootNodeId = `contact:${inventory.contact.id}`
    const nodes: KnowledgeLabGraphNode[] = [
      {
        id: rootNodeId,
        node_type: 'contact',
        label: inventory.contact.label,
        subtitle: inventory.contact.primary_email,
        directness: 'direct',
        signal_band: 'high',
        signal_strength: 100,
        why_included: 'Selected contact.',
      },
    ]
    const edges: KnowledgeLabGraphEdge[] = []

    const pushNode = (
      id: string,
      nodeType: string,
      label: string,
      subtitle: string | null,
      directness: 'direct' | 'supporting' | 'indirect',
      signalStrength: number,
      whyIncluded: string
    ) => {
      if (nodes.some((node) => node.id === id)) return
      nodes.push({
        id,
        node_type: nodeType,
        label,
        subtitle,
        directness,
        signal_band: classifySignal(signalStrength),
        signal_strength: signalStrength,
        why_included: whyIncluded,
      })
    }

    for (const group of inventory.groups) {
      for (const rawItem of group.items) {
        const item = rawItem as Record<string, any>
        const key = String(item.lab_item_key || buildContactLabItemKey(group.key, item))
        const signalStrength = Number(item.signal_strength || 40)
        if (group.key === 'confirmed_company_links') {
          const nodeId = `company:${item.company_id}`
          pushNode(
            nodeId,
            'company',
            item.company_name || 'Company',
            item.role_title || null,
            'direct',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'confirmed_company_link',
            directness: 'direct',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (group.key === 'direct_multi_message_threads' || group.key === 'one_off_emails') {
          const nodeId = `thread:${item.id || key}`
          pushNode(
            nodeId,
            'email_thread',
            item.title || 'Untitled thread',
            item.thread_state || null,
            'direct',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: group.key === 'one_off_emails' ? 'one_off_thread' : 'direct_thread',
            directness: 'direct',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (group.key === 'direct_workstreams') {
          const nodeId = `workstream:${item.id || key}`
          pushNode(
            nodeId,
            'workstream',
            item.title || item.purpose_label || 'Workstream',
            item.business_stage || null,
            'direct',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'direct_workstream',
            directness: 'direct',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (group.key === 'cohorts') {
          const nodeId = `cohort:${item.id || key}`
          pushNode(
            nodeId,
            'cohort',
            item.cohort_type || 'Cohort',
            Array.isArray(item.dominant_topics)
              ? item.dominant_topics.slice(0, 2).join(' · ')
              : null,
            'indirect',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'cohort_membership',
            directness: 'indirect',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (group.key === 'graph_edges') {
          const nodeId = `${item.node_type || 'node'}:${item.node_id || key}`
          pushNode(
            nodeId,
            String(item.node_type || 'node'),
            item.related_contact_name || item.related_company_name || item.label || 'Graph node',
            item.label || null,
            'indirect',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'graph_edge',
            directness: 'indirect',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (
          group.key === 'linked_tasks' ||
          group.key === 'linked_notes' ||
          group.key === 'linked_calendar_events'
        ) {
          const nodeType =
            group.key === 'linked_tasks'
              ? 'task'
              : group.key === 'linked_notes'
                ? 'note'
                : 'calendar_event'
          const nodeId = `${nodeType}:${item.id || key}`
          pushNode(
            nodeId,
            nodeType,
            item.title || `Linked ${nodeType}`,
            null,
            'direct',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: nodeType,
            directness: 'direct',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        } else if (group.key === 'direct_recent_interactions') {
          const nodeId = `email_message:${item.id || key}`
          pushNode(
            nodeId,
            'email_message',
            item.subject || 'Interaction',
            item.direction || null,
            'direct',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'direct_interaction',
            directness: 'direct',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: item.timestamp ? String(item.timestamp) : null,
          })
        } else if (group.key === 'inferred_affiliation_hints') {
          const nodeId = `org_hint:${key}`
          pushNode(
            nodeId,
            'org_hint',
            item.name || 'Inferred affiliation',
            item.strength || null,
            'supporting',
            signalStrength,
            String(item.reason_included || group.description)
          )
          edges.push({
            id: `${rootNodeId}->${nodeId}`,
            source: rootNodeId,
            target: nodeId,
            edge_type: 'inferred_affiliation',
            directness: 'supporting',
            signal_strength: signalStrength,
            why_included: String(item.reason_included || group.description),
            time_window: null,
          })
        }
      }
    }

    return { nodes, edges }
  }

  async listRecipes(
    tenantId: string,
    entityType: string,
    recipeType: string,
    userId: string | null
  ) {
    return this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('entity_type', '=', entityType)
      .where('recipe_type', '=', recipeType)
      .where('archived_at', 'is', null)
      .where((eb) =>
        eb.or([eb('is_personal', '=', false), ...(userId ? [eb('user_id', '=', userId)] : [])])
      )
      .orderBy('is_active_default', 'desc')
      .orderBy('updated_at', 'desc')
      .execute()
  }

  async listSourceRecipes(tenantId: string, entityType: string, userId: string | null) {
    return this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('entity_type', '=', entityType)
      .where('archived_at', 'is', null)
      .where((eb) =>
        eb.or([eb('is_personal', '=', false), ...(userId ? [eb('user_id', '=', userId)] : [])])
      )
      .orderBy('is_active_default', 'desc')
      .orderBy('updated_at', 'desc')
      .execute()
  }

  async createSourceRecipe(input: {
    tenantId: string
    userId: string | null
    entityType: string
    name: string
    description?: string | null
    isPersonal?: boolean
    sourceGroups: Record<string, unknown>
    contextCaps: Record<string, unknown>
    itemOverrides?: Record<string, unknown>
    rules?: Record<string, unknown>
    notes?: string | null
  }) {
    const id = randomUUID()
    const now = new Date()
    await this.db
      .insertInto('knowledge_source_recipe')
      .values({
        id,
        tenant_id: input.tenantId,
        user_id: input.userId,
        entity_type: input.entityType,
        name: input.name,
        description: input.description || null,
        is_personal: input.isPersonal ?? true,
        is_active_default: false,
        source_groups_json: JSON.stringify(input.sourceGroups || {}),
        context_caps_json: JSON.stringify(input.contextCaps || {}),
        item_overrides_json: JSON.stringify(input.itemOverrides || {}),
        rules_json: JSON.stringify(input.rules || {}),
        notes: input.notes || null,
        created_at: now,
        updated_at: now,
        archived_at: null,
      })
      .execute()

    return this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async updateSourceRecipe(
    tenantId: string,
    id: string,
    userId: string | null,
    patch: Partial<{
      name: string
      description: string | null
      sourceGroups: Record<string, unknown>
      contextCaps: Record<string, unknown>
      itemOverrides: Record<string, unknown>
      rules: Record<string, unknown>
      notes: string | null
    }>
  ) {
    const existing = await this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!existing) return null
    if (existing.is_personal && userId && existing.user_id !== userId) return null

    const updatePayload: Record<string, unknown> = { updated_at: new Date() }
    if (patch.name !== undefined) updatePayload.name = patch.name
    if (patch.description !== undefined) updatePayload.description = patch.description
    if (patch.sourceGroups !== undefined)
      updatePayload.source_groups_json = JSON.stringify(patch.sourceGroups)
    if (patch.contextCaps !== undefined)
      updatePayload.context_caps_json = JSON.stringify(patch.contextCaps)
    if (patch.itemOverrides !== undefined)
      updatePayload.item_overrides_json = JSON.stringify(patch.itemOverrides)
    if (patch.rules !== undefined) updatePayload.rules_json = JSON.stringify(patch.rules)
    if (patch.notes !== undefined) updatePayload.notes = patch.notes
    await this.db
      .updateTable('knowledge_source_recipe')
      .set(updatePayload as any)
      .where('id', '=', id)
      .execute()
    return this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async promoteSourceRecipe(tenantId: string, id: string) {
    const recipe = await this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!recipe) return null
    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('knowledge_source_recipe')
        .set({ is_active_default: false, updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('entity_type', '=', recipe.entity_type)
        .where('is_active_default', '=', true)
        .execute()
      await trx
        .updateTable('knowledge_source_recipe')
        .set({ is_active_default: true, is_personal: false, updated_at: new Date() })
        .where('id', '=', id)
        .execute()
    })
    return this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async archiveSourceRecipe(tenantId: string, id: string, userId: string | null) {
    const existing = await this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!existing) return null
    if (existing.is_personal && userId && existing.user_id !== userId) return null
    await this.db
      .updateTable('knowledge_source_recipe')
      .set({ archived_at: new Date(), is_active_default: false, updated_at: new Date() })
      .where('id', '=', id)
      .execute()
    return this.db
      .selectFrom('knowledge_source_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async createRecipe(input: {
    tenantId: string
    userId: string | null
    entityType: string
    recipeType: string
    name: string
    description?: string | null
    isPersonal?: boolean
    basePromptVersion: string
    customPrompt?: string | null
    selectedModel?: string | null
    sourceGroups: Record<string, unknown>
    contextCaps: Record<string, unknown>
    itemOverrides?: Record<string, unknown>
    notes?: string | null
  }) {
    const now = new Date()
    const id = randomUUID()
    await this.db
      .insertInto('knowledge_recipe')
      .values({
        id,
        tenant_id: input.tenantId,
        user_id: input.userId,
        entity_type: input.entityType,
        recipe_type: input.recipeType,
        name: input.name,
        description: input.description || null,
        is_personal: input.isPersonal ?? true,
        is_active_default: false,
        base_prompt_version: input.basePromptVersion,
        custom_prompt: input.customPrompt || null,
        selected_model: input.selectedModel || null,
        source_groups_json: JSON.stringify(input.sourceGroups || {}),
        context_caps_json: JSON.stringify(input.contextCaps || {}),
        item_overrides_json: JSON.stringify((input as any).itemOverrides || {}),
        notes: input.notes || null,
        created_at: now,
        updated_at: now,
        archived_at: null,
      })
      .execute()

    return this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async updateRecipe(
    tenantId: string,
    id: string,
    userId: string | null,
    patch: Partial<{
      name: string
      description: string | null
      basePromptVersion: string
      customPrompt: string | null
      selectedModel: string | null
      sourceGroups: Record<string, unknown>
      contextCaps: Record<string, unknown>
      itemOverrides: Record<string, unknown>
      notes: string | null
    }>
  ) {
    const existing = await this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!existing) return null
    if (existing.is_personal && userId && existing.user_id !== userId) return null

    const updatePayload: Record<string, unknown> = { updated_at: new Date() }
    if (patch.name !== undefined) updatePayload.name = patch.name
    if (patch.description !== undefined) updatePayload.description = patch.description
    if (patch.basePromptVersion !== undefined)
      updatePayload.base_prompt_version = patch.basePromptVersion
    if (patch.customPrompt !== undefined) updatePayload.custom_prompt = patch.customPrompt
    if (patch.selectedModel !== undefined) updatePayload.selected_model = patch.selectedModel
    if (patch.sourceGroups !== undefined)
      updatePayload.source_groups_json = JSON.stringify(patch.sourceGroups)
    if (patch.contextCaps !== undefined)
      updatePayload.context_caps_json = JSON.stringify(patch.contextCaps)
    if ((patch as any).itemOverrides !== undefined)
      updatePayload.item_overrides_json = JSON.stringify((patch as any).itemOverrides)
    if (patch.notes !== undefined) updatePayload.notes = patch.notes

    await this.db
      .updateTable('knowledge_recipe')
      .set(updatePayload as any)
      .where('id', '=', id)
      .execute()
    return this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async promoteRecipe(tenantId: string, id: string) {
    const recipe = await this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!recipe) return null

    await this.db.transaction().execute(async (trx) => {
      await trx
        .updateTable('knowledge_recipe')
        .set({ is_active_default: false, updated_at: new Date() })
        .where('tenant_id', '=', tenantId)
        .where('entity_type', '=', recipe.entity_type)
        .where('recipe_type', '=', recipe.recipe_type)
        .where('is_active_default', '=', true)
        .execute()
      await trx
        .updateTable('knowledge_recipe')
        .set({ is_active_default: true, is_personal: false, updated_at: new Date() })
        .where('id', '=', id)
        .execute()
    })

    return this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }

  async archiveRecipe(tenantId: string, id: string, userId: string | null) {
    const existing = await this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('tenant_id', '=', tenantId)
      .where('id', '=', id)
      .where('archived_at', 'is', null)
      .executeTakeFirst()
    if (!existing) return null
    if (existing.is_personal && userId && existing.user_id !== userId) return null

    await this.db
      .updateTable('knowledge_recipe')
      .set({ archived_at: new Date(), is_active_default: false, updated_at: new Date() })
      .where('id', '=', id)
      .execute()

    return this.db
      .selectFrom('knowledge_recipe')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  }
}

let knowledgeLabServiceInstance: KnowledgeLabService | null = null

export function getKnowledgeLabService(db?: Kysely<Database>) {
  if (!knowledgeLabServiceInstance) {
    knowledgeLabServiceInstance = new KnowledgeLabService(db)
  }
  return knowledgeLabServiceInstance
}
