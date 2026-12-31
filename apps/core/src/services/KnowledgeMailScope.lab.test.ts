import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { beforeEach, describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import type { ContactSourceConfig } from './KnowledgeGenerationService'

const { generation } = vi.hoisted(() => ({
  generation: {
    getContactKnowledgeInputsForLab: vi.fn(),
    getDefaultContactRecipeConfig: vi.fn(),
    getDefaultContactSourceConfig: vi.fn(),
    previewContactKnowledgeVariant: vi.fn(),
  },
}))

vi.mock('./KnowledgeGenerationService', async (importOriginal) => ({
  ...(await importOriginal<Record<string, unknown>>()),
  getKnowledgeGenerationService: () => generation,
}))

import { KnowledgeLabService } from './KnowledgeLabService'

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const CONTACT_ID = '20000000-0000-4000-8000-000000000002'

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}
  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(query: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(query)
        return { rows: [], numAffectedRows: 0n }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('not used')
      },
    }
  }
}

function fakeDb() {
  const driver = new RecordingDriver()
  const db = new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
  return { db, driver }
}

function safeInputs() {
  return {
    contact: { id: CONTACT_ID, preferred_language: 'de', contacts: { role: 'Buyer' } },
    companies: [],
    communication: {
      stats: {
        emails_from_contact: 7,
        emails_to_contact: 5,
        conversation_threads: 3,
        one_off_threads: 2,
        all_threads: 5,
        workstreams: 1,
        cohorts: 1,
        graph_edges: 1,
        last_email_contact_at: '2026-09-22T09:30:00.000Z',
      },
      recent_interactions: [],
      threads: [],
      workstreams: [],
      cohorts: [],
      graph_edges: [],
    },
    tasks: [
      {
        id: 'task-1',
        title: 'Prepare offer',
        description: null,
        status: 'open',
        priority: 'high',
        due_date: null,
        initiative_id: null,
        hat_id: 'hat-1',
        updated_at: new Date('2026-09-21T10:00:00.000Z'),
      },
    ],
    notes: [],
    calendarEvents: [],
    displayName: 'Anna Client',
    primaryEmail: 'anna@client.example',
    knownEmails: ['anna@client.example'],
    topThreads: [],
    oneOffThreads: [],
    topWorkstreams: [],
    topCohorts: [],
    topGraphEdges: [],
    recentInteractions: [],
    communicationStats: {
      emails_from_contact: 7,
      emails_to_contact: 5,
      conversation_threads: 3,
      one_off_threads: 2,
      all_threads: 5,
      workstreams: 1,
      cohorts: 1,
      graph_edges: 1,
      last_email_contact_at: '2026-09-22T09:30:00.000Z',
    },
    companyNames: [],
    inferredCompanyNames: [],
    highConfidenceAffiliations: [],
    primaryCompanyName: null,
    recurringContexts: [],
    activeTopics: ['Prepare offer'],
    openLoopTopics: ['Prepare offer'],
  }
}

const defaultSourceConfig: ContactSourceConfig = {
  sourceGroups: {
    direct_contact_identity: 'primary',
    direct_multi_message_threads: 'primary',
    one_off_emails: 'supporting',
    direct_workstreams: 'primary',
    direct_recent_interactions: 'supporting',
    cohorts: 'weak',
    graph_edges: 'weak',
    linked_tasks: 'supporting',
  },
  contextCaps: {},
  itemOverrides: {},
  rules: {},
}

beforeEach(() => {
  vi.clearAllMocks()
  generation.getContactKnowledgeInputsForLab.mockResolvedValue(safeInputs())
  generation.getDefaultContactSourceConfig.mockReturnValue(defaultSourceConfig)
  generation.getDefaultContactRecipeConfig.mockReturnValue({
    recipeType: 'general',
    sourceGroups: defaultSourceConfig.sourceGroups,
  })
  generation.previewContactKnowledgeVariant.mockResolvedValue({
    context: {
      metadata: {},
      rawText: 'CRM identity and aggregate counts only',
    },
    artifact: { summaryShort: 'safe', summaryLong: 'safe' },
  })
})

describe('Knowledge Lab mail scope', () => {
  it('builds source inventory and graph only from the sanitized generation owner', async () => {
    const { db, driver } = fakeDb()
    const service = new KnowledgeLabService(db)

    const inventory = await service.getContactSourceInventory(TENANT_ID, CONTACT_ID)
    const graph = await service.getContactSourceGraph(TENANT_ID, CONTACT_ID)

    expect(generation.getContactKnowledgeInputsForLab).toHaveBeenCalled()
    for (const key of [
      'direct_multi_message_threads',
      'one_off_emails',
      'direct_workstreams',
      'direct_recent_interactions',
      'cohorts',
      'graph_edges',
    ]) {
      expect(inventory?.groups.find((group) => group.key === key)?.items).toEqual([])
    }
    expect(graph?.nodes.some((node) => node.node_type === 'email_message')).toBe(false)
    expect(graph?.nodes.some((node) => node.node_type === 'email_thread')).toBe(false)
    for (const query of driver.executed) {
      expect(query.sql).not.toContain('from "email_message"')
      expect(query.sql).not.toContain('from "email_thread"')
      expect(query.sql).not.toContain('from "communication_cohort"')
      expect(query.sql).not.toContain('from "communication_workstream"')
    }
  })

  it('recomputes simulated previews server-side without accepting a client snapshot', async () => {
    const { db } = fakeDb()
    const service = new KnowledgeLabService(db)
    const sourcePreview = await service.previewContactSources(TENANT_ID, CONTACT_ID, {
      ...defaultSourceConfig,
      sourceGroups: { direct_multi_message_threads: 'primary' },
    })
    const rollupPreview = await service.previewContact(
      TENANT_ID,
      CONTACT_ID,
      'user-1',
      { recipeType: 'general', sourceGroups: defaultSourceConfig.sourceGroups },
      'simulated',
      defaultSourceConfig
    )

    expect(JSON.stringify(sourcePreview)).not.toContain('simulated_inputs')
    expect(rollupPreview?.preview.context.rawText).toBe('CRM identity and aggregate counts only')
    expect(generation.previewContactKnowledgeVariant).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        contactId: CONTACT_ID,
        recipeConfig: expect.objectContaining({ sourceConfig: defaultSourceConfig }),
      })
    )
    expect(generation).not.toHaveProperty('previewContactKnowledgeVariantFromSnapshot')
  })
})
