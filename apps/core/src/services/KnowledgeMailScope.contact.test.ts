import { Kysely, PostgresAdapter, PostgresIntrospector, PostgresQueryCompiler } from 'kysely'
import type { CompiledQuery, DatabaseConnection, Driver, QueryResult } from 'kysely'
import { describe, expect, it, vi } from 'vitest'

import type { Database } from '../config/database'
import { KnowledgeGenerationService } from './KnowledgeGenerationService'
import {
  CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY,
  CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY,
} from './KnowledgeMailScope'

/**
 * Issue 1294, contact rollups: `contact_rollup` and `contact_latest_status` are tenant-wide records,
 * and the communication intelligence behind them is one user's mail. A contact record may carry the
 * last email contact date, the counts and the direction mix, and nothing a mail said: no subject,
 * snippet, body, AI summary, workstream title, cohort topic or correspondent. New records carry the
 * aggregates-only marker; readers deny contact records without it.
 */

const SECRET = {
  subject: 'SECRET-SUBJECT merger terms',
  snippet: 'SECRET-SNIPPET the price is 4.2M',
  aiSummary: 'SECRET-SUMMARY board wants to sell',
  workstream: 'SECRET-WORKSTREAM Project Falcon',
  purpose: 'SECRET-PURPOSE acquisition',
  topic: 'SECRET-TOPIC layoffs',
  correspondent: 'SECRET-CORRESPONDENT Jane Rival',
  company: 'SECRET-COMPANY Rival GmbH',
}

const { communicationIntelligence } = vi.hoisted(() => ({
  communicationIntelligence: vi.fn(),
}))

vi.mock('./PersonService', () => ({
  contactService: { getContactCommunicationIntelligence: communicationIntelligence },
}))
vi.mock('./KnowledgeEmbeddingService', () => ({
  getKnowledgeEmbeddingService: () => ({ generateAndStoreForRecord: vi.fn() }),
}))

const TENANT_ID = '10000000-0000-4000-8000-000000000001'
const CONTACT_ID = '40000000-0000-4000-8000-000000000004'

class RecordingDriver implements Driver {
  readonly executed: CompiledQuery[] = []
  constructor(private readonly respond: (query: CompiledQuery) => unknown[] = () => []) {}

  async init(): Promise<void> {}
  async destroy(): Promise<void> {}
  async beginTransaction(): Promise<void> {}
  async commitTransaction(): Promise<void> {}
  async rollbackTransaction(): Promise<void> {}
  async releaseConnection(): Promise<void> {}

  async acquireConnection(): Promise<DatabaseConnection> {
    return {
      executeQuery: async <R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> => {
        this.executed.push(compiledQuery)
        const rows = this.respond(compiledQuery) as R[]
        return { rows, numAffectedRows: BigInt(rows.length) }
      },
      // eslint-disable-next-line require-yield
      streamQuery: async function* () {
        throw new Error('streamQuery is not used by contact knowledge')
      },
    }
  }
}

function fakeDb(respond?: (query: CompiledQuery) => unknown[]) {
  const driver = new RecordingDriver(respond)
  return new Kysely<Database>({
    dialect: {
      createAdapter: () => new PostgresAdapter(),
      createDriver: () => driver,
      createIntrospector: (instance) => new PostgresIntrospector(instance),
      createQueryCompiler: () => new PostgresQueryCompiler(),
    },
  })
}

function richCommunication() {
  return {
    contact: {
      id: CONTACT_ID,
      display_name: 'Anna Client',
      preferred_language: 'de',
      emails: ['anna@client.example'],
    },
    filters: { selected_emails: ['anna@client.example'], date_from: null, date_to: null },
    stats: {
      emails_from_contact: 7,
      emails_to_contact: 5,
      conversation_threads: 3,
      one_off_threads: 2,
      workstreams: 1,
      cohorts: 1,
      graph_edges: 1,
      all_threads: 5,
      internal_mail_label: SECRET.snippet,
    },
    recent_interactions: [
      {
        id: 'message-1',
        thread_id: 'thread-1',
        subject: SECRET.subject,
        snippet: SECRET.snippet,
        direction: 'inbound',
        from_email_norm: 'anna@client.example',
        from_name: 'Anna Client',
        timestamp: '2026-09-20T08:00:00.000Z',
        thread_kind: 'multi_message',
        thread_subject: SECRET.subject,
        is_direct_from_contact: true,
      },
    ],
    threads: [
      {
        id: 'thread-1',
        subject_canonical: SECRET.subject,
        ai_summary: SECRET.aiSummary,
        thread_kind: 'multi_message',
        waiting_on: 'us',
        message_count: 4,
        first_message_at: '2026-09-01T08:00:00.000Z',
        last_message_at: '2026-09-22T09:30:00.000Z',
      },
    ],
    workstreams: [
      {
        id: 'workstream-1',
        title: SECRET.workstream,
        purpose_label: SECRET.purpose,
        business_stage: 'negotiation',
        active_state: 'active',
        waiting_on: 'us',
        thread_count: 3,
      },
    ],
    cohorts: [
      {
        id: 'cohort-1',
        cohort_type: 'deal',
        dominant_topics: [SECRET.topic],
        thread_count: 2,
        message_count: 6,
      },
    ],
    graph_edges: [
      {
        id: 'edge-1',
        node_type: 'contact',
        node_id: 'contact-2',
        label: SECRET.correspondent,
        related_contact_id: 'contact-2',
        related_contact_name: SECRET.correspondent,
        related_company_id: 'company-2',
        related_company_name: SECRET.company,
        relationship_strength_score: 80,
        thread_count: 2,
        message_count: 5,
      },
    ],
  }
}

function contactDb() {
  return fakeDb((query) => {
    if (query.sql.includes('from "contact"')) {
      return [
        {
          id: CONTACT_ID,
          tenant_id: TENANT_ID,
          first_name: 'Anna',
          last_name: 'Client',
          contacts: { email: 'anna@client.example' },
          notes: 'CRM-NOTE prefers phone calls',
          preferred_language: 'de',
        },
      ]
    }
    if (query.sql.includes('from "task"')) {
      return [
        {
          id: 'task-1',
          title: 'TASK-TITLE send offer',
          description: null,
          status: 'open',
          priority: 'high',
          due_date: null,
          initiative_id: null,
          hat_id: 'hat-1',
          updated_at: new Date('2026-09-21T10:00:00.000Z'),
        },
      ]
    }
    return []
  })
}

type ContactInternals = {
  collectContactContextVariant(
    tenantId: string,
    contactId: string,
    variant: 'general' | 'latest_status'
  ): Promise<{
    recordType: string
    rawText: string
    links: Array<{ entityType: string }>
    evidence: Array<{ sourceEntityType: string }>
    metadata?: Record<string, unknown>
  } | null>
  getContactKnowledgeInputsForLab(
    tenantId: string,
    contactId: string
  ): Promise<{
    communication: { stats: Record<string, unknown> } | null
    communicationStats: Record<string, unknown> | null
  } | null>
}

function service() {
  return new KnowledgeGenerationService(contactDb(), {
    resolveRuntimeSettings: async () => null,
  } as never) as unknown as ContactInternals
}

function expectNoMailContent(value: unknown) {
  const text = JSON.stringify(value)
  for (const secret of Object.values(SECRET)) expect(text).not.toContain(secret)
}

describe('contact knowledge carries mail aggregates only', () => {
  it.each([
    ['general', 'contact_rollup'],
    ['latest_status', 'contact_latest_status'],
  ] as const)(
    '%s: no mail content, counts and last contact kept, marker set',
    async (variant, type) => {
      communicationIntelligence.mockResolvedValue(richCommunication())
      const context = await service().collectContactContextVariant(TENANT_ID, CONTACT_ID, variant)

      expect(context?.recordType).toBe(type)
      expectNoMailContent(context)
      // Mail objects are neither linked nor cited as evidence.
      expect(context?.links.map((link) => link.entityType)).not.toContain('email_thread')
      expect(context?.evidence.map((row) => row.sourceEntityType)).not.toContain('email_thread')
      expect(context?.metadata?.[CONTACT_MAIL_CONTENT_SCOPE_METADATA_KEY]).toBe(
        CONTACT_MAIL_CONTENT_SCOPE_AGGREGATES_ONLY
      )
      // The legitimate aggregates survive.
      expect(context?.rawText).toContain('emails from contact: 7')
      expect(context?.rawText).toContain('emails to contact: 5')
      expect(context?.rawText).toContain('conversation threads: 3')
      expect(context?.rawText).toContain('last email contact: 2026-09-22T09:30:00.000Z')
      // Negative pole: non-mail CRM content is untouched.
      expect(context?.rawText).toContain('TASK-TITLE send offer')
    }
  )

  it('the lab inputs carry no mail content either', async () => {
    communicationIntelligence.mockResolvedValue(richCommunication())
    const inputs = await service().getContactKnowledgeInputsForLab(TENANT_ID, CONTACT_ID)
    expectNoMailContent(inputs)
    expect(Object.keys(inputs?.communication?.stats || {}).sort()).toEqual(
      [
        'all_threads',
        'cohorts',
        'conversation_threads',
        'emails_from_contact',
        'emails_to_contact',
        'graph_edges',
        'last_email_contact_at',
        'one_off_threads',
        'workstreams',
      ].sort()
    )
    expect(Object.keys(inputs?.communicationStats || {}).sort()).toEqual(
      Object.keys(inputs?.communication?.stats || {}).sort()
    )
  })
})
