import { judgeMemoryWrite, memoryWriteSourceKey } from '../atomic-units/MemoryWriteJudgment'
vi.mock('../atomic-units/MemoryWriteJudgment', async importOriginal => {
  const actual = await importOriginal<typeof import('../atomic-units/MemoryWriteJudgment')>()
  return { ...actual, judgeMemoryWrite: vi.fn(async (input: Parameters<typeof actual.judgeMemoryWrite>[0]) => ({ sourceKey: actual.memoryWriteSourceKey(input), withdraw: false, foreign: false, referent: 'neither' as const, skipped: [] })) }
})
import {readMemoryPassFallback} from '../chat/memory-pass/ChatMemoryPassFallback'
vi.mock('../chat/memory-pass/ChatMemoryPassFallback',()=>({readMemoryPassFallback:vi.fn().mockResolvedValue(null)}))
import { describe, expect, it, vi } from 'vitest'
import { createRecordingKysely } from '../../tests/recording-kysely'
import * as memoryPassAuthority from '../chat/memory-pass/ChatMemoryPassAuthority'
import { readChatMemoryPassFlags } from '../chat/memory-pass/ChatMemoryPassTrigger'
vi.mock('../chat/memory-pass/ChatMemoryPassTrigger',async importOriginal=>({...await importOriginal<typeof import('../chat/memory-pass/ChatMemoryPassTrigger')>(),readChatMemoryPassFlags:vi.fn().mockResolvedValue({enabled:false,dry_run:true,catalog_variant:false})}))

// Native-writer fixtures assume learning is enabled. Policy allow/deny has its own tests;
// these in-memory transaction doubles must not query tenant settings or open a database.
vi.mock('../../settings/semantic-memory/SemanticMemoryLearningPolicy', () => ({
  semanticMemoryLearningAllowed: async () => true,
}))

import {
  buildExtractorInput,
  chatStatementObjectLinkRole,
  chatStatementObjectTargets,
  ChatNoteCueInputChanged,
  GovernedChatAtomicUnitMaterializer,
  OpenAIChatAtomicUnitSemanticExtractor,
  CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT,
  createChatMaterializationLeaseKeeper,
  PreparedAtomicUnitChatMaterializationPipelineService,
  preparedAtomicUnitChatMaterializationInternals,
  readChatMemoryPassKnownMemory,
  resolveChatAtomicUnitSubject,
  type ChatAtomicUnitMaterializationSource,
  type ChatAtomicUnitSemanticExtractionResult,
  type ChatAtomicUnitSubjectResolverDependencies,
  type WorkingNoteMaterializationInput,
} from './PreparedAtomicUnitChatMaterializationPipelineService'
import { AtomicUnitFingerprintService, type EncryptedTenantFingerprintKey } from '../atomic-units/AtomicUnitFingerprintService'
import { getAtomicLabelDefinition } from '../atomic-units/AtomicLabelRegistry'
import { validateAtomicUnitCandidate } from '../atomic-units/AtomicUnitCandidateValidator'
import {
  AtomicUnitConflictError,
  AtomicUnitStore,
  TENANT_WORKSPACE_KEY,
  type AtomicUnitCandidateRecord,
  type AtomicUnitPersistenceAdapter,
  type AtomicUnitTransaction,
} from '../atomic-units/AtomicUnitStore'
import {
  AssertionMeaningSchema,
  ScopeRefSchema,
  evidenceRefAddress,
  objectRefAddress,
  type AtomicEvidenceRefV1,
} from '../atomic-units/AtomicUnitTypes'
import {
  CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION,
  CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION,
} from '../chat/ChatAtomicUnitMaterializationContract'
import {
  ChatAtomicUnitSemanticProposalBatchV1Schema,
  type ChatAtomicUnitSemanticProposalV1,
} from '../chat/ChatAtomicUnitShadowHookService'
import { ContactReadGatewayService } from '../retrieval/ContactReadGatewayService'

import { AtomicContextReadCapabilityHandler } from '../atomic-units/AtomicContextReadCapability'
import type { AtomicContextResponse } from '../atomic-units/AtomicContextService'
import { AtomicUnitRolloutService } from '../atomic-units/AtomicUnitRolloutService'
import { ChatNoteService } from '../atomic-units/ChatNoteService'
import * as replacementCue from '../atomic-units/KnowledgeReplacementCue'
import { chatMessageSourcePayload, ChatAtomicUnitSourceRegistrationService, hashCanonicalJson,
  KyselyChatAtomicUnitCanonicalSourceReader } from '../chat/ChatAtomicUnitSourceRegistrationService'

const { createCompletion } = vi.hoisted(() => ({ createCompletion: vi.fn() }))
vi.mock('openai', () => ({
  default: class {
    readonly chat = { completions: { create: async (...args: unknown[]) => {
      const response = await createCompletion(...args)
      return { ...response, choices: response.choices.map((choice: any) => {
        const content = choice.message?.content
        if (typeof content !== 'string') return choice
        try {
          const decoded = JSON.parse(content)
          if (!decoded.source_message_id || !Array.isArray(decoded.proposals)) return choice
          return { ...choice, message: { ...choice.message, content: JSON.stringify(v10FixtureEnvelope(decoded)) } }
        } catch { return choice }
      }) }
    } } }
  },
}))
vi.mock('../TenantProviderTransport', () => ({ createProtectedProviderFetch: () => vi.fn() }))

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const THREAD_ID = '22222222-2222-4222-8222-222222222222'
const USER_MESSAGE_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const TURN_ID = '55555555-5555-4555-8555-555555555555'
const RUN_ID = '66666666-6666-4666-8666-666666666666'
const FINAL_MESSAGE_ID = '77777777-7777-4777-8777-777777777777'
const OBJECT_REF_ID = '88888888-8888-4888-8888-888888888888'
const CANDIDATE_ID = '99999999-9999-4999-8999-999999999999'
const CURRENT_UNIT_ID = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
const HEAD_KEY_HASH = 'b'.repeat(64)
const SOURCE_HASH = 'a'.repeat(64)

/** Keep older scenario data readable while exercising the current provider wire contract. */
function v10FixtureEnvelope(input: any) {
  const { source_quote: quote, source_attribution: attribution, ...envelope } = input
  return { ...envelope, proposals: (input.proposals ?? []).map((entry: any, index: number) => {
    const { category: _category, summary, confidence: _confidence, ...proposal } = entry
    return { ...proposal, assertion_id: proposal.assertion_id ?? `a${index + 1}`,
      statement: proposal.statement ?? summary,
      source_quote: proposal.source_quote ?? quote,
      provenance: proposal.provenance ?? { speaker: attribution === undefined || attribution === 'user_explicit'
        ? 'owner' : 'third_party', form: 'summarized' } }
  }) }
}

function v10FixtureSchema() {
  return { safeParse: (input: unknown) => preparedAtomicUnitChatMaterializationInternals
    .extractorEnvelopeSchema.safeParse(v10FixtureEnvelope(input)) }
}

const authorityCandidate = {
  id: CANDIDATE_ID,
  tenantId: TENANT_ID,
  labelKey: 'chat.current_goal',
  labelSchemaVersion: 1,
  supportProposal: 'supported' as const,
  extractorKind: 'model' as const,
  inheritedPolicy: {
    extraction_confidence: { kind: 'model_self_assessment', value: 0.83 },
  } as Record<string, unknown>,
}

const registryResolution = { targetHeadKeyHash: HEAD_KEY_HASH }

type FakeRow = Record<string, unknown>

/**
 * Minimal Kysely stand-in for `readChatMaterializationSource`. It only has to answer the exact
 * chain the reader builds: selectFrom(...).selectAll()/select([...]).where(...).execute*().
 */
function fakeSourceDb(
  rows: {
    chat_turn?: FakeRow
    agent_session_run?: FakeRow
    chat_messages?: FakeRow[]
    object_ref?: FakeRow
  },
  metrics: () => Record<string, unknown> = () => claimedJob.metrics
) {
  const selectFrom = (table: string) => {
    const filters: Array<[string, unknown]> = []
    const chain: Record<string, unknown> = {
      selectAll: () => chain,
      select: () => chain,
      distinct: () => chain,
      innerJoin: (_joinedTable: string, build: (join: { onRef: () => unknown }) => unknown) => {
        const join = { onRef: () => join }
        build(join)
        return chain
      },
      forShare: () => chain,
      forUpdate: () => chain,
      forNoKeyUpdate: () => chain,
      orderBy: () => chain,
      limit: () => chain,
      where: (column: string, _operator: string, value: unknown) => {
        filters.push([column, value])
        return chain
      },
      executeTakeFirst: async () => {
        if (table === 'prepared_job') return { requirement_id: null, metrics_json: metrics() }
        if (table !== 'chat_messages') return (rows as Record<string, FakeRow | undefined>)[table]
        const id = filters.find(([column]) => column === 'id')?.[1]
        return (rows.chat_messages ?? []).find((message) => message.id === id)
      },
      execute: async () => (table === 'chat_messages' ? [...(rows.chat_messages ?? [])] : []),
    }
    return chain
  }
  const db = {
    selectFrom,
    transaction: () => ({
      setIsolationLevel: () => ({ execute: async (work: (trx: unknown) => unknown) => work(db) }),
    }),
  }
  return db as never
}

function fakeWorkingNoteSourceDb(overrides: {
  readonly turn?: Partial<FakeRow>
  readonly run?: Partial<FakeRow>
  readonly message?: Partial<FakeRow>
  readonly session?: Partial<FakeRow>
} = {}) {
  const rows: Record<string, FakeRow> = {
    chat_turn: {
      status: 'running',
      cancel_requested_at: null,
      thread_id: THREAD_ID,
      user_message_id: USER_MESSAGE_ID,
      requested_by_user_id: USER_ID,
      active_run_id: RUN_ID,
      ...overrides.turn,
    },
    chat_threads: {
      id: THREAD_ID,
      is_archived: false,
      visibility: 'private',
      owner_user_id: USER_ID,
    },
    agent_session_run: { id: RUN_ID, finished_at: null, ...overrides.run },
    chat_messages: {
      id: USER_MESSAGE_ID,
      role: 'user',
      content: 'Keep project answers concise.',
      created_at: new Date('2026-10-20T08:00:00.000Z'),
      ai_context_enabled: true,
      superseded_by_message_id: null,
      ...overrides.message,
    },
    user_roles: { role: 'user' },
    object_ref: {
      id: OBJECT_REF_ID,
      source_version: 1,
      source_hash: SOURCE_HASH,
      updated_at: new Date('2026-10-20T08:00:00.000Z'),
      no_ai_usage: false,
      deleted_at: null,
      privacy_flags: {},
      source_kind: 'user_created',
      visibility_scope: 'tenant',
    },
    session: {
      session_type: 'chat',
      source_entity_type: 'chat_thread',
      source_entity_id: THREAD_ID,
      ...overrides.session,
    },
  }
  const selectFrom = (table: string) => {
    const chain: Record<string, unknown> = {
      selectAll: () => chain,
      select: () => chain,
      where: () => chain,
      forUpdate: () => chain,
      forNoKeyUpdate: () => chain,
      innerJoin: (_joinedTable: string, build: (join: { onRef: () => unknown }) => unknown) => {
        const join = { onRef: () => join }
        build(join)
        return chain
      },
      executeTakeFirst: async () =>
        table === 'agent_session_run as run' ? rows.session : rows[table],
    }
    return chain
  }
  return { selectFrom } as never
}

const chatSourceRows = {
  chat_turn: {
    completed_at: new Date('2026-07-15T12:00:00.000Z'),
    status: 'completed',
    terminal_reason: 'assistant_reply_persisted',
    thread_id: THREAD_ID,
    user_message_id: USER_MESSAGE_ID,
    final_message_id: FINAL_MESSAGE_ID,
    requested_by_user_id: USER_ID,
  },
  agent_session_run: { id: RUN_ID },
  chat_messages: [
    {
      id: USER_MESSAGE_ID,
      role: 'user',
      ai_context_enabled: true,
      content: 'The goal is to ship the feature.',
      created_at: new Date('2026-07-15T11:59:00.000Z'),
    },
    {
      id: FINAL_MESSAGE_ID,
      role: 'assistant',
      agent_session_run_id: RUN_ID,
      chat_turn_id: TURN_ID,
      content: 'Understood.',
      created_at: new Date('2026-07-15T12:00:00.000Z'),
    },
  ],
  object_ref: {
    id: OBJECT_REF_ID,
    source_hash: SOURCE_HASH,
    source_version: 1,
    creator_user_id: USER_ID,
    no_ai_usage: false,
    deleted_at: null,
  },
}

const claimedJob = {
  preparedJobId: 'prepared-job-1',
  tenantId: TENANT_ID,
  workerId: 'worker-1',
  leaseGeneration: 1,
  objectRefId: OBJECT_REF_ID,
  sourceHash: SOURCE_HASH,
  sourceVersion: 1,
  processingRevision: 'chat-processing-v1',
  priorityClass: 'p2' as const,
  parentBrokerRunId: null,
  noAiUsage: false,
  deletedAt: null,
  metrics: {
    tenant_id: TENANT_ID,
    thread_id: THREAD_ID,
    turn_id: TURN_ID,
    run_id: RUN_ID,
    user_message_id: USER_MESSAGE_ID,
    final_message_id: FINAL_MESSAGE_ID,
    requested_by_user_id: USER_ID,
  },
}

const proposal: ChatAtomicUnitSemanticProposalV1 = {
  profile_id: 'chat.explicit-user-statement.v1',
  category: 'goal',
  producer: {
    kind: 'model',
    key: 'chat.semantic.extractor',
    version: '1',
    model_provider: 'test',
    model_name: 'test-model',
    prompt_version: 'test.v1',
  },
  source: { kind: 'explicit_user_message', message_id: USER_MESSAGE_ID },
  meaning: {
    label: { key: 'chat.current_goal', version: 1 },
    unit_type: 'state',
    value: { type: 'string', value: 'Ship the feature.' },
    qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
  },
  proposed_support: 'supported',
  confidence: { kind: 'model_self_assessment', value: 0.8 },
  limitations: [],
}

const source: ChatAtomicUnitMaterializationSource = {
  tenantId: TENANT_ID,
  threadId: THREAD_ID,
  turnId: TURN_ID,
  runId: RUN_ID,
  userMessageId: USER_MESSAGE_ID,
  finalMessageId: FINAL_MESSAGE_ID,
  requestedByUserId: USER_ID,
  completedAt: new Date('2026-07-15T12:00:00.000Z'),
  userMessageStatedAt: new Date('2026-07-15T11:59:00.000Z'),
  userMessage: 'The goal is to ship the feature.',
  context: [],
}

const extraction: ChatAtomicUnitSemanticExtractionResult = {
  provider: 'test',
  model: 'test-model',
  promptVersion: 'test.v1',
  sourceQuote: 'ship the feature',
  sourceAttribution: 'user_explicit',
  proposals: [proposal],
}

describe('chat person knowledge source attribution', () => {
  const autoProposal = {
    ...proposal,
    producer: { ...proposal.producer, key: 'chat.atomic-unit.semantic-extractor',
      prompt_version: CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION },
  }
  // Default only for the asserted-fact fixture basis; request cases declare their act explicitly.
  const validate = (
    message: string,
    quote: string,
    about = { kind: 'contact' as const, name: 'Nora' },
    occurrence?: number,
    sourceAct: 'assertion' | 'request_to_assistant' = 'assertion'
  ) => {
    const start = occurrence ?? message.indexOf(quote)
    return preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      { ...autoProposal, about, source_act: sourceAct, source_quote: quote, source_span: { start, end: start + quote.length } },
      { ...extraction, sourceQuote: quote },
      { ...source, userMessage: message }
    )
  }

  it.each([
    ['Mit welchem Mail-Tool arbeitet Nora?', 'Mit welchem Mail-Tool arbeitet Nora?'],
    ['Von welcher Mail-Adresse schreibt Nora?', 'Von welcher Mail-Adresse schreibt Nora?'],
    ['Woher weißt du, welches Mail-Tool Nora nutzt?', 'Woher weißt du, welches Mail-Tool Nora nutzt?'],
    ['Was weiß ich über Nora?', 'Nora'],
    ['Bitte fasse Nora Mails zusammen.', 'Nora Mails'],
    ['Can you tell me about Nora?', 'Nora'],
    ['Nora nutzt Brevo. Welche Aufgaben hat Nora?', 'Welche Aufgaben hat Nora?'],
  ])('does not bind an owner request to a contact: %s', async (message, quote) => {
    expect(await validate(message, quote, undefined, undefined, 'request_to_assistant'))
      .toBe('CHAT_SPEECH_ACT_NOT_KNOWLEDGE')
  })

  it.each([
    ['Merke dir: Nora nutzt Brevo.', 'Nora nutzt Brevo.'],
    ['Kannst du dir merken: Nora nutzt Brevo.', 'Nora nutzt Brevo.'],
    ['Kannst du dir merken, dass Nora Brevo nutzt?', 'Nora Brevo nutzt'],
    ['Could you remember that Nora uses Brevo?', 'Nora uses Brevo'],
    ['Nora fragt, ob ich am Freitag komme.', 'Nora fragt, ob ich am Freitag komme.'],
    ['Nora nutzt Brevo. Was weiß ich sonst über sie?', 'Nora nutzt Brevo.'],
    ['Was hat Nora gute Arbeit geleistet!', 'Was hat Nora gute Arbeit geleistet!'],
  ])('preserves the asserted fact independently of an owner request: %s', async (message, quote) => {
    expect(await validate(message, quote)).toBeNull()
  })

  it.each([
    ['Hier ist der Text:\n> Ich bin CEO bei Nora.\nMein Kommentar: Nora nutzt Brevo.', 'Ich bin CEO bei Nora.'],
    ['Hier ist ein Auszug:\n```text\nNora lebt in Panama.\n```\nNora nutzt Brevo.', 'Nora lebt in Panama.'],
    ['Antwort von ChatGPT:\nIch arbeite für Nora.\n\nWeitere fremde Aussagen.\nMeine Ergänzung: Nora nutzt Brevo.', 'Ich arbeite für Nora.'],
    ['Hier ist die Antwort von ChatGPT:\nNora lebt in Panama.\nMeine Ergänzung: Nora nutzt Brevo.', 'Nora lebt in Panama.'],
    ['Hier ist eine Antwort von ChatGPT:\nNora lebt in Panama.\nMeine Ergänzung: Nora nutzt Brevo.', 'Nora lebt in Panama.'],
  ])('rejects an exact quote from an explicit foreign region even if the model says user_explicit', async (message, quote) => {
    vi.mocked(judgeMemoryWrite).mockImplementationOnce(async input => ({ sourceKey: memoryWriteSourceKey(input), withdraw: false, foreign: true, referent: 'neither' as const, skipped: [] }))
    expect(await validate(message, quote)).toBe('CHAT_ATOMIC_UNIT_SOURCE_NOT_EXPLICIT')
    expect(await validate(message, 'Nora nutzt Brevo.')).toBeNull()
  })

  it('checks the exact occurrence instead of denying a user fact because the same words were quoted', async () => {
    const message = '> Nora nutzt Brevo.\nIch bestätige: Nora nutzt Brevo.'
    expect(await validate(message, 'Nora nutzt Brevo.', undefined, message.lastIndexOf('Nora nutzt Brevo.'))).toBeNull()
    vi.mocked(judgeMemoryWrite).mockImplementationOnce(async input => ({ sourceKey: memoryWriteSourceKey(input), withdraw: false, foreign: true, referent: 'neither' as const, skipped: [] }))
    expect(await validate(message, 'Nora nutzt Brevo.')).toBe('CHAT_ATOMIC_UNIT_SOURCE_NOT_EXPLICIT')
  })

  it('requires a speech-act declaration before binding person knowledge', async () => {
    const quote = 'Nora nutzt Brevo.'
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      { ...autoProposal, about: { kind: 'contact', name: 'Nora' }, source_quote: quote },
      { ...extraction, sourceQuote: quote },
      { ...source, userMessage: quote }
    )).toBe('CHAT_ATOMIC_UNIT_SOURCE_ACT_UNDECLARED')
  })

  it('preserves an asserted report of another person asking, even with an open-question label', async () => {
    const quote = 'Nora fragt, ob ich am Freitag komme.'
    const [reported] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category: 'open_question',
      label_key: 'chat.open_question',
      source_act: 'assertion',
      summary: quote,
      source_quote: quote,
      about: { kind: 'contact', name: 'Nora' },
    }], { sourceMessageId: USER_MESSAGE_ID, provider: 'test', model: 'test-model' })
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      reported, { ...extraction, sourceQuote: quote }, { ...source, userMessage: quote }
    )).toBeNull()
    expect(reported.meaning.label.key).toBe('chat.open_question')
    expect(reported.source_act).toBe('assertion')
  })

  it('keeps the independently asserted uncertain belief and its confidence inside a question', async () => {
    const quote = 'Ich glaube, Nora nutzt Brevo.'
    const message = `${quote} Kannst du das prüfen?`
    const [belief] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category: 'source_fact',
      label_key: 'chat.source_fact',
      source_act: 'assertion',
      assertion_id: 'belief',
      source_start: 0,
      source_end: quote.length,
      summary: quote,
      source_quote: quote,
      confidence: 0.4,
      about: { kind: 'contact', name: 'Nora' },
    }], { sourceMessageId: USER_MESSAGE_ID, provider: 'test', model: 'test-model' })
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      belief, { ...extraction, sourceQuote: quote }, { ...source, userMessage: message }
    )).toBeNull()
    expect(belief.confidence).toEqual({ kind: 'model_self_assessment', value: 0.4 })
    expect(belief.source_quote).toBe(quote)
  })

  it('keeps the owner statement for subsequent resolved-ID speaker rebinding', async () => {
    const userMessage = 'Ich bin CEO von nordwerk. Was weiß ich über Nora?'
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      { ...autoProposal, source_act: 'assertion', meaning: { ...autoProposal.meaning, label: { key: 'person.attribute', version: 1 } }, about: { kind: 'contact', name: 'Nora' } },
      { ...extraction, sourceQuote: 'Ich bin CEO von nordwerk.' },
      { ...source, userMessage }
    ))
      .toBeNull()
    expect(await validate('Ich arbeite mit Nora.', 'Ich arbeite mit Nora.')).toBeNull()
    expect(await validate('Nora hat gefragt, ob ich ihr Bruder bin. Ich bin ihr Bruder.', 'Ich bin ihr Bruder.')).toBeNull()
  })

  it.each([
    ['Merke dir: Nora nutzt Brevo.', 'Nora nutzt Brevo.', null],
    ['Kannst du dir merken, dass Nora Brevo nutzt?', 'Nora Brevo nutzt', null],
    ['Was weiß ich über Nora?', 'Nora', null],
  ])('keeps inline semantic intent model-owned without a regex pre-classifier or new tool field: %s', async (message, quote, expected) => {
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      { ...proposal, producer: { ...proposal.producer, key: 'chat.explicit-remember' },
        about: { kind: 'contact', name: 'Nora' }, source_quote: quote },
      { ...extraction, sourceQuote: quote }, { ...source, userMessage: message }
    )).toBe(expected)
  })

  it('rejects requests for conversation work state as speech acts on every label', async () => {
    const quote = 'Bitte fasse Nora Mails zusammen.'
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
      { ...autoProposal, source_act: 'request_to_assistant' },
      { ...extraction, sourceQuote: quote },
      { ...source, userMessage: quote }
    )).toBe('CHAT_SPEECH_ACT_NOT_KNOWLEDGE')
  })
})

describe('chat result note source fence', () => {
  it.each([
    { messageId: USER_MESSAGE_ID, note: 'TEST: Three checks passed.' },
    { messageId: FINAL_MESSAGE_ID, note: 'TEST: Check one.\nTEST: Check two.' },
  ])('rejects a mismatched original or a multiline result before any source writes', async ({ messageId, note }) => {
    const requireAuthority = vi.spyOn(memoryPassAuthority, 'requireChatMemoryPassAuthority')
      .mockResolvedValue({ turn: {} } as never)
    try {
      const selectFrom = vi.fn()
      const materializer = new GovernedChatAtomicUnitMaterializer({ isTransaction: true, selectFrom } as never)
      const result = await materializer.materializeChatNote({
        authority: { source: {} } as never, note, language: 'en',
        resultNote: { id: CANDIDATE_ID, messageId },
        selectedSources: [{
          source: { type: 'chat_message', ref: 'a0', id: FINAL_MESSAGE_ID, role: 'assistant', text: 'TEST: Three checks passed.' },
          quote: 'TEST: Three checks passed.',
        }],
        classifier: { model: 'fixture', provider: 'fixture' },
      })
      expect(result).toEqual({ status: 'rejected', reason: 'CHAT_RESULT_ORIGINAL_REQUIRED' })
      expect(selectFrom).not.toHaveBeenCalled()
    } finally {
      requireAuthority.mockRestore()
    }
  })
})

describe('1.113 chat-note quote in another offered source', () => {
  const quote = 'TEST: The sample review is filed.'
  const cited = { ref: 'u0', id: USER_MESSAGE_ID, type: 'chat_message' as const, role: 'user' as const,
    text: 'TEST: The sample review is pending.' }
  const alternative = { ref: 'u2', id: CANDIDATE_ID, type: 'chat_message' as const, role: 'user' as const, text: quote }
  const owner = { tenantId: TENANT_ID, requestedByUserId: USER_ID, threadId: THREAD_ID, turnId: TURN_ID,
    sessionId: CANDIDATE_ID, sourceRunId: RUN_ID, userMessageId: USER_MESSAGE_ID, replyMessageId: FINAL_MESSAGE_ID }
  const authority = { source: owner, preparedJobId: OBJECT_REF_ID, workerId: 'fixture', leaseGeneration: 1 }
  const message = (id: string, content: string) => ({ id, thread_id: THREAD_ID, role: 'user' as const, content,
    message_params: { sender: { class: 'owner' } }, created_at: new Date('2026-10-20T10:00:00.000Z') })

  it('finds the quote in message B when source A was cited, and searches only offered sources', async () => {
    const read = vi.spyOn(memoryPassAuthority, 'readMemoryPassOwnerSource').mockImplementation(async (_db, _a, id) =>
      id === alternative.id ? { message: message(alternative.id, quote), quoteStart: 0 } as never : null)
    const { db } = createRecordingKysely(() => [])
    try {
      const search = await preparedAtomicUnitChatMaterializationInternals.searchMemoryPassQuoteSources({
        db, authority, role: 'user', cited, quote, passSources: [cited, alternative],
      })
      expect(search).toEqual({ hits: [{ source: alternative, found: expect.objectContaining({ quoteStart: 0 }) }],
        searched: ['u2'] })
    } finally {
      read.mockRestore()
      await db.destroy()
    }
  })

  it('cannot substitute a program-backed answer into an ordinary assistant note', async () => {
    const { db } = createRecordingKysely(() => [])
    try {
      const wrong = { ...cited, ref: 'a1', role: 'assistant' as const }
      const backed = { ...alternative, ref: 'a0', role: 'assistant' as const, programDerived: ['p1'] }
      const search = await preparedAtomicUnitChatMaterializationInternals.searchMemoryPassQuoteSources({
        db, authority, role: 'assistant', cited: wrong, quote, passSources: [wrong, backed],
      })
      expect(search).toEqual({ hits: [], searched: [] })
    } finally { await db.destroy() }
  })

  it('finds nothing when the quote only lives outside the offered sources', async () => {
    const read = vi.spyOn(memoryPassAuthority, 'readMemoryPassOwnerSource').mockResolvedValue(null)
    const { db } = createRecordingKysely(() => [])
    try {
      const search = await preparedAtomicUnitChatMaterializationInternals.searchMemoryPassQuoteSources({
        db, authority, role: 'user', cited, quote,
        passSources: [cited, { ...alternative, text: 'TEST: a different sentence.' }],
      })
      expect(search).toEqual({ hits: [], searched: [] })
    } finally {
      read.mockRestore()
      await db.destroy()
    }
  })
})

describe('prepared chat-note update cue', () => {
  it('binds the quote and head, declines stale adoption, and replays the original receipt', async () => {
    const quote = 'TEST: The sample review is finished.'
    const time = new Date('2026-10-20T10:00:00.000Z')
    const target = { unitId: CURRENT_UNIT_ID, value: 'TEST: The sample review is pending.',
      observedAt: '2026-10-20T09:00:00.000Z', headKeyHash: HEAD_KEY_HASH, headVersion: 1, cardinalityKey: 'test-note' }
    const owner = { tenantId: TENANT_ID, requestedByUserId: USER_ID, threadId: THREAD_ID, turnId: TURN_ID,
      sessionId: CANDIDATE_ID, sourceRunId: RUN_ID, userMessageId: USER_MESSAGE_ID, replyMessageId: FINAL_MESSAGE_ID }
    const authority = { source: owner, preparedJobId: OBJECT_REF_ID, workerId: 'fixture', leaseGeneration: 1 }
    const note = { authority, language: 'en', note: quote, updateTarget: target,
      selectedSources: [{ source: { type: 'chat_message' as const, id: USER_MESSAGE_ID,
        role: 'user' as const, ref: 'u0', text: quote }, quote }], classifier: { model: 'test', provider: 'test' } }
    let content = quote, version = 1, activeLease = true
    let current = target
    let replayed = false
    const message = () => ({ id: USER_MESSAGE_ID, thread_id: THREAD_ID, role: 'user' as const, content,
      reasoning_content: null, agent_session_id: owner.sessionId, agent_session_run_id: RUN_ID,
      chat_turn_id: TURN_ID, ai_context_enabled: true, ai_context_toggled_at: null, ai_context_toggled_by: null, created_at: time })
    const { db, queries } = createRecordingKysely(index => {
      const query = queries[index]!
      if (query.sql.includes('from "chat_messages"')) return [message()]
      if (query.sql.includes('from "object_ref"')) return [{ id: OBJECT_REF_ID, updated_at: time, deleted_at: null,
        no_ai_usage: false, visibility_scope: 'scope', source_kind: 'user_created', privacy_flags: {},
        source_hash: query.parameters.includes(USER_MESSAGE_ID) ? hashCanonicalJson(chatMessageSourcePayload(message())) : SOURCE_HASH,
        source_version: version }]
      if (query.sql.includes('from "atomic_unit_candidate"')) return replayed
        ? [{ unit_id: CANDIDATE_ID, reason_code: 'KNOWLEDGE_NEWER_SOURCE_UPDATE' }] : []
      throw new Error(`Unexpected note fixture query: ${query.sql}`)
    })
    const check = vi.spyOn(memoryPassAuthority, 'requireChatMemoryPassAuthority').mockImplementation(async (_db, claimed) => {
      if (!activeLease) throw new Error('MEMORY_PASS_LEASE_INVALID')
      if (claimed.source.tenantId !== TENANT_ID) throw new Error('MEMORY_PASS_SOURCE_FENCE_INVALID')
      return { turn: { completed_at: time }, thread: { visibility: 'private' } } as never
    })
    const read = vi.spyOn(memoryPassAuthority, 'readMemoryPassOwnerSource').mockImplementation(async () =>
      content.includes(quote) ? { message: message(), quoteStart: content.indexOf(quote) } as never : null)
    const rollout = vi.spyOn(AtomicUnitRolloutService.prototype, 'isExecutionAllowed').mockResolvedValue(true)
    const canonical = vi.spyOn(KyselyChatAtomicUnitCanonicalSourceReader.prototype, 'readSelected')
      .mockResolvedValue({ sources: [] } as never)
    const register = vi.spyOn(ChatAtomicUnitSourceRegistrationService.prototype, 'registerMemoryPassChatNote').mockResolvedValue(true)
    const registerMessage = vi.spyOn(ChatAtomicUnitSourceRegistrationService.prototype, 'registerRunningExplicitUserMessage')
      .mockResolvedValue({ ok: true, sourceHash: SOURCE_HASH })
    const readHead = vi.spyOn(ChatNoteService.prototype, 'readCurrent').mockImplementation(async () =>
      ({ replacementTargets: [current] }) as never)
    const gateway = vi.spyOn(replacementCue, 'evaluateKnowledgeReplacementCue').mockImplementation(async (_input, onCall) => {
      onCall?.()
      return { result: { correctionCue: true, kind: 'change_of_state', source: 'jev', inputHash: 'fixture' },
        nativeModel: 'test', nativeChoice: 'change_of_state' }
    })
    const audit = vi.spyOn(replacementCue, 'recordKnowledgeReplacementCue').mockResolvedValue(undefined)
    vi.doMock('../atomic-units/KnowledgeRetractionService', () => ({
      KnowledgeRetractionService: class {
        async readReceiptUnit() { return { activated: true, value: { type: 'string', value: quote } } }
      },
    }))
    const materializer = new GovernedChatAtomicUnitMaterializer(db)
    const write = (cue: Awaited<ReturnType<typeof materializer.prepareChatNoteCue>>) => db.transaction().execute(trx =>
      new GovernedChatAtomicUnitMaterializer(trx).materializeChatNote({ ...note, sourceReadDb: db }, cue))
    const timing = { offset: vi.fn().mockReturnValueOnce(1).mockReturnValueOnce(20), receipt: { windows: [], calls_in_entry_transaction: 0 } }
    try {
      const prepared = await materializer.prepareChatNoteCue(note, timing)
      expect(prepared).toBeDefined()
      expect(gateway).toHaveBeenCalledWith(expect.objectContaining({ currentMessage: quote, sourceQuote: quote, targetValue: target.value }), expect.any(Function))
      expect(queries.every(query => /^select /iu.test(query.sql) && !/ for (share|update)/iu.test(query.sql))).toBe(true)
      expect(register).not.toHaveBeenCalled()
      expect(timing.receipt).toEqual({ windows: [{ started_offset_ms: 1, finished_offset_ms: 20, gateway_calls: 1 }], calls_in_entry_transaction: 0 })
      expect(readHead).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID, userId: USER_ID, threadId: THREAD_ID,
        coverageScope: { tenantId: TENANT_ID, userId: USER_ID, exactUnitIds: [target.unitId] } }))

      version++
      await expect(write(prepared)).rejects.toBeInstanceOf(ChatNoteCueInputChanged)
      content += ' The TEST receipt is filed.'
      await expect(write(prepared)).rejects.toBeInstanceOf(ChatNoteCueInputChanged)
      const refreshed = await materializer.prepareChatNoteCue(note)
      expect(refreshed?.binding).not.toBe(prepared?.binding)
      expect(gateway).toHaveBeenCalledTimes(2)
      content = 'TEST: Quoted source withdrawn.'
      await expect(write(refreshed)).resolves.toMatchObject({ reason: 'CHAT_NOTE_QUOTE_NOT_IN_SOURCE',
        rejection: { quote, cited_source: 'u0', searched_sources: [], author: 'sara', retry: 'yes: quote text that appears verbatim in one offered source' } })
      content = quote
      activeLease = false
      await expect(write(refreshed)).rejects.toThrow('MEMORY_PASS_LEASE_INVALID')
      activeLease = true
      await expect(materializer.prepareChatNoteCue({ ...note, authority: { ...authority,
        source: { ...owner, tenantId: CURRENT_UNIT_ID } } })).rejects.toThrow('MEMORY_PASS_SOURCE_FENCE_INVALID')

      current = { ...target, headVersion: 2 }
      await expect(write(prepared)).resolves.toMatchObject({ reason: 'CHAT_NOTE_TARGET_STALE' })
      replayed = true
      expect(await materializer.prepareChatNoteCue(note)).toBeUndefined()
      await expect(write(undefined)).resolves.toMatchObject({ status: 'confirmed', unitId: CANDIDATE_ID,
        supersededChatNoteId: target.unitId, statement: quote })
      expect(gateway).toHaveBeenCalledTimes(2)
      expect(audit).not.toHaveBeenCalled()
    } finally {
      for (const mock of [check, read, rollout, canonical, register, registerMessage, readHead, gateway, audit]) mock.mockRestore()
      vi.doUnmock('../atomic-units/KnowledgeRetractionService')
      await db.destroy()
    }
  })
})

describe('working-note running-source safety fence', () => {
  const input = (
    overrides: Partial<WorkingNoteMaterializationInput> = {}
  ): WorkingNoteMaterializationInput => ({
    tenantId: TENANT_ID,
    requestedByUserId: USER_ID,
    threadId: THREAD_ID,
    turnId: TURN_ID,
    runId: RUN_ID,
    userMessageId: USER_MESSAGE_ID,
    note: 'Prefer concise project answers.',
    reason: 'This may improve collaboration.',
    judgment: 'working_method_only' as const,
    classifierRuntime: { provider: 'test', model: 'test', promptVersion: 'test' },
    readRunSafety: vi.fn().mockResolvedValue({ runId: RUN_ID, foreignContentRead: false }),
    ...overrides,
  })

  it('allows the current bound chat and freshly rechecks callback-owned safety state', async () => {
    const readRunSafety = vi.fn()
      .mockResolvedValueOnce({ runId: RUN_ID, foreignContentRead: false })
      .mockResolvedValueOnce({ runId: RUN_ID, foreignContentRead: true })
    const runtime = input({ readRunSafety })

    await expect(
      preparedAtomicUnitChatMaterializationInternals.readWorkingNoteSource(
        fakeWorkingNoteSourceDb(), runtime
      )
    ).resolves.toEqual(expect.objectContaining({ noForeignContentRead: true }))
    await expect(
      preparedAtomicUnitChatMaterializationInternals.readWorkingNoteSource(
        fakeWorkingNoteSourceDb(), runtime
      )
    ).resolves.toBeNull()
    expect(readRunSafety).toHaveBeenCalledTimes(2)
  })

  it('blocks an autonomous note after the server callback reports a foreign-content read', async () => {
    const runtime = input({
      readRunSafety: vi.fn().mockResolvedValue({ runId: RUN_ID, foreignContentRead: true }),
    })

    await expect(
      preparedAtomicUnitChatMaterializationInternals.readWorkingNoteSource(
        fakeWorkingNoteSourceDb(), runtime
      )
    ).resolves.toBeNull()
  })

  it('allows an exact user quote despite foreign reads in the same bound chat', async () => {
    const runtime = input({
      sourceQuote: 'project answers concise',
      readRunSafety: vi.fn().mockResolvedValue({ runId: RUN_ID, foreignContentRead: true }),
    })

    await expect(
      preparedAtomicUnitChatMaterializationInternals.readWorkingNoteSource(
        fakeWorkingNoteSourceDb(), runtime
      )
    ).resolves.toEqual(expect.objectContaining({
      noForeignContentRead: false,
      quoteStart: 5,
    }))
  })

  it.each([
    ['routine session', fakeWorkingNoteSourceDb({ session: { session_type: 'routine' } }), {}],
    ['foreign run callback', fakeWorkingNoteSourceDb(), {
      readRunSafety: vi.fn().mockResolvedValue({
        runId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee', foreignContentRead: false,
      }),
    }],
    ['quote mismatch', fakeWorkingNoteSourceDb(), { sourceQuote: 'words absent from message' }],
    ['cancelled turn', fakeWorkingNoteSourceDb({
      turn: { cancel_requested_at: new Date('2026-10-20T08:01:00.000Z') },
    }), {}],
  ])('still denies an exact-quote path for a %s', async (_case, db, overrides) => {
    await expect(
      preparedAtomicUnitChatMaterializationInternals.readWorkingNoteSource(
        db,
        input({ sourceQuote: 'project answers concise', ...overrides })
      )
    ).resolves.toBeNull()
  })

  it.each([
    ['an explicit owner sentence', { sourceQuote: 'project answers concise' }, 'explicit_source_statement'],
    ['an autonomous eligible run', {}, 'model_extraction'],
  ] as const)('assembles a schema-valid working-note candidate for %s', (_case, overrides, reasonCode) => {
    const runtime = input(overrides)
    const tenant = { tenant_id: TENANT_ID, object_type: 'tenant' as const, object_id: TENANT_ID }
    const value = {
      type: 'structured' as const,
      schema_id: 'working_note.v1',
      fields: {
        note: runtime.note,
        reason: runtime.reason,
        judgment: runtime.judgment,
      },
    }
    const workingSource: AtomicEvidenceRefV1 = {
      ...sourceRef,
      locator: runtime.sourceQuote
        ? {
            type: 'text_span',
            segment_ref: sourceRef.object,
            start_offset: 5,
            end_offset: 5 + runtime.sourceQuote.length,
          }
        : { type: 'whole_object' },
    }
    const candidate =
      preparedAtomicUnitChatMaterializationInternals.compileWorkingNoteCandidate(
        runtime,
        new Date('2026-10-20T10:00:00.000Z'),
        tenant,
        workingSource,
        value
      )

    expect(candidate.reason_code).toBe(reasonCode)
    const validation = validateAtomicUnitCandidate(candidate, {
      expected_tenant_id: TENANT_ID,
      mode: 'activation',
      subject_resolution: 'resolved',
      scope_resolution: 'resolved',
      coverage: 'complete',
      confirmation: 'unreviewed',
      temporal_applicability: 'current',
      actor_competent: true,
      policy_gate_satisfied: true,
      authority_tied: false,
      canonical_state_current: false,
      origin_terminal_state: 'successful',
      sara_working_note_verified: true,
      working_note_run_eligible: true,
      working_note_no_foreign_content_read: true,
      explicit_user_quote_verified: Boolean(runtime.sourceQuote),
      evidence: {
        [evidenceRefAddress(workingSource)]: {
          source_class: runtime.sourceQuote ? 'user_explicit' : 'model_inferred',
          freshness: 'current',
          source_lineage: SOURCE_HASH,
          no_ai_usage: false,
          locator_valid: true,
        },
      },
    })
    if (!validation.ok) throw new Error(JSON.stringify(validation))
    expect(validation.ok).toBe(true)
  })
})

describe('PreparedAtomicUnitChatMaterializationPipelineService', () => {
  it.each(['40001', '40P01'])('rolls back and retries a complete working-note transaction after %s', async (code) => {
    const failure = Object.assign(new Error('transaction conflict at commit'), { code })
    const input = {} as WorkingNoteMaterializationInput
    const committed: string[] = []
    const attempts: unknown[] = []
    const body = vi.spyOn(GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeWorkingNoteInTransaction' as never)
      .mockResolvedValue({ status: 'activated', unitId: CURRENT_UNIT_ID })
    const execute = vi.fn(async (work: (trx: unknown) => Promise<any>) => {
      const trx = { isTransaction: true }
      attempts.push(trx)
      const result = await work(trx)
      // Model a commit-time failure: no effects from the first transaction survive rollback.
      if (attempts.length === 1) throw failure
      committed.push(result.unitId)
      return result
    })
    const isolation = vi.fn().mockReturnValue({ execute })
    const transaction = vi.fn().mockReturnValue({ setIsolationLevel: isolation })
    try {
      await expect(new GovernedChatAtomicUnitMaterializer({ isTransaction: false, transaction } as never)
        .materializeWorkingNote(input)).resolves.toMatchObject({ status: 'activated', unitId: CURRENT_UNIT_ID })
      expect(transaction).toHaveBeenCalledTimes(2)
      expect(isolation.mock.calls).toEqual([['serializable'], ['serializable']])
      expect(attempts[0]).not.toBe(attempts[1])
      expect(body.mock.calls).toEqual([[input], [input]])
      expect(committed).toEqual([CURRENT_UNIT_ID])
    } finally { body.mockRestore() }
  })

  it.each(['40001', '40P01', '42501'])('bounds working-note retries and preserves terminal %s', async (code) => {
    const failure = Object.assign(new Error('write failed'), { code })
    const body = vi.spyOn(GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeWorkingNoteInTransaction' as never).mockRejectedValue(failure)
    const execute = vi.fn((work: (trx: unknown) => Promise<unknown>) => work({ isTransaction: true }))
    const transaction = vi.fn().mockReturnValue({ setIsolationLevel: () => ({ execute }) })
    try {
      await expect(new GovernedChatAtomicUnitMaterializer({ isTransaction: false, transaction } as never)
        .materializeWorkingNote({} as never)).rejects.toBe(failure)
      expect(transaction).toHaveBeenCalledTimes(code === '42501' ? 1 : 3)
      expect(body).toHaveBeenCalledTimes(code === '42501' ? 1 : 3)
    } finally { body.mockRestore() }
  })

  it('leaves a working-note conflict in a caller-owned transaction to its owner', async () => {
    const failure = Object.assign(new Error('deadlock'), { code: '40P01' })
    const body = vi.spyOn(GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeWorkingNoteInTransaction' as never).mockRejectedValue(failure)
    const transaction = vi.fn()
    try {
      await expect(new GovernedChatAtomicUnitMaterializer({ isTransaction: true, transaction } as never)
        .materializeWorkingNote({} as never)).rejects.toBe(failure)
      expect(body).toHaveBeenCalledOnce()
      expect(transaction).not.toHaveBeenCalled()
    } finally { body.mockRestore() }
  })

  it.each(['40001', '40P01'])('retries the complete explicit-preference transaction after %s', async (code) => {
    const serializationFailure = Object.assign(new Error('transaction conflict'), { code })
    const eligibility = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'readExplicitPreferenceEligibility' as never
    ).mockResolvedValue(null)
    const registration = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'registerExplicitPreferenceSource' as never
    ).mockResolvedValue({ sourceHash: SOURCE_HASH, sourceVersion: '7' })
    const transactionBody = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeExplicitPreferenceInTransaction' as never
    ).mockResolvedValue({ status: 'activated', unitId: CURRENT_UNIT_ID })
    let commitAttempt = 0
    const execute = vi.fn(async (work: (trx: unknown) => Promise<unknown>) => {
      const result = await work({ isTransaction: true })
      if (commitAttempt++ === 0) throw serializationFailure
      return result
    })
    const transaction = vi.fn().mockReturnValue({
      setIsolationLevel: vi.fn().mockReturnValue({ execute }),
    })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )
    const input = {} as never

    await expect(materializer.materializeExplicitPreference(input))
      .resolves.toMatchObject({ status: 'activated', unitId: CURRENT_UNIT_ID })
    expect(registration).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledTimes(2)
    expect(transactionBody).toHaveBeenCalledTimes(2)
    expect(transactionBody).toHaveBeenNthCalledWith(1, input, {
      sourceHash: SOURCE_HASH,
      sourceVersion: '7',
    })
    expect(transactionBody).toHaveBeenNthCalledWith(2, input, {
      sourceHash: SOURCE_HASH,
      sourceVersion: '7',
    })
    eligibility.mockRestore()
    registration.mockRestore()
    transactionBody.mockRestore()
  })

  it('does not retry a non-serialization explicit-preference failure', async () => {
    const failure = Object.assign(new Error('permission denied'), { code: '42501' })
    const eligibility = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'readExplicitPreferenceEligibility' as never
    ).mockResolvedValue(null)
    const registration = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'registerExplicitPreferenceSource' as never
    ).mockResolvedValue({ sourceHash: SOURCE_HASH, sourceVersion: '7' })
    const execute = vi.fn().mockRejectedValue(failure)
    const transaction = vi.fn().mockReturnValue({
      setIsolationLevel: vi.fn().mockReturnValue({ execute }),
    })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )

    await expect(materializer.materializeExplicitPreference({} as never)).rejects.toBe(failure)
    expect(registration).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledOnce()
    eligibility.mockRestore()
    registration.mockRestore()
  })

  it('surfaces the third explicit-preference 40001 after three write attempts', async () => {
    const serializationFailure = Object.assign(new Error('serialization failure'), { code: '40001' })
    const eligibility = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'readExplicitPreferenceEligibility' as never
    ).mockResolvedValue(null)
    const registration = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'registerExplicitPreferenceSource' as never
    ).mockResolvedValue({ sourceHash: SOURCE_HASH, sourceVersion: '7' })
    const transactionBody = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeExplicitPreferenceInTransaction' as never
    ).mockResolvedValue({ status: 'activated', unitId: CURRENT_UNIT_ID })
    const execute = vi.fn(async (work: (trx: unknown) => Promise<unknown>) => {
      await work({ isTransaction: true })
      throw serializationFailure
    })
    const transaction = vi.fn().mockReturnValue({
      setIsolationLevel: vi.fn().mockReturnValue({ execute }),
    })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )

    await expect(materializer.materializeExplicitPreference({} as never))
      .rejects.toBe(serializationFailure)
    expect(registration).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledTimes(3)
    expect(transactionBody).toHaveBeenCalledTimes(3)
    eligibility.mockRestore()
    registration.mockRestore()
    transactionBody.mockRestore()
  })

  it('continues an unresolved named statement to the existing capability fence', async () => {
    const extract = vi.fn()
    const list = contactList(2)
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: true } as never,
      subjectResolverDeps({
        contacts: {
          list: async () => ({
            ...(await list()),
            matched_alternatives: [
              { person_ref: `person:${CONTACT_ID}`, display_name: 'Lea Probst T100724' },
              {
                person_ref: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                display_name: 'Lea Probst T171519',
              },
            ],
          }),
        } as never,
      }),
      { extract } as never
    )

    await expect(
      (
        materializer as never as {
          materializeExplicitStatementInTransaction: (
            input: unknown
          ) => Promise<unknown>
        }
      ).materializeExplicitStatementInTransaction({
        tenantId: TENANT_ID,
        requestedByUserId: USER_ID,
        threadId: THREAD_ID,
        turnId: TURN_ID,
        runId: RUN_ID,
        userMessageId: USER_MESSAGE_ID,
        proposal: {
          assertionId: 'a1',
          category: 'person_attribute',
          labelKey: 'person.attribute',
          summary: 'Lea Probst schreibt Rechnungen mit Moco.',
          sourceQuote: 'Lea Probst schreibt Rechnungen mit Moco.',
          sourceStart: 0,
          sourceEnd: 42,
          about: { kind: 'contact', name: 'Lea Probst' },
        },
        classifier: { provider: 'test', model: 'test', promptVersion: 'test' },
      })
    ).resolves.toEqual({
      status: 'abstained',
      reason: 'CHAT_ATOMIC_UNIT_CAPABILITY_DISABLED',
    })
    expect(extract).not.toHaveBeenCalled()
  })

  it.each(['40001', '40P01'])('retries the complete inline governed write after %s without repeating semantic extraction', async (code) => {
    const serializationFailure = Object.assign(new Error('transaction conflict'), { code })
    const semanticMerge = { unitId: CURRENT_UNIT_ID }
    const transactionBody = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeExplicitStatementInTransaction' as never
    ).mockResolvedValue({ status: 'activated', unitId: CURRENT_UNIT_ID })
    let commitAttempt = 0
    const execute = vi.fn(async (work: (trx: unknown) => Promise<unknown>) => {
      const result = await work({ isTransaction: true })
      if (commitAttempt++ === 0) throw serializationFailure
      return result
    })
    const setIsolationLevel = vi.fn().mockReturnValue({ execute })
    const transaction = vi.fn().mockReturnValue({ setIsolationLevel })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )
    const semanticPreflight = vi.fn().mockResolvedValue(semanticMerge)
    ;(materializer as never as { findExplicitStatementSemanticMerge: typeof semanticPreflight })
      .findExplicitStatementSemanticMerge = semanticPreflight

    await expect(materializer.materializeExplicitStatement({
      tenantId: TENANT_ID,
      requestedByUserId: USER_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      runId: RUN_ID,
      userMessageId: USER_MESSAGE_ID,
      proposal: {
        assertionId: 'a1',
        category: 'source_fact',
        labelKey: 'chat.source_fact',
        summary: 'Lea uses Moco.',
        sourceQuote: 'Lea uses Moco.',
        sourceStart: 0,
        sourceEnd: 15,
      },
      classifier: { provider: 'test', model: 'test', promptVersion: 'test' },
    })).resolves.toMatchObject({ status: 'activated', unitId: CURRENT_UNIT_ID })
    expect(semanticPreflight).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledTimes(2)
    expect(setIsolationLevel).toHaveBeenCalledTimes(2)
    expect(setIsolationLevel).toHaveBeenCalledWith('read committed')
    expect(execute).toHaveBeenCalledTimes(2)
    expect(transactionBody).toHaveBeenCalledTimes(2)
    expect(transactionBody.mock.calls.every(([, match]) => match === semanticMerge)).toBe(true)
    transactionBody.mockRestore()
  })

  it('does not retry a non-serialization failure from the inline write transaction', async () => {
    const failure = Object.assign(new Error('permission denied'), { code: '42501' })
    const execute = vi.fn().mockRejectedValue(failure)
    const transaction = vi.fn().mockReturnValue({
      setIsolationLevel: vi.fn().mockReturnValue({ execute }),
    })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )
    const semanticPreflight = vi.fn().mockResolvedValue(null)
    ;(materializer as never as { findExplicitStatementSemanticMerge: typeof semanticPreflight })
      .findExplicitStatementSemanticMerge = semanticPreflight

    await expect(materializer.materializeExplicitStatement({} as never)).rejects.toBe(failure)
    expect(semanticPreflight).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledOnce()
  })

  it('keeps the inline subject reader on the outer database', async () => {
    const list = vi
      .spyOn(ContactReadGatewayService.prototype, 'list')
      .mockImplementation(async function (this: ContactReadGatewayService) {
        const boundDb = (this as unknown as { db: { isTransaction: boolean } }).db
        if (boundDb.isTransaction) throw new Error('nested transaction-bound contact reader')
        return contactList(1)({ tenantId: TENANT_ID, name: 'Lea Probst', count: 1 })
      })
    const transactionBody = vi
      .spyOn(
        GovernedChatAtomicUnitMaterializer.prototype as never,
        'materializeExplicitStatementInTransaction' as never
      )
      .mockImplementation(async function (this: GovernedChatAtomicUnitMaterializer) {
        const { subjectResolver } = this as unknown as {
          subjectResolver: ChatAtomicUnitSubjectResolverDependencies
        }
        ;(
          subjectResolver as unknown as {
            resolveObjectRef: ChatAtomicUnitSubjectResolverDependencies['resolveObjectRef']
          }
        ).resolveObjectRef = async (ref) => ({
          objectRefId: OBJECT_REF_ID,
          objectType: ref.object_type,
          objectId: ref.object_id,
        })
        await expect(
          resolveChatAtomicUnitSubject(subjectResolver, TENANT_ID, {
            kind: 'contact',
            name: 'Lea Probst',
          })
        ).resolves.toMatchObject({
          outcome: 'resolved',
          subject: { object_type: 'contact', object_id: CONTACT_ID },
        })
        return { status: 'activated', unitId: CURRENT_UNIT_ID }
      })
    const execute = vi.fn(async (work: (trx: unknown) => Promise<unknown>) =>
      work({ isTransaction: true })
    )
    const transaction = vi.fn().mockReturnValue({
      setIsolationLevel: vi.fn().mockReturnValue({ execute }),
    })
    const materializer = new GovernedChatAtomicUnitMaterializer({
      isTransaction: false,
      transaction,
    } as never)
    const semanticPreflight = vi.fn().mockResolvedValue(null)
    ;(
      materializer as never as { findExplicitStatementSemanticMerge: typeof semanticPreflight }
    ).findExplicitStatementSemanticMerge = semanticPreflight

    await expect(materializer.materializeExplicitStatement({} as never)).resolves.toMatchObject({
      status: 'activated',
      unitId: CURRENT_UNIT_ID,
    })
    expect(list).toHaveBeenCalledOnce()
    transactionBody.mockRestore()
    list.mockRestore()
  })

  it('surfaces the third 40001 after three complete inline transaction attempts', async () => {
    const serializationFailure = Object.assign(new Error('serialization failure'), { code: '40001' })
    const transactionBody = vi.spyOn(
      GovernedChatAtomicUnitMaterializer.prototype as never,
      'materializeExplicitStatementInTransaction' as never
    ).mockResolvedValue({ status: 'activated', unitId: CURRENT_UNIT_ID })
    const execute = vi.fn(async (work: (trx: unknown) => Promise<unknown>) => {
      await work({ isTransaction: true })
      throw serializationFailure
    })
    const setIsolationLevel = vi.fn().mockReturnValue({ execute })
    const transaction = vi.fn().mockReturnValue({ setIsolationLevel })
    const materializer = new GovernedChatAtomicUnitMaterializer(
      { isTransaction: false, transaction } as never
    )
    const semanticPreflight = vi.fn().mockResolvedValue(null)
    ;(materializer as never as { findExplicitStatementSemanticMerge: typeof semanticPreflight })
      .findExplicitStatementSemanticMerge = semanticPreflight

    await expect(materializer.materializeExplicitStatement({} as never))
      .rejects.toBe(serializationFailure)
    expect(semanticPreflight).toHaveBeenCalledOnce()
    expect(transaction).toHaveBeenCalledTimes(3)
    expect(setIsolationLevel).toHaveBeenCalledWith('read committed')
    expect(transactionBody).toHaveBeenCalledTimes(3)
    transactionBody.mockRestore()
  })

  it('compiles a small semantic model response into the governed proposal contract', () => {
    const proposals = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'decision',
          source_act: 'assertion' as const,
          label_key: 'chat.confirmed_decision',
          summary: 'Atomic Units run live for this tenant.',
          confidence: 0.91,
        },
      ],
      {
        sourceMessageId: '10000000-0000-4000-8000-000000000001',
        provider: 'deepseek',
        model: 'deepseek-v4-flash',
      }
    )

    expect(proposals).toHaveLength(1)
    expect(proposals[0]).toMatchObject({
      profile_id: 'chat.explicit-user-statement.v1',
      category: 'decision',
      source: {
        kind: 'explicit_user_message',
        message_id: '10000000-0000-4000-8000-000000000001',
      },
      meaning: {
        label: { key: 'chat.confirmed_decision', version: 1 },
        unit_type: 'decision',
        value: {
          type: 'structured',
          schema_id: 'decision.v1',
          fields: { summary: 'Atomic Units run live for this tenant.' },
        },
      },
    })
  })

  it('compiles a v3 company statement separately from its exact supporting quote', () => {
    const quote = 'Merk dir: Firmenbuch ZQ, UID ATU' + '12345678, Team 15, zwei Standorte.'
    const summary = 'ZQ has UID ATU' + '12345678, two sites and a team of 15.'
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category: 'source_fact', source_act: 'assertion', label_key: 'chat.source_fact',
      summary, assertion_id: 'a1', source_quote: quote, source_start: 0, source_end: quote.length,
    }], { sourceMessageId: USER_MESSAGE_ID, provider: 'deepseek', model: 'deepseek-v4-flash' })
    expect(compiled.meaning).toMatchObject({ label: { key: 'chat.source_fact', version: 3 },
      value: { type: 'string', value: summary },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} },
    })
    expect(compiled.source_quote).toBe(quote)
  })

  it('versions a timeless explicit contact source fact without changing its model meaning', () => {
    const sourceFact = {
      ...proposal,
      category: 'source_fact',
      source_quote: 'Lea Probst schreibt ihre Rechnungen mit Moco.',
      meaning: {
        ...proposal.meaning,
        label: { key: 'chat.source_fact', version: 1 },
        unit_type: 'observation',
        value: {
          type: 'structured' as const,
          schema_id: 'source_literal.v1' as const,
          fields: { quote: 'Lea Probst schreibt ihre Rechnungen mit Moco.' },
        },
      },
    }
    const version = preparedAtomicUnitChatMaterializationInternals.explicitStatementLabelVersion(
      { label_key: 'chat.source_fact' },
      { object_type: 'contact' }
    )
    const current = preparedAtomicUnitChatMaterializationInternals
      .withExplicitStatementLabelVersion(sourceFact, version)

    expect(current).toEqual({
      ...sourceFact,
      meaning: {
        ...sourceFact.meaning,
        label: { key: 'chat.source_fact', version: 3 },
      },
    })
    expect(sourceFact.meaning.label.version).toBe(1)
  })

  it.each([
    ['event-timed contact', { label_key: 'chat.source_fact', occurred_at: '2026-10-21' }, 'contact'],
    ['event-timed thread', { label_key: 'chat.source_fact', occurred_at: '2026-10-21' }, 'chat_thread'],
    ['time-bound thread', { label_key: 'chat.source_fact', valid_until: '2026-10-21' }, 'chat_thread'],
    ['company', { label_key: 'chat.source_fact' }, 'company'],
    ['initiative', { label_key: 'chat.source_fact' }, 'initiative'],
  ])('activates an explicit %s on its v3 contract regardless of date or subject', (_case, raw, objectType) => {
    expect(preparedAtomicUnitChatMaterializationInternals.explicitStatementLabelVersion(
      raw,
      { object_type: objectType } as never
    )).toBe(3)
  })

  it('reports mismatched semantic category and label pairs as unsupported', () => {
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [
          {
            category: 'goal',
            source_act: 'assertion' as const,
            label_key: 'chat.confirmed_decision',
            summary: 'This must not be reclassified by the server.',
          },
        ],
        {
          sourceMessageId: '10000000-0000-4000-8000-000000000001',
          provider: 'deepseek',
          model: 'deepseek-v4-flash',
        }
      )
    ).toThrow('CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT')
  })
  it('requires exact user attribution, source quote, profile, and eligible labels', async () => {
    expect(
      await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
        proposal,
        extraction,
        source
      )
    ).toBeNull()
    expect(
      await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
        proposal,
        { ...extraction, sourceAttribution: 'quoted_content' },
        source
      )
    ).toBe('CHAT_ATOMIC_UNIT_SOURCE_NOT_EXPLICIT')
    expect(
      await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
        proposal,
        { ...extraction, sourceQuote: 'not present' },
        source
      )
    ).toBe('CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH')
  })

  it('normalizes whitespace only for provenance matching', () => {
    expect(
      preparedAtomicUnitChatMaterializationInternals.normalizedIncludes(
        'The goal is to\nship the feature.',
        'ship  the feature'
      )
    ).toBe(true)
    expect(
      preparedAtomicUnitChatMaterializationInternals.normalizedIncludes(
        'The goal is to ship the feature.',
        'ship a different feature'
      )
    ).toBe(false)
  })

  it('preserves model confidence through the physical candidate policy snapshot', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: authorityCandidate,
      registry: registryResolution,
    })

    expect(decision).toMatchObject({
      activation: 'activate',
      confidenceKind: 'model_self_assessment',
      authorityClass: 'user_explicit',
      confirmationState: 'user_confirmed',
    })
  })

  it('recovers the truthful confidence class for queued pre-fix model candidates', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: { ...authorityCandidate, inheritedPolicy: {} },
      registry: registryResolution,
    })

    expect(decision.confidenceKind).toBe('model_self_assessment')
  })

  it.each(['historical_only', 'no_head'] as const)(
    'reports an accepted %s materialization as stored without claiming a current head',
    (outcome) => {
      expect(
        preparedAtomicUnitChatMaterializationInternals.materializationOutcome({
          outcome,
          unitId: CURRENT_UNIT_ID,
          operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
          reasonCode: 'CHAT_EXPLICIT_USER_SOURCE',
        })
      ).toEqual({
        status: 'stored',
        unitId: CURRENT_UNIT_ID,
        operationId: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      })
    }
  )

  it('reuses the governed current meaning for an identical explicit preference', () => {
    const candidate = {
      meaning: {
        unit_type: 'preference',
        label: { key: 'user.weekly_priority', version: 1 },
        value: {
          type: 'structured',
          schema_id: 'preference.v1',
          fields: { dimension: 'scheduling', preference: 'Diese Woche hat Projekt A Priorität.' },
        },
        qualifiers: {
          schema_id: 'preference.v1',
          schema_version: 1,
          fields: { dimension: 'scheduling' },
        },
        valid_time: {
          from: '2026-10-19T22:00:00.000Z',
          until: '2026-10-26T23:00:00.000Z',
        },
      },
    } as any
    const saved = {
      unitId: CURRENT_UNIT_ID,
      semanticFingerprint: 'a'.repeat(64),
      unitType: 'preference',
      labelKey: 'user.weekly_priority',
      labelSchemaVersion: 1,
      value: {
        fields: { preference: 'Diese Woche hat Projekt A Priorität.', dimension: 'scheduling' },
        schema_id: 'preference.v1',
        type: 'structured',
      },
      qualifiers: {
        fields: { dimension: 'scheduling' },
        schema_version: 1,
        schema_id: 'preference.v1',
      },
      renderedSentence: 'Diese Woche hat Projekt A Priorität.',
      observedAt: '2026-10-20T08:00:00.000Z',
      validFrom: candidate.meaning.valid_time.from,
      validUntil: candidate.meaning.valid_time.until,
    }

    expect(
      preparedAtomicUnitChatMaterializationInternals.matchingCurrentExplicitPreference(
        candidate,
        saved.semanticFingerprint,
        [saved]
      )
    ).toBe(saved)
  })

  it('does not reuse a current preference with a different typed value', () => {
    const candidate = {
      meaning: {
        unit_type: 'preference',
        label: { key: 'user.weekly_priority', version: 1 },
        value: {
          type: 'structured',
          schema_id: 'preference.v1',
          fields: { dimension: 'scheduling', preference: 'Projekt B hat Priorität.' },
        },
        qualifiers: {
          schema_id: 'preference.v1',
          schema_version: 1,
          fields: { dimension: 'scheduling' },
        },
        valid_time: {
          from: '2026-10-19T22:00:00.000Z',
          until: '2026-10-26T23:00:00.000Z',
        },
      },
    } as any
    const saved = {
      unitId: CURRENT_UNIT_ID,
      semanticFingerprint: 'a'.repeat(64),
      unitType: 'preference',
      labelKey: 'user.weekly_priority',
      labelSchemaVersion: 1,
      value: {
        ...candidate.meaning.value,
        fields: { dimension: 'scheduling', preference: 'Projekt A hat Priorität.' },
      },
      qualifiers: candidate.meaning.qualifiers,
      renderedSentence: 'Projekt A hat Priorität.',
      observedAt: '2026-10-20T08:00:00.000Z',
      validFrom: candidate.meaning.valid_time.from,
      validUntil: candidate.meaning.valid_time.until,
    }

    expect(
      preparedAtomicUnitChatMaterializationInternals.matchingCurrentExplicitPreference(
        candidate,
        saved.semanticFingerprint,
        [saved]
      )
    ).toBeNull()
  })

  it('contests a competing current head instead of demanding supersession policy', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: authorityCandidate,
      registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID },
    })

    expect(decision.headAction).toBe('contest')
    expect(decision.strictWinner).toBe(false)
    expect(decision.activation).toBe('activate')
    expect(decision.reasonCodes[0]).toBe('CHAT_EXPLICIT_USER_SOURCE_CONTESTED')
    expect(decision.contradictionGroupId).toMatch(
      /^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/
    )
  })

  describe('owner provenance precedence (1.69r)', () => {
    const input = { candidate: authorityCandidate, registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID } }
    const base = () => preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(input)
    const apply = preparedAtomicUnitChatMaterializationInternals.applyChatAuthorityPrecedence
    it.each(['user_explicit', 'user_confirmed'] as const)('%s strictly supersedes each derived class', authorityClass => {
      for (const current of ['source_explicit', 'model_inferred', 'corroborated_observation']) {
        expect(apply(input, { ...base(), authorityClass }, current)).toMatchObject({
          authorityClass, headAction: 'supersede', strictWinner: true,
          supersessionTransition: 'user_correct', contradictionGroupId: undefined,
        })
      }
    })
    it.each(['source_explicit', 'model_inferred', 'corroborated_observation'] as const)(
      '%s cannot replace an owner even when the memory pass proposes updates', authorityClass => {
        for (const current of ['user_explicit', 'user_confirmed']) {
          expect(apply(input, { ...base(), authorityClass, headAction: 'supersede', strictWinner: true, supersessionTransition: 'user_correct' }, current))
            .toMatchObject({ authorityClass, activation: 'activate', headAction: 'preserve', strictWinner: false,
              contradictionGroupId: undefined, supersessionTransition: undefined })
        }
      })
    it.each(['user_explicit', 'user_confirmed'] as const)('%s versus another owner stays contested', current => {
      expect(apply(input, { ...base(), headAction: 'supersede', strictWinner: true }, current))
        .toMatchObject({headAction:'contest',strictWinner:false,contradictionGroupId:base().contradictionGroupId})
    })
    it.each(['user_explicit', 'user_confirmed'] as const)('keeps an explicit owner correction over %s (1.65)', current => {
      for (const authorityClass of ['user_explicit', 'user_confirmed'] as const) {
        const decision = { ...base(), authorityClass, headAction: 'supersede' as const, strictWinner: true,
          supersessionTransition: 'user_correct' as const, reasonCodes: ['MEMORY_PASS_CORRECTION'] }
        expect(apply(input, decision, current)).toMatchObject({
          authorityClass, headAction: 'supersede', strictWinner: true,
          supersessionTransition: 'user_correct', contradictionGroupId: undefined,
          reasonCodes: ['KNOWLEDGE_OWNER_UPDATE', 'MEMORY_PASS_CORRECTION'],
        })
      }
    })
    it('uses the pass relation instead of rank alone for independent contradictions', () => {
      expect(apply(input, base(), 'source_explicit', { relation: 'contradicts' }))
        .toMatchObject({ headAction: 'contest', strictWinner: false })
      expect(apply(input, base(), 'user_explicit', { relation: 'updates', correctionCue: false }))
        .toMatchObject({ headAction: 'contest', strictWinner: false })
    })
    it('keeps owner knowledge active when a newer derived pass proposes contradiction', () => {
      expect(apply(input, { ...base(), authorityClass: 'source_explicit' }, 'user_explicit',
        { relation: 'contradicts', incomingSourceAt: '2026-11-04T01:00:00Z',
          targetSourceAt: '2026-11-03T01:00:00Z' })).toMatchObject({
        headAction: 'preserve', strictWinner: false, contradictionGroupId: undefined,
      })
    })
    it('uses the current instruction turn as the undated correction boundary', () => {
      const turnAt = new Date('2026-11-04T02:00:00Z')
      expect(apply(input, base(), 'user_explicit', { relation: 'updates', correctionCue: true,
        incomingSourceAt: '2026-10-01T01:00:00Z', turnAt })).toMatchObject({
        headAction: 'supersede', supersessionEffectiveAt: turnAt,
      })
    })
    it('applies proven source dates and the existing explicit validity boundary', () => {
      const derived = { ...base(), authorityClass: 'source_explicit' as const }
      expect(apply(input, derived, 'source_explicit', { relation: 'updates',
        incomingSourceAt: '2026-11-04T00:00:00Z', targetSourceAt: '2026-10-01T00:00:00Z' }))
        .toMatchObject({ headAction: 'supersede', supersessionTransition: 'source_update' })
      expect(apply(input, base(), 'user_explicit', { relation: 'updates', correctionCue: true,
        validFrom: '2026-11-01' })).toMatchObject({ headAction: 'supersede',
          supersessionEffectiveAt: new Date('2026-10-31T23:00:00.000Z') })
    })
    it('contests a dated owner update without a correction cue', () => {
      expect(apply(input, base(), 'user_explicit', { relation: 'updates', correctionCue: false,
        validFrom: '2026-11-01' })).toMatchObject({ headAction: 'contest', strictWinner: false,
          supersessionTransition: undefined, supersessionEffectiveAt: undefined })
    })
    it('carries default memory-pass new explicitly while retaining non-pass legacy producers', () => {
      const relation = preparedAtomicUnitChatMaterializationInternals.proposedChatReplacementRelation
      expect(relation({ memoryPass: true })).toBe('new')
      expect(relation({ memoryPass: true, sameAsTargetUnitId: CURRENT_UNIT_ID })).toBe('same_as')
      expect(relation({ memoryPass: true, relation: 'updates' })).toBe('updates')
      expect(relation({ memoryPass: false })).toBeUndefined()
    })
    it.each(['user_explicit', 'source_explicit', 'canonical_source'] as const)('does not infer supersession on a new collision with %s', current => {
      const relation = preparedAtomicUnitChatMaterializationInternals.proposedChatReplacementRelation({ memoryPass: true })
      const decision = apply(input, { ...base(), headAction: 'supersede', strictWinner: true,
        supersessionTransition: 'user_correct' }, current, { relation, correctionCue: true,
          validFrom: '2026-11-01' })
      expect(decision).toMatchObject({ activation: 'abstain', headAction: 'none', strictWinner: false,
        supersessionTransition: undefined, supersessionEffectiveAt: undefined,
        contradictionGroupId: undefined })
      expect(decision.reasonCodes[0]).toBe('MEMORY_NEW_HEAD_COLLISION_TARGET_REQUIRED')
    })
    it('keeps the owner head when a new derived value physically collides with it', () => {
      expect(apply(input, { ...base(), authorityClass: 'source_explicit' }, 'user_explicit', { relation: 'new' }))
        .toMatchObject({ activation: 'activate', headAction: 'preserve', strictWinner: false,
          supersessionTransition: undefined, contradictionGroupId: undefined })
    })
    it('confirms an eligible same-unit duplicate even when the pass originally proposed new', () => {
      const same = { ...input, duplicate: { id: CURRENT_UNIT_ID } }
      const decision = { ...preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(same),
        authorityClass: 'source_explicit' as const, confirmationState: 'unreviewed' as const }
      expect(apply(same, decision, 'user_explicit', { relation: 'new' })).toMatchObject({
        headAction: 'select', authorityClass: 'user_explicit', confirmationState: 'user_confirmed' })
    })
    it('requires a real cue for an explicit pass update even if a legacy decision carries a strict correction marker', () => {
      expect(apply(input, { ...base(), headAction: 'supersede', strictWinner: true,
        supersessionTransition: 'user_correct' }, 'user_explicit', { relation: 'updates',
        validFrom: '2026-11-01' })).toMatchObject({ headAction: 'contest', strictWinner: false,
          supersessionTransition: undefined, supersessionEffectiveAt: undefined })
    })
    it('does not treat an unverified user_correct marker as strict owner correction', () => {
      expect(apply(input, { ...base(), supersessionTransition: 'user_correct' }, 'user_explicit'))
        .toMatchObject({ headAction: 'contest', strictWinner: false, supersessionTransition: undefined })
    })
    it('a derived duplicate corroborates the same owner unit without downgrading its assessment', () => {
      const same = { ...input, duplicate: { id: CURRENT_UNIT_ID } }
      const decision = { ...preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(same),
        authorityClass: 'source_explicit' as const, confirmationState: 'unreviewed' as const }
      expect(apply(same, decision, 'user_explicit')).toMatchObject({
        headAction: 'select', authorityClass: 'user_explicit', confirmationState: 'user_confirmed' })
    })
    it('does not promote unknown/canonical classes or bypass policy rejection, duplicate merging and events', () => {
      for (const current of [undefined, 'canonical_source', 'source_explicit']) {
        const decision = { ...base(), activation: 'abstain' as const }
        expect(apply(input, decision, current)).toBe(decision)
      }
      expect(apply(input, base(), 'canonical_source')).toEqual(base())
      const duplicateInput = { ...input, duplicate: { id: CURRENT_UNIT_ID } }
      const duplicate = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(duplicateInput)
      expect(apply(duplicateInput, duplicate, 'source_explicit')).toBe(duplicate)
      const event = { ...base(), headAction: 'historical_only' as const }
      expect(apply(input, event, 'source_explicit')).toBe(event)
    })
  })

  it('derives the same contradiction group for a retry of the same contested candidate', () => {
    const input = {
      candidate: authorityCandidate,
      registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID },
    }

    expect(
      preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(input)
        .contradictionGroupId
    ).toBe(
      preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority(input)
        .contradictionGroupId
    )
  })

  it('still selects the head when the current unit is the duplicate being merged', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: authorityCandidate,
      registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID },
      duplicate: { id: CURRENT_UNIT_ID },
    })

    expect(decision.headAction).toBe('select')
    expect(decision.contradictionGroupId).toBeUndefined()
  })

  it.each([
    ['contact', { object_type: 'contact' }],
    ['thread fallback without a CRM contact', undefined],
    ['null thread fallback returned by subject resolution', null],
    ['chat thread', { object_type: 'chat_thread' }],
  ])('selects a current head for a timeless explicit source fact on %s', (_case, subject) => {
    const version = preparedAtomicUnitChatMaterializationInternals.explicitStatementLabelVersion(
      { label_key: 'chat.source_fact' }, subject as never
    )
    expect(version).toBe(3)
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: {
        ...authorityCandidate,
        labelKey: 'chat.source_fact',
        labelSchemaVersion: version,
      },
      registry: registryResolution,
    })

    expect(decision).toMatchObject({ activation: 'activate', headAction: 'select' })
  })

  it('keeps historical-event chat labels off the current head even when one exists', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: { ...authorityCandidate, labelKey: 'chat.confirmed_decision' },
      registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID },
    })

    expect(decision.headAction).toBe('historical_only')
  })

  it('abstains with a visible reason when the registered conflict strategy is not resolvable', () => {
    const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: { ...authorityCandidate, labelKey: 'document.related_initiative' },
      registry: registryResolution,
      currentHead: { currentUnitId: CURRENT_UNIT_ID },
    })

    expect(decision.activation).toBe('abstain')
    expect(decision.headAction).toBe('none')
    expect(decision.reasonCodes[0]).toBe('CHAT_ATOMIC_UNIT_CONFLICT_STRATEGY_UNSUPPORTED:coexist')
  })

  it('runs an admitted terminal-pass fallback through the existing extractor under live pass ownership',async()=>{
    vi.mocked(readChatMemoryPassFlags).mockResolvedValueOnce({enabled:true,dry_run:false,catalog_variant:true})
    vi.mocked(readMemoryPassFallback).mockResolvedValueOnce({pass_job_id:'failed-pass',failure_code:'TIMEOUT'})
    const extract=vi.fn().mockRejectedValue(new Error('FALLBACK_EXTRACTOR_REACHED'))
    const service=new PreparedAtomicUnitChatMaterializationPipelineService(fakeSourceDb(chatSourceRows),{
      store:{loadClaimed:vi.fn().mockResolvedValue({...claimedJob,metrics:{...claimedJob.metrics,memory_pass_fallback:{pass_job_id:'failed-pass',failure_code:'TIMEOUT'}}}),stageArtifact:vi.fn()},
      extractor:{extract},materializer:{materialize:vi.fn()},ledger:{complete:vi.fn(),fail:vi.fn()},
    })
    await expect(service.executeClaimed({tenantId:TENANT_ID,preparedJobId:'prepared-job-1',workerId:'worker-1',leaseGeneration:1})).rejects.toThrow('FALLBACK_EXTRACTOR_REACHED')
    expect(extract).toHaveBeenCalledTimes(1)
    expect(readMemoryPassFallback).toHaveBeenCalledWith(expect.anything(),expect.objectContaining({tenantId:TENANT_ID,turnId:claimedJob.metrics.turn_id}),'failed-pass')
  })

  it('drains an already queued classic job without extraction or duplicate writes under memory-pass ownership',async()=>{
    vi.mocked(readChatMemoryPassFlags).mockResolvedValueOnce({enabled:true,dry_run:false,catalog_variant:true})
    const stageArtifact=vi.fn().mockResolvedValue(true),complete=vi.fn().mockResolvedValue(true),fail=vi.fn()
    const extract=vi.fn(),materialize=vi.fn()
    const service=new PreparedAtomicUnitChatMaterializationPipelineService(fakeSourceDb(chatSourceRows),{
      store:{loadClaimed:vi.fn().mockResolvedValue(claimedJob),stageArtifact},extractor:{extract},materializer:{materialize},ledger:{complete,fail},
    })
    await expect(service.executeClaimed({tenantId:TENANT_ID,preparedJobId:'prepared-job-1',workerId:'worker-1',leaseGeneration:1}))
      .resolves.toMatchObject({completed:true,metrics:{status:'abstained',source_complete:false,activated:0,unit_ids:[],reasons:['MEMORY_PASS_OWNS_KNOWLEDGE']}})
    expect(extract).not.toHaveBeenCalled();expect(materialize).not.toHaveBeenCalled();expect(fail).not.toHaveBeenCalled()
    expect(stageArtifact).toHaveBeenCalledOnce();expect(complete).toHaveBeenCalledOnce()
  })

  it('propagates candidate failure out of the atomic partition without settlement', async () => {
    const complete = vi.fn().mockResolvedValue(true)
    const fail = vi.fn().mockResolvedValue(undefined)
    const stageArtifact = vi.fn().mockResolvedValue(true)
    const service = new PreparedAtomicUnitChatMaterializationPipelineService(
      fakeSourceDb(chatSourceRows),
      {
        store: { loadClaimed: vi.fn().mockResolvedValue(claimedJob), stageArtifact },
        extractor: { extract: vi.fn().mockResolvedValue(extraction) },
        materializer: {
          materialize: vi
            .fn()
            .mockRejectedValue(
              new AtomicUnitConflictError(
                'Replacing an existing current assertion requires supersession policy.'
              )
            ),
        },
        ledger: { complete, fail },
      }
    )

    await expect(
      service.executeClaimed({
        tenantId: TENANT_ID,
        preparedJobId: 'prepared-job-1',
        workerId: 'worker-1',
        leaseGeneration: 1,
      })
    ).rejects.toThrow('Replacing an existing current assertion requires supersession policy.')
    expect(complete).not.toHaveBeenCalled()
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'PREPARED_ATOMIC_UNIT_CHAT_MATERIALIZATION_FAILED',
        }),
      })
    )
    expect(stageArtifact).not.toHaveBeenCalled()
  })

  it('still fails the job on a non-deterministic materialization error', async () => {
    const fail = vi.fn().mockResolvedValue(undefined)
    const service = new PreparedAtomicUnitChatMaterializationPipelineService(
      fakeSourceDb(chatSourceRows),
      {
        store: {
          loadClaimed: vi.fn().mockResolvedValue(claimedJob),
          stageArtifact: vi.fn().mockResolvedValue(true),
        },
        extractor: { extract: vi.fn().mockResolvedValue(extraction) },
        materializer: {
          materialize: vi.fn().mockRejectedValue(new Error('ECONNREFUSED')),
        },
        ledger: { complete: vi.fn(), fail },
      }
    )

    await expect(
      service.executeClaimed({
        tenantId: TENANT_ID,
        preparedJobId: 'prepared-job-1',
        workerId: 'worker-1',
        leaseGeneration: 1,
      })
    ).rejects.toThrow('ECONNREFUSED')
    expect(fail).toHaveBeenCalled()
  })

  it('renews the prepared-work lease before the bounded extraction call', async () => {
    const extendLease = vi.fn().mockResolvedValue(new Date('2026-07-15T12:02:00.000Z'))
    const extract = vi.fn().mockResolvedValue({
      ...extraction,
      proposals: [],
      abstentionReason: 'CHAT_ATOMIC_UNIT_MODEL_ABSTAINED',
    })
    const service = new PreparedAtomicUnitChatMaterializationPipelineService(
      fakeSourceDb(chatSourceRows),
      {
        store: {
          loadClaimed: vi.fn().mockResolvedValue(claimedJob),
          stageArtifact: vi.fn().mockResolvedValue(true),
        },
        extractor: { extract },
        materializer: { materialize: vi.fn() },
        ledger: { complete: vi.fn().mockResolvedValue(true), fail: vi.fn(), extendLease },
      }
    )

    await service.executeClaimed({
      tenantId: TENANT_ID,
      preparedJobId: 'prepared-job-1',
      workerId: 'worker-1',
      leaseGeneration: 1,
    })

    expect(extendLease).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      preparedJobId: 'prepared-job-1',
      workerId: 'worker-1',
      leaseGeneration: 1,
      leaseSeconds: 120,
    })
    expect(extendLease.mock.invocationCallOrder[0]).toBeLessThan(
      extract.mock.invocationCallOrder[0]
    )
  })

  it('keeps renewing the lease on an interval until it is stopped', async () => {
    vi.useFakeTimers()
    try {
      const extendLease = vi.fn().mockResolvedValue(new Date())
      const keeper = createChatMaterializationLeaseKeeper({
        ledger: { extendLease },
        job: {
          tenantId: TENANT_ID,
          preparedJobId: 'prepared-job-1',
          workerId: 'worker-1',
          leaseGeneration: 1,
        },
        leaseSeconds: 120,
        intervalMs: 1_000,
      })
      await keeper.renewed
      expect(extendLease).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(2_500)
      expect(extendLease).toHaveBeenCalledTimes(3)

      keeper.stop()
      await vi.advanceTimersByTimeAsync(5_000)
      expect(extendLease).toHaveBeenCalledTimes(3)
    } finally {
      vi.useRealTimers()
    }
  })

  it('renews between entries once 15 seconds have elapsed since the confirmed renewal started', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    let confirm!: (leaseUntil: Date) => void
    const extendLease = vi.fn().mockImplementationOnce(
      () => new Promise<Date>((resolve) => { confirm = resolve })
    ).mockResolvedValue(new Date())
    const keeper = createChatMaterializationLeaseKeeper({
      ledger: { extendLease },
      job: { tenantId: TENANT_ID, preparedJobId: 'prepared-job-1', workerId: 'worker-1', leaseGeneration: 1 },
      leaseSeconds: 30,
      intervalMs: 60_000,
    })
    try {
      await vi.advanceTimersByTimeAsync(1_000)
      confirm(new Date())
      await keeper.renewed

      await vi.advanceTimersByTimeAsync(13_999)
      await keeper.renewIfDue()
      expect(extendLease).toHaveBeenCalledTimes(1)

      await vi.advanceTimersByTimeAsync(1)
      await keeper.renewIfDue()
      await keeper.renewIfDue()
      expect(extendLease).toHaveBeenCalledTimes(2)
    } finally {
      await keeper.stop()
      vi.useRealTimers()
    }
  })

  it.each(['denied', 'rejected'] as const)('renews on the next entry when the last extension was %s', async (outcome) => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval', 'performance'] })
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {})
    const extendLease = vi.fn().mockResolvedValueOnce(new Date())
    if (outcome === 'denied') extendLease.mockResolvedValueOnce(null)
    else extendLease.mockRejectedValueOnce(new Error('extension failed'))
    extendLease.mockResolvedValue(new Date())
    const keeper = createChatMaterializationLeaseKeeper({
      ledger: { extendLease },
      job: { tenantId: TENANT_ID, preparedJobId: 'prepared-job-1', workerId: 'worker-1', leaseGeneration: 1 },
      leaseSeconds: 30,
    })
    try {
      await keeper.renewed
      await keeper.renew()
      await keeper.renewIfDue()
      await keeper.renewIfDue()
      expect(extendLease).toHaveBeenCalledTimes(3)
      expect(warn).toHaveBeenCalledOnce()
    } finally {
      await keeper.stop()
      warn.mockRestore()
      vi.useRealTimers()
    }
  })

  it('drains an in-flight renewal on stop before the caller settles the job', async () => {
    vi.useFakeTimers()
    let release!: (value: Date) => void
    const extendLease = vi.fn().mockResolvedValueOnce(new Date()).mockImplementationOnce(
      () => new Promise<Date>(resolve => { release = resolve })
    )
    const keeper = createChatMaterializationLeaseKeeper({ ledger: { extendLease },
      job: { tenantId: TENANT_ID, preparedJobId: 'prepared-job-1', workerId: 'worker-1', leaseGeneration: 1 },
      leaseSeconds: 30, intervalMs: 1_000 })
    try {
      await keeper.renewed
      await vi.advanceTimersByTimeAsync(1_001)
      const afterEntry = keeper.renewIfDue()
      const drain = keeper.stop(), settled = vi.fn()
      expect(afterEntry).toBe(drain)
      expect(keeper.renewIfDue()).toBe(drain)
      void drain.then(settled)
      await vi.advanceTimersByTimeAsync(5_000)
      expect(extendLease).toHaveBeenCalledTimes(2)
      expect(settled).not.toHaveBeenCalled()
      release(new Date())
      await drain
      expect(settled).toHaveBeenCalledOnce()
      await keeper.renew()
      await keeper.renewIfDue()
      expect(extendLease).toHaveBeenCalledTimes(2)
    } finally { vi.useRealTimers() }
  })

  it('records a terminal ledger failure when source policy blocks a claimed job', async () => {
    const fail = vi.fn().mockResolvedValue(undefined)
    const service = new PreparedAtomicUnitChatMaterializationPipelineService({} as never, {
      store: {
        loadClaimed: vi.fn().mockResolvedValue({ ...claimedJob, deletedAt: new Date() }),
        stageArtifact: vi.fn(),
      },
      extractor: { extract: vi.fn() },
      materializer: { materialize: vi.fn() },
      ledger: { complete: vi.fn(), fail },
    })

    await expect(
      service.executeClaimed({
        tenantId: TENANT_ID,
        preparedJobId: 'prepared-job-1',
        workerId: 'worker-1',
        leaseGeneration: 1,
      })
    ).rejects.toThrow('CHAT_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED')
    expect(fail).toHaveBeenCalledWith(
      expect.objectContaining({
        tenantId: TENANT_ID,
        preparedJobId: 'prepared-job-1',
        error: expect.objectContaining({
          code: 'CHAT_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED',
          message: 'CHAT_ATOMIC_UNIT_SOURCE_POLICY_BLOCKED',
        }),
      })
    )
  })
})

const CONTACT_ID = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc'
const COMPANY_ID = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd'
const INITIATIVE_ID = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee'

const sourceRef: AtomicEvidenceRefV1 = {
  object: { tenant_id: TENANT_ID, object_type: 'chat_message', object_id: USER_MESSAGE_ID },
  source_version: '1',
  source_hash: SOURCE_HASH,
  locator: { type: 'structured_field', field_path: ['content'] },
  role: 'supporting',
  observed_at: '2026-07-15T12:00:00.000Z',
  visibility_scope: 'tenant',
  sensitivity: 'normal',
  trust_tier: 'first_party',
  allowed_use: ['candidate_generation', 'context', 'memory'],
}

function contactList(matched: number, exhausted = true) {
  return async () => ({
    schema: 'sara.read-gateway.contact.list.v1',
    executed_shape: 'contact.list',
    status: 'success',
    retrieval: { name_tokens: ['nora'], name_match: 'whole_word', scan_ceiling: 500 },
    contacts:
      matched >= 1
        ? [
            {
              ref: `person:${CONTACT_ID}`,
              display_name: 'Nora Berger',
              primary_email: null,
              company: null,
            },
          ]
        : [],
    matched_person_count: matched,
    matched_alternatives: [],
    coverage: {
      returned_count: Math.min(matched, 1),
      requested_count: 1,
      has_more: matched > 1,
      predicate_exhausted: exhausted,
      negative_claims_allowed: exhausted,
      examined_count: matched,
    },
    limitations: [],
    stage_timings: { pool_wait_ms: 0, book_scan_ms: 0, match_ms: 0, enrichment_ms: 0 },
  })
}

function subjectResolverDeps(overrides: Partial<ChatAtomicUnitSubjectResolverDependencies> = {}) {
  return {
    contacts: { list: contactList(1) },
    companies: {
      list: async () => ({
        schema: 'sara.read-gateway.company.list.v1',
        executed_shape: 'company.list',
        status: 'success',
        retrieval: { scan_ceiling: 100 },
        companies: [
          {
            ref: `company:${COMPANY_ID}`,
            name: 'Nordwind  GmbH',
            industry: null,
            website: null,
            size: null,
            linked_contact_count: 0,
          },
        ],
        coverage: {
          returned_count: 1,
          requested_count: 100,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 1,
        },
        limitations: [],
        stage_timings: { pool_wait_ms: 0, book_scan_ms: 0, enrichment_ms: 0 },
      }),
    },
    initiatives: {
      overview: async () => ({
        schema: 'sara.read-gateway.initiative.overview.v1',
        executed_shape: 'initiative.overview',
        status: 'success',
        retrieval: { statuses: ['active'], scan_ceiling: 100 },
        initiatives: [
          {
            ref: `initiative:${INITIATIVE_ID}`,
            name: 'Wiki rollout',
            code: null,
            status: 'active',
            type: 'project',
            priority: null,
            start_date: null,
            end_date: null,
            target_date: null,
            mission_title: null,
            owner: null,
            lead_agent: null,
          },
        ],
        coverage: {
          returned_count: 1,
          requested_count: 100,
          has_more: false,
          predicate_exhausted: true,
          negative_claims_allowed: true,
          examined_count: 1,
        },
        limitations: [],
        stage_timings: { pool_wait_ms: 0, book_scan_ms: 0, enrichment_ms: 0 },
      }),
    },
    resolveObjectRef: async (ref: { object_type: string; object_id: string }) => ({
      objectRefId: OBJECT_REF_ID,
      objectType: ref.object_type,
      objectId: ref.object_id,
    }),
    ...overrides,
  } as unknown as ChatAtomicUnitSubjectResolverDependencies
}

describe('chat extractor v2 — `about` proposal contract', () => {
  const envelope = v10FixtureSchema()

  it('rejects obsolete v9 envelope fields at the actual provider boundary', () => {
    expect(preparedAtomicUnitChatMaterializationInternals.extractorEnvelopeSchema.safeParse({
      source_message_id: USER_MESSAGE_ID, source_quote: 'Ship it.', source_attribution: 'user_explicit' as const,
      abstain: true, abstention_reason: 'no_statement', proposals: [],
    }).success).toBe(false)
  })

  it('round-trips an `about` hint through the strict extractor envelope', () => {
    const parsed = envelope.safeParse({
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'ship the feature',
      source_attribution: 'user_explicit' as const,
      abstain: false,
      proposals: [
        {
          category: 'decision',
          source_act: 'assertion' as const,
          label_key: 'chat.confirmed_decision',
          summary: 'Nora owns the rollout.',
          about: { kind: 'contact', name: 'Nora Berger' },
        },
      ],
    })
    expect(parsed.success).toBe(true)
    expect(parsed.success && parsed.data.proposals[0].about).toEqual({
      kind: 'contact',
      name: 'Nora Berger',
    })
  })

  it.each([undefined, 'unknown'])('rejects an undeclared or unknown source act: %s', (sourceAct) => {
    expect(envelope.safeParse({
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Nora nutzt Brevo.',
      source_attribution: 'user_explicit' as const,
      abstain: false,
      proposals: [{
        category: 'source_fact', label_key: 'chat.source_fact', summary: 'Nora nutzt Brevo.',
        ...(sourceAct === undefined ? {} : { source_act: sourceAct }),
      }],
    }).success).toBe(false)
  })

  it('stays valid without `about` — the hint is optional, never required', () => {
    expect(
      envelope.safeParse({
        source_message_id: USER_MESSAGE_ID,
        source_quote: 'ship the feature',
        source_attribution: 'user_explicit' as const,
        abstain: false,
        proposals: [{ category: 'goal', source_act: 'assertion' as const, label_key: 'chat.current_goal', summary: 'Ship it.' }],
      }).success
    ).toBe(true)
  })

  it('rejects an id or any other unknown field inside `about`', () => {
    expect(
      envelope.safeParse({
        source_message_id: USER_MESSAGE_ID,
        source_quote: 'ship the feature',
        source_attribution: 'user_explicit' as const,
        abstain: false,
        proposals: [
          {
            category: 'goal',
            source_act: 'assertion' as const,
            label_key: 'chat.current_goal',
            summary: 'Ship it.',
            about: { kind: 'contact', name: 'Nora Berger', id: CONTACT_ID },
          },
        ],
      }).success
    ).toBe(false)
  })

  it('rejects an unregistered `about` kind', () => {
    expect(
      envelope.safeParse({
        source_message_id: USER_MESSAGE_ID,
        source_quote: 'ship the feature',
        source_attribution: 'user_explicit' as const,
        abstain: false,
        proposals: [
          {
            category: 'goal',
            source_act: 'assertion' as const,
            label_key: 'chat.current_goal',
            summary: 'Ship it.',
            about: { kind: 'task', name: 'Something' },
          },
        ],
      }).success
    ).toBe(false)
  })

  it('carries `about` past the strict governed proposal schema without storing it in it', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'goal',
          source_act: 'assertion' as const,
          label_key: 'chat.current_goal',
          summary: 'Ship the feature.',
          about: { kind: 'initiative', name: 'Wiki rollout' },
        },
      ],
      { sourceMessageId: USER_MESSAGE_ID, provider: 'deepseek', model: 'deepseek-v4-flash' }
    )
    expect(compiled.about).toEqual({ kind: 'initiative', name: 'Wiki rollout' })
    expect(compiled.source_act).toBe('assertion')
    expect(
      ChatAtomicUnitSemanticProposalBatchV1Schema.safeParse({
        schema: 'sara.chat.atomic-unit-semantic-proposal-batch.v1',
        proposals: [compiled],
      }).success
    ).toBe(false)
  })

  it('keeps the capability version off the prompt identity so the rollout grant survives', () => {
    expect(CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION).toBe(
      'chat-explicit-materialization-extractor.v14'
    )
    // The rollout grant is stored per capability VERSION. The person vocabulary (v3) and the
    // validity-window/self-containment parity rules (v4, ledger 0844) moved the prompt, never
    // this: bumping it would silently switch the capability off for every granted tenant.
    expect(CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION).toBe('1.0.0')
    expect(CHAT_ATOMIC_UNIT_MATERIALIZATION_CAPABILITY_VERSION).not.toContain(
      CHAT_ATOMIC_UNIT_MATERIALIZATION_PROMPT_VERSION
    )
  })
})

describe('chat extractor v2 — server-side subject resolution', () => {
  it('keeps the chat thread as subject when the model proposed no object', async () => {
    await expect(
      resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, undefined)
    ).resolves.toEqual({ outcome: 'thread_default', subject: null, limitation: null })
  })

  it('binds the subject to the one contact the name matches', async () => {
    const list = vi.fn(contactList(1))
    await expect(
      resolveChatAtomicUnitSubject(
        subjectResolverDeps({ contacts: { list } as never }),
        TENANT_ID,
        {
          kind: 'contact',
          name: 'Nora Berger',
        }
      )
    ).resolves.toEqual({
      outcome: 'resolved',
      subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
      limitation: null,
    })
    expect(list).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      name: 'Nora Berger',
      count: 1,
      activeOnly: true,
    })
  })

  it('leaves the named subject unresolved and returns matching candidates', async () => {
    const list = contactList(3)
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({
        contacts: {
          list: async () => ({
            ...(await list()),
            matched_alternatives: [
              { person_ref: `person:${CONTACT_ID}`, display_name: 'Lea Probst T100724' },
              {
                person_ref: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
                display_name: 'Lea Probst T171519',
              },
            ],
          }),
        } as never,
      }),
      TENANT_ID,
      { kind: 'contact', name: 'Lea Probst' }
    )
    expect(binding.outcome).toBe('unresolved')
    expect(binding.subject).toBeNull()
    expect(binding.limitation).toEqual({
      code: 'identity_ambiguous',
      detail:
        'SUBJECT_UNRESOLVED:3 kind=contact name=Lea Probst candidates=["Lea Probst T100724","Lea Probst T171519"] shown=2 total=3',
    })
  })

  it('binds a unique whole-word name prefix to the one active contact', async () => {
    const list = contactList(1)
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({
        contacts: {
          list: async () => ({
            ...(await list()),
            contacts: [
              {
                ref: `person:${CONTACT_ID}`,
                display_name: 'Lea Probst T171519',
                primary_email: null,
                company: null,
              },
            ],
            matched_alternatives: [
              { person_ref: `person:${CONTACT_ID}`, display_name: 'Lea Probst T171519' },
            ],
          }),
        } as never,
      }),
      TENANT_ID,
      { kind: 'contact', name: 'Lea Probst' }
    )
    expect(binding).toEqual({
      outcome: 'resolved',
      subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
      limitation: null,
    })
  })

  it('keeps the thread and records the limitation when nothing matches', async () => {
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({ contacts: { list: contactList(0) } as never }),
      TENANT_ID,
      { kind: 'contact', name: 'Nobody At All' }
    )
    expect(binding.limitation?.detail).toBe('SUBJECT_UNRESOLVED:0 kind=contact name=Nobody At All')
    expect(binding.subjectUnresolved?.candidate_count).toBe(0)
    expect(binding.subjectResolutionError).toBeUndefined()
  })

  it('refuses to bind a unique match the read could not see the whole book for', async () => {
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({ contacts: { list: contactList(1, false) } as never }),
      TENANT_ID,
      { kind: 'contact', name: 'Nora Berger' }
    )
    expect(binding.subject).toBeNull()
    expect(binding.limitation?.detail).toContain('reason=book_scan_truncated')
  })

  it('refuses to bind an object that has no registered object_ref row', async () => {
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({ resolveObjectRef: async () => undefined }),
      TENANT_ID,
      { kind: 'contact', name: 'Nora Berger' }
    )
    expect(binding.subject).toBeNull()
    expect(binding.limitation?.detail).toContain('reason=object_ref_not_registered')
  })

  it('treats a name with no matchable word as a miss instead of a job failure', async () => {
    const binding = await resolveChatAtomicUnitSubject(
      subjectResolverDeps({
        contacts: {
          list: async () => {
            throw new Error('name contains no usable word to match a contact on.')
          },
        } as never,
      }),
      TENANT_ID,
      { kind: 'contact', name: '???' }
    )
    expect(binding.limitation?.detail).toContain('reason=name_not_matchable')
    expect(binding.subjectResolutionError).toBeUndefined()
  })

  it.each([
    'contact lookup', 'contact continuation', 'company lookup', 'initiative lookup', 'object registration',
  ] as const)('1.74 marks a technical %s failure without claiming zero candidates', async (stage) => {
    const rawMessage = 'private SELECT contacts; calling the transaction method for a Transaction is not supported'
    const failure = Object.assign(new Error(rawMessage), { code: '57014' })
    const fail = async (): Promise<never> => { throw failure }
    const about = stage === 'company lookup' ? { kind: 'company' as const, name: 'Nordwind GmbH' }
      : stage === 'initiative lookup' ? { kind: 'initiative' as const, name: 'Wiki rollout' }
        : { kind: 'contact' as const, name: 'Nora Berger' }
    const list = stage === 'contact continuation'
      ? vi.fn().mockResolvedValueOnce({ ...(await contactList(2)()), continuation: { token: 'next-page' } })
        .mockRejectedValueOnce(failure)
      : fail
    const dependencies = subjectResolverDeps({
      ...(stage.startsWith('contact') ? { contacts: { list } as never } : {}),
      ...(stage === 'company lookup' ? { companies: { list: fail } as never } : {}),
      ...(stage === 'initiative lookup' ? { initiatives: { overview: fail } as never } : {}),
      ...(stage === 'object registration' ? { resolveObjectRef: fail } : {}),
    })
    const binding = await resolveChatAtomicUnitSubject(dependencies, TENANT_ID, about, {
      userId: USER_ID, text: 'A fact about Nora Berger.',
    })
    expect(binding).toMatchObject({
      outcome: 'unresolved', subject: null,
      subjectUnresolved: about,
      subjectResolutionError: { code: 'SUBJECT_LOOKUP_FAILED', kind: about.kind, cause_code: '57014' },
    })
    expect(binding.subjectUnresolved).not.toHaveProperty('candidate_count')
    expect(binding.limitation?.detail).toMatch(/^SUBJECT_RESOLUTION_ERROR/)
    expect(JSON.stringify(binding)).not.toContain(rawMessage)
    expect(JSON.stringify(binding)).not.toContain('SELECT contacts')
    if (stage === 'contact continuation') expect(list).toHaveBeenCalledTimes(2)
  })

  it('1.74 excludes arbitrary error codes from persisted resolution diagnostics', async () => {
    const binding = await resolveChatAtomicUnitSubject(subjectResolverDeps({
      contacts: { list: async () => { throw Object.assign(new Error('private provider detail'), {
        code: 'SECRET_CONTACT_QUERY',
      }) } } as never,
    }), TENANT_ID, { kind: 'contact', name: 'Nora Berger' })
    expect(binding.subjectResolutionError).toEqual({ code: 'SUBJECT_LOOKUP_FAILED', kind: 'contact' })
    expect(JSON.stringify(binding)).not.toContain('SECRET_CONTACT_QUERY')
    expect(JSON.stringify(binding)).not.toContain('private provider detail')
    expect(binding.subjectUnresolved).not.toHaveProperty('candidate_count')
  })

  it('matches a company by exact name, ignoring case and repeated whitespace', async () => {
    await expect(
      resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, {
        kind: 'company',
        name: 'nordwind gmbh',
      })
    ).resolves.toMatchObject({
      outcome: 'resolved',
      subject: { object_type: 'company', object_id: COMPANY_ID },
    })
  })

  it('never matches a company on a fragment of its name', async () => {
    const binding = await resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, {
      kind: 'company',
      name: 'Nordwind',
    })
    expect(binding.outcome).toBe('unresolved')
    expect(binding.limitation?.detail).toBe('SUBJECT_UNRESOLVED:0 kind=company name=Nordwind')
  })

  it('matches an initiative by exact title', async () => {
    await expect(
      resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, {
        kind: 'initiative',
        name: 'Wiki rollout',
      })
    ).resolves.toMatchObject({
      outcome: 'resolved',
      subject: { object_type: 'initiative', object_id: INITIATIVE_ID },
    })
  })

  it('fails hard on a kind the resolver does not handle', async () => {
    await expect(
      resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, {
        kind: 'task',
        name: 'Anything',
      } as never)
    ).rejects.toThrow('CHAT_ATOMIC_UNIT_ABOUT_KIND_UNSUPPORTED:task')
  })
})

describe('W1 statement activation and unresolved subjects', () => {
  function statement() {
    return { ...proposal, category: 'source_fact' as const, meaning: {
      ...proposal.meaning, label: { key: 'chat.source_fact', version: 3 },
      unit_type: 'observation' as const,
      value: { type: 'string' as const, value: 'Zoriva has UID ATU' + '12345678, two sites and 15 employees.' },
      qualifiers: { schema_id: 'statement.v1' as const, schema_version: 1 as const, fields: {} },
    } }
  }

  it('keeps an unbound statement on its source thread and retains its date only as meaning', async () => {
    const compile = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate
    const fact = { ...statement(), valid_time: { from: '2027-01-01T00:00:00.000Z' } }
    const first = compile(source, extraction, fact, sourceRef)
    const second = compile({ ...source, threadId: CURRENT_UNIT_ID }, extraction, fact, sourceRef)
    expect(first.meaning.subject).toEqual({ tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID })
    expect(first.scopes).not.toEqual(second.scopes)
    expect(first.scopes.primary).toEqual({ class: 'thread', ref: first.meaning.subject })
    expect(first.meaning.valid_time).toEqual(fact.valid_time)
    expect(validateAtomicUnitCandidate(first, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
    expect(preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
      candidate: { ...authorityCandidate, labelKey: 'chat.source_fact', labelSchemaVersion: 3 },
      registry: registryResolution,
    })).toMatchObject({ activation: 'activate', headAction: 'select' })
  })

  it.each([
    [{ kind: 'company', name: 'Zoriva ZQ GmbH' }, 0],
    [{ kind: 'initiative', name: 'Kurt von ASMÖ' }, 0],
    [{ kind: 'contact', name: 'Lea Probst' }, 2],
  ] as const)('keeps the unresolved %j statement active on its source thread with candidate count %s', async (about, count) => {
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveChatStatementSubject(
      subjectResolverDeps({ contacts: { list: contactList(count) } as never }), TENANT_ID,
      USER_ID, 'chat.source_fact', about, 'user_explicit')
    expect(binding).toMatchObject({ outcome: 'thread_default', limitation: null,
      subject: null,
      subjectUnresolved: { ...about, candidate_count: count },
    })
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source, extraction, { ...statement(), about }, sourceRef, binding)
    expect(candidate.meaning.value).toEqual(statement().meaning.value)
    expect(candidate.meaning.qualifiers).toEqual({ schema_id: 'statement.v1', schema_version: 1,
      fields: { subject_unresolved: { ...about, candidate_count: count } } })
    expect(candidate.meaning.subject).toEqual({ tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID })
    expect(candidate.scopes.primary.class).toBe('thread')
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })

  it('1.74 persists the technical resolution reason while keeping the literal fact on the source thread', async () => {
    const about = { kind: 'contact' as const, name: 'Nora Berger' }
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveChatStatementSubject(
      subjectResolverDeps({ contacts: { list: async () => {
        throw Object.assign(new Error('private SQL details'), { code: '08006' })
      } } as never }), TENANT_ID, USER_ID, 'chat.source_fact', about, 'user_explicit')
    expect(binding.subject).toBeNull()
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source, extraction, { ...statement(), about }, sourceRef, binding)
    expect(candidate.meaning.value).toEqual(statement().meaning.value)
    expect(candidate.meaning.qualifiers).toEqual({
      schema_id: 'statement.v1', schema_version: 1,
      fields: {
        subject_unresolved: about,
        subject_resolution_error: { code: 'SUBJECT_LOOKUP_FAILED', kind: 'contact', cause_code: '08006' },
      },
    })
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
    expect(JSON.stringify(candidate)).not.toContain('private SQL details')
  })

  it('replays the B05 Brevo statement without a contact into its source thread with summary and original quote', async () => {
    const quote = 'Merk dir: Testdaten B05 Vera Quandt T1118 nutzt Brevo.'
    const summary = 'Testdaten B05 Vera Quandt T1118 nutzt Brevo.'
    const about = { kind: 'contact' as const, name: 'Testdaten B05 Vera Quandt T1118' }
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category: 'source_fact', source_act: 'assertion', label_key: 'chat.source_fact',
      assertion_id: 'brevo-a1', summary, source_quote: quote, source_start: 0, source_end: quote.length,
      about, provenance: { speaker: 'owner', form: 'summarized' },
    }], { sourceMessageId: USER_MESSAGE_ID, provider: 'fixture', model: 'fixture' })
    const list = vi.fn(contactList(0))
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveChatStatementSubject(
      subjectResolverDeps({ contacts: { list } as never }), TENANT_ID, USER_ID,
      compiled.meaning.label.key, compiled.about, 'user_explicit', summary)
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: quote }, { ...extraction, sourceQuote: quote }, compiled, sourceRef, binding)
    expect(binding).toMatchObject({ outcome: 'thread_default', subject: null,
      subjectUnresolved: { ...about, candidate_count: 0 } })
    expect(candidate.meaning).toMatchObject({
      subject: { tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID },
      label: { key: 'chat.source_fact', version: 3 }, value: { type: 'string', value: summary },
      qualifiers: { fields: { subject_unresolved: { ...about, candidate_count: 0 } } },
    })
    expect(candidate.scopes.primary).toEqual({ class: 'thread', ref: candidate.meaning.subject })
    expect(candidate.source_refs).toEqual(candidate.evidence_refs)
    expect(candidate.evidence_refs).toEqual([{ ...sourceRef, quote,
      locator: { type: 'text_span', segment_ref: sourceRef.object, start_offset: 0, end_offset: quote.length },
      provenance: { source: 'owner', form: 'summarized', origin: 'chat' },
    }])
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID, activeOnly: true }))
  })

  it('preserves an unresolved specialized person assertion as a source statement instead of misbinding the person', async () => {
    const about = { kind: 'contact' as const, name: 'Missing Person' }
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveChatStatementSubject(
      subjectResolverDeps({ contacts: { list: contactList(0) } as never }), TENANT_ID,
      USER_ID, 'person.attribute', about, 'user_explicit')
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(source, extraction,
      { ...proposal, about, meaning: { ...proposal.meaning, label: { key: 'person.attribute', version: 1 },
        unit_type: 'fact', value: { type: 'string', value: 'Missing Person uses Moco.' } } }, sourceRef, binding)
    expect(candidate.meaning.label).toEqual({ key: 'chat.source_fact', version: 3 })
    expect(candidate.meaning.value).toEqual({ type: 'string', value: 'Missing Person uses Moco.' })
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })

  it.each([
    { category: 'constraint', labelKey: 'chat.stable_constraint', unitType: 'constraint',
      text: 'Wir arbeiten nie sonntags.', memoryScope: 'user' as const,
      value: { type: 'string' as const, value: 'Wir arbeiten nie sonntags.' },
      subjectType: 'user' as const, scopeClass: 'user' as const },
    { category: 'decision', labelKey: 'chat.confirmed_decision', unitType: 'decision',
      text: 'Das Testprojekt heißt PROJEKT741.', memoryScope: undefined,
      value: { type: 'structured' as const, schema_id: 'decision.v1' as const,
        fields: { summary: 'Das Testprojekt heißt PROJEKT741.' } },
      subjectType: 'chat_thread' as const, scopeClass: 'thread' as const },
  ] as const)('keeps an explicit owner $category as $labelKey when the named subject stays unresolved', async ({
    category, labelKey, unitType, text, value, subjectType, scopeClass, memoryScope,
  }) => {
    const binding = {
      outcome: 'thread_default' as const,
      subject: null,
      limitation: { code: 'identity_ambiguous' as const,
        detail: 'SUBJECT_UNRESOLVED:0 kind=initiative name=PROJEKT741' },
      subjectUnresolved: { kind: 'initiative' as const, name: 'PROJEKT741', candidate_count: 0 },
    }
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: text }, { ...extraction, sourceQuote: text },
      { ...proposal, category, about: { kind: 'initiative', name: 'PROJEKT741' }, meaning: {
        ...proposal.meaning, label: { key: labelKey, version: 1 }, unit_type: unitType as never, value,
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      } }, sourceRef, binding, memoryScope)
    expect(candidate.meaning.label).toEqual({ key: labelKey, version: 1 })
    expect(candidate.meaning.unit_type).toBe(unitType)
    expect(candidate.meaning.value).toEqual(value)
    expect(candidate.meaning.qualifiers).toEqual({ schema_id: 'empty.v1', schema_version: 1, fields: {} })
    expect(candidate.meaning.subject).toEqual(subjectType === 'user'
      ? { tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID }
      : { tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID })
    expect(candidate.scopes.primary.class).toBe(scopeClass)
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })

  it('keeps the unresolved source fact downgrade with its structured subject_unresolved qualifier', async () => {
    const about = { kind: 'initiative' as const, name: 'PROJEKT741' }
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveChatStatementSubject(
      subjectResolverDeps(), TENANT_ID, USER_ID, 'chat.source_fact', about, 'user_explicit')
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source, extraction, { ...statement(), about }, sourceRef, binding)
    expect(candidate.meaning.label).toEqual({ key: 'chat.source_fact', version: 3 })
    expect(candidate.meaning.subject).toEqual({ tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID })
    expect(candidate.meaning.qualifiers).toEqual({ schema_id: 'statement.v1', schema_version: 1,
      fields: { subject_unresolved: { ...about, candidate_count: 0 } } })
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })

  it.each([
    { attribution: 'third_party' as const, speaker: 'owner' as const },
    { attribution: 'user_explicit' as const, speaker: 'sara' as const },
  ])('does not exempt a constraint from the unresolved-subject downgrade for a non-owner source (%j)', async ({
    attribution, speaker,
  }) => {
    const about = { kind: 'company' as const, name: 'Fremde Firma' }
    const binding = {
      outcome: 'thread_default' as const, subject: null,
      limitation: { code: 'identity_ambiguous' as const,
        detail: 'SUBJECT_UNRESOLVED:0 kind=company name=Fremde Firma' },
      subjectUnresolved: { ...about, candidate_count: 0 },
    }
    const text = 'Wir arbeiten nie sonntags.'
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: text },
      { ...extraction, sourceQuote: text, sourceAttribution: attribution },
      { ...proposal, category: 'constraint', about, provenance: { speaker, form: 'literal' }, meaning: {
        ...proposal.meaning, label: { key: 'chat.stable_constraint', version: 1 }, unit_type: 'constraint',
        value: { type: 'string', value: text },
        qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      } }, sourceRef, binding, 'user')
    expect(candidate.meaning.label).toEqual({ key: 'chat.source_fact', version: 3 })
    expect(candidate.meaning.unit_type).toBe('observation')
    expect(candidate.meaning.qualifiers).toEqual({ schema_id: 'statement.v1', schema_version: 1,
      fields: { subject_unresolved: { ...about, candidate_count: 0 } } })
  })

  it.each(['company', 'user'] as const)('keys and retains a v3 %s fact in its subject scope', async (objectType) => {
    const ref = { objectRefId: OBJECT_REF_ID, objectType, objectId: USER_ID }
    const record = { id: CANDIDATE_ID, tenantId: TENANT_ID, workspaceKey: TENANT_WORKSPACE_KEY,
      labelKey: 'chat.source_fact', labelSchemaVersion: 3, subject: ref, primaryScope: ref,
      semanticFingerprint: SOURCE_HASH, value: statement().meaning.value, qualifiers: statement().meaning.qualifiers,
      sensitivity: 'internal', createdAt: source.completedAt } as unknown as AtomicUnitCandidateRecord
    const headKey = vi.fn(async (_input: unknown) => ({ value: HEAD_KEY_HASH }))
    const registry = await preparedAtomicUnitChatMaterializationInternals.createChatRegistry({
      headKey, cardinalityKeyHash: async () => ({ value: SOURCE_HASH }),
    } as never, record)
    expect(headKey.mock.calls[0]![0]).toMatchObject({ primaryScope: { class: objectType === 'user' ? 'user' : 'object',
      ref: { tenant_id: TENANT_ID, object_type: objectType, object_id: USER_ID } } })
    expect(registry.resolve(record).retentionClass).toBe(objectType === 'user' ? 'tenant_memory' : 'object_project')
  })
})

describe('chat extractor v2 — subject binding on the candidate', () => {
  it('keeps the original quote in evidence independently of the summary and redacts credential references', () => {
    for (const quote of ['Nora nutzt Brevo.', 'api_key=fixturecredentialvalue']) {
      const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        { ...source, userMessage: quote }, { ...extraction, sourceQuote: quote },
        { ...proposal, source_quote: quote }, sourceRef
      )
      expect(candidate.evidence_refs[0]?.quote).toBe(quote.startsWith('api_key=') ? 'api_key=[redacted]' : quote)
      expect(candidate.source_refs[0]?.quote).toBe(candidate.evidence_refs[0]?.quote)
      const credential = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        { ...source, userMessage: quote }, { ...extraction, sourceQuote: quote },
        { ...proposal, source_quote: quote }, sourceRef, undefined, undefined, true
      )
      expect(credential.evidence_refs[0]?.quote).toBeUndefined()

    }
  })

  it('stores an own behavioral rule on Du with the original evidence and a valid label contract', () => {
    const text = "Ab jetzt beginne jede Antwort mit 'Prüfregel 2110'."
    const rule = {
      ...proposal,
      category: 'constraint' as const,
      meaning: { ...proposal.meaning, label: { key: 'chat.stable_constraint', version: 1 },
        unit_type: 'constraint' as const, value: { type: 'string' as const, value: text } },
    }
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: text }, { ...extraction, sourceQuote: text }, rule, sourceRef
    )
    expect(candidate.meaning.subject).toEqual({ tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID })
    expect(candidate.scopes.primary).toEqual({ class: 'thread',
      ref: { tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID } })
    expect(candidate.source_refs).toEqual(candidate.evidence_refs)
    expect(candidate.evidence_refs).toEqual([{ ...sourceRef, quote: text, locator: { type: 'text_span', segment_ref: sourceRef.object, start_offset: 0, end_offset: text.length }, provenance: { source: 'owner', form: 'literal', origin: 'chat' } }])
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })

  it('gives v10 producer work a new candidate identity while preserving source and meaning', () => {
    const [currentProposal] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [{ category: 'goal', source_act: 'assertion' as const, label_key: 'chat.current_goal', summary: 'Ship the feature.' }],
      { sourceMessageId: USER_MESSAGE_ID, provider: 'fixture', model: 'fixture' }
    )
    const previousProposal = {
      ...currentProposal,
      producer: {
        ...currentProposal.producer,
        version: 'chat-explicit-materialization-extractor.v8',
        prompt_version: 'chat-explicit-materialization-extractor.v8',
      },
    }
    const compile = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate
    const current = compile(source, extraction, currentProposal, sourceRef)
    const previous = compile(
      source,
      { ...extraction, promptVersion: 'chat-explicit-materialization-extractor.v8' },
      previousProposal,
      sourceRef
    )
    expect(current.id).not.toBe(previous.id)
    expect(current.origin.version).toBe('chat-explicit-materialization-extractor.v14')
    expect(current.meaning).toEqual(previous.meaning)
    expect(current.source_refs).toEqual(previous.source_refs)
    expect(current.origin_run).toEqual(previous.origin_run)
  })

  it('binds a resolved subject and still scopes the unit to the thread', () => {
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      proposal,
      sourceRef,
      {
        outcome: 'resolved',
        subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
        limitation: null,
      }
    )
    expect(candidate.meaning.subject).toEqual({
      tenant_id: TENANT_ID,
      object_type: 'contact',
      object_id: CONTACT_ID,
    })
    expect(candidate.scopes.primary).toEqual({
      class: 'thread',
      ref: { tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID },
    })
    expect(candidate.limitations).toEqual([])
  })

  it('stamps meaning.observed_at with the SOURCE time of the user message (issue 0813)', () => {
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      proposal,
      sourceRef
    )
    // The statement time, not the turn completion and not the extraction wall clock.
    expect(candidate.meaning.observed_at).toBe('2026-07-15T11:59:00.000Z')
  })

  it('refuses to compile a named assertion whose subject remains unresolved', () => {
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        source,
        extraction,
        { ...proposal, about: { kind: 'contact', name: 'Nora' } },
        sourceRef,
        {
          outcome: 'unresolved',
          subject: null,
          limitation: {
            code: 'identity_ambiguous',
            detail: 'SUBJECT_UNRESOLVED:2 kind=contact name=Nora',
          },
        }
      )
    ).toThrow('CHAT_ATOMIC_UNIT_SUBJECT_UNRESOLVED')
  })

  it('gives a differently-bound candidate its own identity', () => {
    const thread = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      proposal,
      sourceRef
    )
    const bound = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      proposal,
      sourceRef,
      {
        outcome: 'resolved',
        subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
        limitation: null,
      }
    )
    expect(bound.id).not.toBe(thread.id)
    expect(bound.idempotency_key).not.toBe(thread.idempotency_key)
  })

  it('passes shape validation with a contact subject — the label contract allows it', () => {
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      proposal,
      sourceRef,
      {
        outcome: 'resolved',
        subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
        limitation: null,
      }
    )
    expect(
      validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok
    ).toBe(true)
  })

  it('keeps the compiler guard active for an unresolved named assertion with a limitation', () => {
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        source,
        extraction,
        { ...proposal, about: { kind: 'contact', name: 'Nora' } },
        sourceRef,
        {
          outcome: 'unresolved',
          subject: null,
          limitation: {
            code: 'identity_ambiguous',
            detail: 'SUBJECT_UNRESOLVED:2 kind=contact name=Nora',
          },
        }
      )
    ).toThrow('CHAT_ATOMIC_UNIT_SUBJECT_UNRESOLVED')
  })

  it('accepts every resolvable subject type on a chat label', () => {
    const label = getAtomicLabelDefinition('chat.current_goal', 1)
    expect(label?.allowed_subject_types).toEqual([
      'chat_thread',
      'contact',
      'company',
      'initiative',
    ])
    expect(label?.allowed_scope_classes).not.toContain('object')
  })
})

describe('chat extractor v3 — person knowledge vocabulary', () => {
  const envelope = v10FixtureSchema()
  const compileContext = {
    sourceMessageId: USER_MESSAGE_ID,
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
  }
  const nora = { kind: 'contact', name: 'Nora Berger' } as const

  const roundTrips = [
    ['person_relation', 'person.relation', 'relationship', 'Nora is a customer and a friend.'],
    ['person_attribute', 'person.attribute', 'fact', "Nora' website is norasonntag.com."],
    [
      'person_biography_event',
      'person.biography_event',
      'observation',
      'Nora founded a Lektorat business.',
    ],
    ['person_style_note', 'person.style_note', 'observation', 'Nora writes humorously.'],
  ] as const

  for (const [category, labelKey, unitType, summary] of roundTrips) {
    it(`compiles a ${labelKey} statement about a named contact`, () => {
      const parsed = envelope.safeParse({
        source_message_id: USER_MESSAGE_ID,
        source_quote: summary,
        source_attribution: 'user_explicit' as const,
        abstain: false,
        proposals: [{ category, source_act: 'assertion', label_key: labelKey, summary, about: nora }],
      })
      expect(parsed.success).toBe(true)

      const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        parsed.success ? parsed.data.proposals : [],
        compileContext
      )
      expect(compiled).toMatchObject({
        category,
        meaning: {
          label: { key: labelKey, version: 1 },
          unit_type: unitType,
          value: { type: 'string', value: summary },
        },
      })
      expect(compiled.about).toEqual(nora)

      const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        { ...source, userMessage: summary },
        { ...extraction, sourceQuote: summary },
        compiled,
        sourceRef,
        {
          outcome: 'resolved',
          subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
          limitation: null,
        }
      )
      expect(candidate.meaning.subject).toEqual({
        tenant_id: TENANT_ID,
        object_type: 'contact',
        object_id: CONTACT_ID,
      })
      expect(
        validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok
      ).toBe(true)
    })
  }

  it('reports an unrepresented person proposal the model could not bind to a person or company', () => {
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [
          {
            category: 'person_attribute',
            source_act: 'assertion' as const,
            label_key: 'person.attribute',
            summary: 'Her website is norasonntag.com.',
          },
          {
            category: 'person_relation',
            source_act: 'assertion' as const,
            label_key: 'person.relation',
            summary: 'They are a customer.',
            about: { kind: 'initiative', name: 'Wiki rollout' },
          },
        ],
        compileContext
      )
    ).toThrow('CHAT_ATOMIC_UNIT_SUBJECT_UNREPRESENTED')
  })

  it('refuses to store person knowledge against the conversation itself', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'person_attribute',
          source_act: 'assertion' as const,
          label_key: 'person.attribute',
          summary: "Nora' website is norasonntag.com.",
          about: nora,
        },
      ],
      compileContext
    )
    // No binding: the candidate falls back to the chat thread as subject, which the label contract
    // does not allow. A person fact with no person is not knowledge.
    const unbound = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      compiled,
      sourceRef
    )
    expect(unbound.meaning.subject.object_type).toBe('chat_thread')
    const shape = validateAtomicUnitCandidate(unbound, {
      expected_tenant_id: TENANT_ID,
      mode: 'shape',
    })
    expect(shape.ok).toBe(false)
    expect(shape.ok === false && shape.reasons).toContain('invalid_ref')
  })

  it('keeps the specialized label when the named contact resolves exactly', () => {
    const quote = 'Lea Probst T100724 schreibt ihre Rechnungen mit Moco.'
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          assertion_id: 'a1',
          category: 'person_attribute',
          source_act: 'assertion' as const,
          label_key: 'person.attribute',
          summary: 'Lea Probst T100724 schreibt ihre Rechnungen mit Moco.',
          source_quote: quote,
          source_start: 0,
          source_end: quote.length,
          about: { kind: 'contact', name: 'Lea Probst T100724' },
        },
      ],
      compileContext
    )
    const binding = {
      outcome: 'resolved' as const,
      subject: { tenant_id: TENANT_ID, object_type: 'contact' as const, object_id: CONTACT_ID },
      limitation: null,
    }

    const bound = compiled
    expect(bound.meaning.label.key).toBe('person.attribute')
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      bound,
      sourceRef,
      binding
    )
    expect(candidate.meaning.subject).toEqual(binding.subject)
  })

  it('compiles the time the user stated into the assertion valid time, at the stated precision', () => {
    const cases = [
      ['2026', '2026-01-01T00:00:00.000Z'],
      ['2026-08', '2026-08-01T00:00:00.000Z'],
      ['2026-08-14', '2026-08-14T00:00:00.000Z'],
      ['2026-08-14T09:30:00.000Z', '2026-08-14T09:30:00.000Z'],
    ] as const

    for (const [stated, expected] of cases) {
      const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [
          {
            category: 'person_biography_event',
            source_act: 'assertion' as const,
            label_key: 'person.biography_event',
            summary: 'Nora founded a Lektorat business.',
            about: nora,
            occurred_at: stated,
          },
        ],
        compileContext
      )
      expect(compiled.valid_time).toEqual({ from: expected })

      const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        source,
        extraction,
        compiled,
        sourceRef,
        {
          outcome: 'resolved',
          subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
          limitation: null,
        }
      )
      expect(candidate.meaning.valid_time).toEqual({ from: expected })
      expect(
        validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok
      ).toBe(true)
    }
  })

  it('leaves the valid time unset when the user stated no time', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'person_biography_event',
          source_act: 'assertion' as const,
          label_key: 'person.biography_event',
          summary: 'Nora founded a Lektorat business.',
          about: nora,
        },
      ],
      compileContext
    )
    expect(compiled.valid_time).toBeUndefined()
    expect(
      preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
        source,
        extraction,
        compiled,
        sourceRef,
        {
          outcome: 'resolved',
          subject: { tenant_id: TENANT_ID, object_type: 'contact', object_id: CONTACT_ID },
          limitation: null,
        }
      ).meaning.valid_time
    ).toBeUndefined()
  })

  it('ignores a stated time on a label that has nowhere to put it', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'person_attribute',
          source_act: 'assertion' as const,
          label_key: 'person.attribute',
          summary: "Nora' website is norasonntag.com.",
          about: nora,
          occurred_at: '2026-08',
        },
      ],
      compileContext
    )
    expect(compiled.valid_time).toBeUndefined()
  })

  it('rejects a time the user could not have stated that way', () => {
    for (const occurred_at of ['August 2026', 'last summer', '2026-13-01', '']) {
      expect(
        envelope.safeParse({
          source_message_id: USER_MESSAGE_ID,
          source_quote: 'Nora founded a Lektorat business.',
          source_attribution: 'user_explicit' as const,
          abstain: false,
          proposals: [
            {
              category: 'person_biography_event',
              source_act: 'assertion' as const,
              label_key: 'person.biography_event',
              summary: 'Nora founded a Lektorat business.',
              about: nora,
              occurred_at,
            },
          ],
        }).success
      ).toBe(occurred_at === '2026-13-01')
    }
    // A syntactically plausible but non-existent date parses on the wire and is dropped by the
    // server rather than stored as a fabricated instant.
    expect(
      preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [
          {
            category: 'person_biography_event',
            source_act: 'assertion' as const,
            label_key: 'person.biography_event',
            summary: 'Nora founded a Lektorat business.',
            about: nora,
            occurred_at: '2026-13-01',
          },
        ],
        compileContext
      )[0].valid_time
    ).toBeUndefined()
  })

  it('keeps an unknown label unrepresented instead of admitting a fabricated label', () => {
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
        [
          {
            category: 'person_relation',
            source_act: 'assertion' as const,
            label_key: 'person.invented_by_the_model',
            summary: 'Nora is a customer.',
            about: nora,
          },
        ],
        compileContext
      )
    ).toThrow('CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT')
    expect(getAtomicLabelDefinition('person.invented_by_the_model', 1)).toBeUndefined()
  })

  it('keeps every person label on the only conflict strategy the head path can act on', () => {
    for (const key of ['person.relation', 'person.attribute', 'person.style_note']) {
      const decision = preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
        candidate: { ...authorityCandidate, labelKey: key },
        registry: registryResolution,
        currentHead: { currentUnitId: CURRENT_UNIT_ID },
      })
      expect(decision.headAction).toBe('contest')
      expect(decision.activation).toBe('activate')
    }
    // A biography event is an event: it never competes for a current head at all.
    expect(
      preparedAtomicUnitChatMaterializationInternals.resolveChatAuthority({
        candidate: { ...authorityCandidate, labelKey: 'person.biography_event' },
        registry: registryResolution,
        currentHead: { currentUnitId: CURRENT_UNIT_ID },
      }).headAction
    ).toBe('historical_only')
  })
})

describe('chat extractor v4 — validity-window and self-containment parity (ledger 0844)', () => {
  const envelope = v10FixtureSchema()
  const compileContext = {
    sourceMessageId: USER_MESSAGE_ID,
    provider: 'deepseek',
    model: 'deepseek-v4-flash',
  }
  const constraint = {
    category: 'constraint',
    source_act: 'assertion' as const,
    label_key: 'chat.stable_constraint',
    summary: 'Fabian ist am Montag, 16.03.2026, nicht verf\u00fcgbar.',
  } as const

  it('round-trips a resolved whole-day validity window through the strict envelope', () => {
    const parsed = envelope.safeParse({
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Am Montag bin ich nicht verf\u00fcgbar.',
      source_attribution: 'user_explicit' as const,
      abstain: false,
      proposals: [{ ...constraint, valid_from: '2026-03-16', valid_until: '2026-03-16' }],
    })
    expect(parsed.success).toBe(true)
    if (!parsed.success) return
    expect(parsed.data.proposals[0]).toMatchObject({
      valid_from: '2026-03-16',
      valid_until: '2026-03-16',
    })
  })

  it('rejects a reversed window and any non-date wire value', () => {
    const base = {
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Am Montag bin ich nicht verf\u00fcgbar.',
      source_attribution: 'user_explicit' as const,
    }
    expect(
      envelope.safeParse({
        ...base,
        proposals: [{ ...constraint, valid_from: '2026-03-17', valid_until: '2026-03-16' }],
      }).success
    ).toBe(false)
    expect(
      envelope.safeParse({ ...base, proposals: [{ ...constraint, valid_until: 'next Monday' }] })
        .success
    ).toBe(false)
  })

  it('compiles the window into Vienna whole-day bounds on the candidate meaning', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [{ ...constraint, valid_from: '2026-03-16', valid_until: '2026-03-16' }],
      compileContext
    )
    // 16.03.2026 is CET (+1): the Vienna day runs 15.03 23:00Z .. 16.03 22:59:59.999Z — the same
    // bounds the email compiler test pins, because both families compile through the shared helper.
    expect(compiled.valid_time).toEqual({
      from: '2026-03-15T23:00:00.000Z',
      until: '2026-03-16T22:59:59.999Z',
    })
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      compiled,
      sourceRef
    )
    expect(candidate.meaning.valid_time).toEqual({
      from: '2026-03-15T23:00:00.000Z',
      until: '2026-03-16T22:59:59.999Z',
    })
    expect(
      validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok
    ).toBe(true)
  })

  it('lets a resolved window take precedence over a stated biography time', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        {
          category: 'person_biography_event',
          source_act: 'assertion' as const,
          label_key: 'person.biography_event',
          summary: 'Nora ist von 16.03.2026 bis 20.03.2026 auf Fortbildung.',
          about: { kind: 'contact', name: 'Nora Berger' },
          occurred_at: '2026-08',
          valid_from: '2026-03-16',
          valid_until: '2026-03-20',
        },
      ],
      compileContext
    )
    expect(compiled.valid_time).toEqual({
      from: '2026-03-15T23:00:00.000Z',
      until: '2026-03-20T22:59:59.999Z',
    })
  })

  it('drops a window that does not resolve to real instants while keeping the statement', () => {
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [{ ...constraint, valid_from: '2026-13-01', valid_until: '2026-13-01' }],
      compileContext
    )
    expect(compiled).toBeDefined()
    expect(compiled.valid_time).toBeUndefined()
    expect(compiled.meaning.value).toEqual({ type: 'string', value: constraint.summary })
  })

  it('carries both owner-ruled rules and the resolution anchor in the prompt contract', () => {
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toContain('self-contained')
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toContain('valid_from/valid_until')
    expect(CHAT_ATOMIC_UNIT_EXTRACTION_SYSTEM_PROMPT).toContain('current_user_message_stated_at')
    const input = buildExtractorInput({
      tenantId: TENANT_ID,
      requestedByUserId: USER_ID,
      threadId: THREAD_ID,
      turnId: TURN_ID,
      runId: RUN_ID,
      userMessageId: USER_MESSAGE_ID,
      userMessage: 'Am Montag bin ich nicht verf\u00fcgbar.',
      userMessageStatedAt: '2026-03-13T09:00:00.000Z',
      context: [],
    })
    expect(JSON.parse(input)).toMatchObject({
      current_user_message_stated_at: '2026-03-13T09:00:00.000Z',
    })
  })

  it('serializes known memory as bounded DATA in the fixed JSON payload', () => {
    const input = buildExtractorInput({ tenantId: TENANT_ID, requestedByUserId: USER_ID,
      threadId: THREAD_ID, turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
      userMessage: 'Nora schreibt humorvoll.', userMessageStatedAt: '2026-03-13T09:00:00.000Z',
      context: [], alreadySavedAssertions: [{ renderedSentence: 'Nora schreibt humorvoll.' }] })
    expect(JSON.parse(input)).toMatchObject({ source_message_id: USER_MESSAGE_ID,
      current_user_message: 'Nora schreibt humorvoll.', bounded_context: [],
      known_memory: [{ id: 'm1', statement: 'Nora schreibt humorvoll.' }], known_concepts: [] })
    expect(input).not.toContain('already saved:')
    expect(input).not.toContain('Optional response-contract extension')
  })

  it('omits prior facts the canonical reader does not expose without suppressing source extraction', async () => {
    const execute = vi.fn().mockResolvedValue({ context: null })
    await expect(
      preparedAtomicUnitChatMaterializationInternals.readAlreadySavedSubjectAssertions(
        { execute } as never,
        source,
        { subjectRefId: OBJECT_REF_ID, labels: ['chat.source_fact'] }
      )
    ).resolves.toEqual([])
  })

  it('covers one whole message from an admitted source-fact v2 with identical fences', () => {
    const literal = 'Merk dir: Lea Probst T1825 schreibt ihre Rechnungen mit Moco.'
    const lineage = {
      objectType: 'chat_message',
      objectId: USER_MESSAGE_ID,
      sourceVersion: String(claimedJob.sourceVersion),
      sourceHash: claimedJob.sourceHash,
    }
    const assertion = {
      unitId: CURRENT_UNIT_ID,
      semanticFingerprint: 'c'.repeat(64),
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 2,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: literal } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      renderedSentence: literal,
      observedAt: '2026-10-20T18:25:27.970Z',
      sources: [lineage],
      evidenceRefs: [{ ...lineage, locatorType: 'text_span' }],
    }

    expect(
      preparedAtomicUnitChatMaterializationInternals.matchExactWholeSourceCoverage(
        { ...source, userMessage: literal },
        claimedJob,
        [assertion] as never
      )
    ).toMatchObject({ unitId: CURRENT_UNIT_ID })
  })

  it('does not cover additional source material from a shorter saved literal', () => {
    const literal = 'Merk dir: Lea Probst T1825 schreibt ihre Rechnungen mit Moco.'
    const lineage = {
      objectType: 'chat_message', objectId: USER_MESSAGE_ID,
      sourceVersion: String(claimedJob.sourceVersion), sourceHash: claimedJob.sourceHash,
    }
    const assertion = {
      unitId: CURRENT_UNIT_ID, semanticFingerprint: 'c'.repeat(64), unitType: 'fact',
      labelKey: 'chat.source_fact', labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: literal } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      renderedSentence: literal, observedAt: '2026-10-20T18:25:27.970Z',
      sources: [lineage], evidenceRefs: [{ ...lineage, locatorType: 'text_span' }],
    }

    expect(
      preparedAtomicUnitChatMaterializationInternals.matchExactWholeSourceCoverage(
        { ...source, userMessage: `${literal} Außerdem nutzt sie Papierbelege.` },
        claimedJob,
        [assertion] as never
      )
    ).toBeNull()
  })

  it('cannot cover a source when the canonical reader admits no assertion', () => {
    expect(
      preparedAtomicUnitChatMaterializationInternals.matchExactWholeSourceCoverage(
        { ...source, userMessage: 'Merk dir: Lea schreibt Rechnungen mit Moco.' },
        claimedJob,
        []
      )
    ).toBeNull()
  })

  it.each([
    ['source hash', { sourceHash: 'd'.repeat(64) }, {}],
    ['source version', { sourceVersion: '2' }, {}],
    ['evidence hash', {}, { sourceHash: 'd'.repeat(64) }],
    ['evidence version', {}, { sourceVersion: '2' }],
  ])('does not cover a stale %s fence', (_case, sourceOverride, evidenceOverride) => {
    const literal = 'Merk dir: Lea Probst T1825 schreibt ihre Rechnungen mit Moco.'
    const lineage = {
      objectType: 'chat_message', objectId: USER_MESSAGE_ID,
      sourceVersion: String(claimedJob.sourceVersion), sourceHash: claimedJob.sourceHash,
    }
    const assertion = {
      unitId: CURRENT_UNIT_ID, semanticFingerprint: 'c'.repeat(64), unitType: 'fact',
      labelKey: 'chat.source_fact', labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: literal } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      renderedSentence: literal, observedAt: '2026-10-20T18:25:27.970Z',
      sources: [{ ...lineage, ...sourceOverride }],
      evidenceRefs: [{ ...lineage, locatorType: 'text_span', ...evidenceOverride }],
    }
    expect(
      preparedAtomicUnitChatMaterializationInternals.matchExactWholeSourceCoverage(
        { ...source, userMessage: literal }, claimedJob, [assertion] as never
      )
    ).toBeNull()
  })

  it('reads current v2 and historical v1 facts through the same paginated DATA path', async () => {
    const assertion = (unit_id: string, value: string, label_schema_version = 1) => ({
      unit_id,
      unit_type: 'fact',
      label_key: 'chat.source_fact',
      label_schema_version,
      value: { type: 'string', value },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-10-20T08:00:00.000Z',
      lineage: { semantic_fingerprint: unit_id.replace(/-/gu, '').padEnd(64, '0').slice(0, 64) },
    })
    const execute = vi.fn()
      .mockResolvedValueOnce({
        context: {
          schema: 'sara.atomic-context-result.v2',
          current: { units: [{
            head: { exposure_state: 'active' },
            assertion: assertion(CURRENT_UNIT_ID, 'Current fact.', 2),
          }] },
          events: [{
            assertion: assertion(CANDIDATE_ID, 'Historical fact.'),
          }],
          coverage: { continuation_available: true },
          continuation_ref: 'current-page-2',
          events_continuation_ref: 'history-page-2',
        },
      })
      .mockResolvedValueOnce({
        context: {
          schema: 'sara.atomic-context-result.v2',
          current: { units: [] },
          events: [{
            assertion: assertion(CONTACT_ID, 'Older fact.'),
          }],
          coverage: { continuation_available: false },
          continuation_ref: null,
          events_continuation_ref: null,
        },
      })

    await expect(
      preparedAtomicUnitChatMaterializationInternals.readAlreadySavedSubjectAssertions(
        { execute } as never,
        source,
        { subjectRefId: OBJECT_REF_ID, labels: ['chat.source_fact'] }
      )
    ).resolves.toMatchObject([
      { unitId: CURRENT_UNIT_ID, renderedSentence: 'Current fact.', labelKey: 'chat.source_fact',
        labelSchemaVersion: 2 },
      { unitId: CANDIDATE_ID, renderedSentence: 'Historical fact.', labelKey: 'chat.source_fact' },
      { unitId: CONTACT_ID, renderedSentence: 'Older fact.', labelKey: 'chat.source_fact' },
    ])
    expect(execute).toHaveBeenNthCalledWith(1, expect.objectContaining({
      profile: 'timeline',
      label_keys: ['chat.source_fact'],
    }))
    expect(execute).toHaveBeenNthCalledWith(2, expect.objectContaining({
      after: 'current-page-2',
      events_after: 'history-page-2',
    }))
  })

  it('fully paginates current governed assertions for a stored correction handoff', async () => {
    const query = { select: vi.fn(), where: vi.fn(),
      executeTakeFirst: vi.fn().mockResolvedValue({ subject_object_ref_id: OBJECT_REF_ID }) }
    query.select.mockReturnValue(query); query.where.mockReturnValue(query)
    const assertion = (unit_id: string, label_key: string, value: string) => ({
      unit_id, unit_type: 'fact', label_key, label_schema_version: 1,
      value: { type: 'string', value },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-10-20T08:00:00.000Z',
      lineage: { semantic_fingerprint: unit_id.replace(/-/gu, '').padEnd(64, '0').slice(0, 64) } })
    const execute = vi.fn().mockResolvedValueOnce({ context: {
      schema: 'sara.atomic-context-result.v2', status: 'success',
      current: { units: [{ head: { exposure_state: 'active' },
        assertion: assertion(CURRENT_UNIT_ID, 'person.style_note', 'Lea nutzt Moco.') }] },
      coverage: { status: 'complete', continuation_available: true, limitations: [] },
      omitted_count: 0, continuation_ref: 'current-page-2' } }).mockResolvedValueOnce({ context: {
      schema: 'sara.atomic-context-result.v2', status: 'success',
      current: { units: [{ head: { exposure_state: 'active' },
        assertion: assertion(CANDIDATE_ID, 'person.attribute', 'Lea arbeitet in Wien.') }] },
      coverage: { status: 'complete', continuation_available: false, limitations: [] },
      omitted_count: 0, continuation_ref: null } })

    await expect(preparedAtomicUnitChatMaterializationInternals
      .readCurrentSubjectCorrectionContext({ selectFrom: vi.fn(() => query) } as never,
        { execute } as never, { tenantId: TENANT_ID, requestedByUserId: USER_ID }, CANDIDATE_ID))
      .resolves.toEqual({ coverage: 'complete', omittedCount: 0, limitations: [], candidates: [
        { unitId: CURRENT_UNIT_ID, labelKey: 'person.style_note', currentSentence: 'Lea nutzt Moco.' },
        { unitId: CANDIDATE_ID, labelKey: 'person.attribute', currentSentence: 'Lea arbeitet in Wien.' } ] })
    expect(execute).toHaveBeenNthCalledWith(1, expect.objectContaining({
      profile: 'current', object_ref_id: OBJECT_REF_ID, limit: 100 }))
    expect(execute.mock.calls[0]?.[0]).not.toHaveProperty('label_keys')
    expect(execute).toHaveBeenNthCalledWith(2, expect.objectContaining({ after: 'current-page-2' }))
  })

  it('maps one semantic match from the supplied local memory identities in a single extraction call', async () => {
    const candidates = [
      { unitId: CURRENT_UNIT_ID, renderedSentence: 'Lea invoices with another tool.' },
      { unitId: CANDIDATE_ID, renderedSentence: 'Lea writes her invoices with Moco.' },
    ].map((candidate) => ({
      ...candidate,
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: candidate.renderedSentence } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observedAt: '2026-10-20T08:00:00.000Z',
    }))
    const extract = vi.fn().mockResolvedValue({
      sourceAttribution: 'user_explicit',
      proposals: [],
      alreadySavedSentence: 'Lea writes her invoices with Moco.',
      unsupportedReasons: [],
      unstoredStatements: [],
    })

    await expect(
      preparedAtomicUnitChatMaterializationInternals.findSemanticallySavedAssertion(
        { extract } as never,
        source,
        'Lea uses Moco for invoicing.',
        candidates as never
      )
    ).resolves.toMatchObject({ unitId: CANDIDATE_ID })
    expect(extract).toHaveBeenCalledOnce()
    expect(extract).toHaveBeenCalledWith(expect.objectContaining({
      userMessage: 'Lea uses Moco for invoicing.',
      contextCoverage: expect.objectContaining({ complete: true }),
      alreadySavedAssertions: [
        { id: 'm1', unitId: CURRENT_UNIT_ID, renderedSentence: 'Lea invoices with another tool.' },
        { id: 'm2', unitId: CANDIDATE_ID, renderedSentence: 'Lea writes her invoices with Moco.' },
      ],
    }))
  })

  it('keeps current literal evidence while reusing the governed immutable meaning', () => {
    const current = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      source,
      extraction,
      extraction.proposals[0],
      sourceRef
    )
    const priorValue = {
      type: 'structured' as const,
      schema_id: 'source_literal.v1' as const,
      fields: { quote: 'Lea writes her invoices with Moco.' },
    }
    const merged = preparedAtomicUnitChatMaterializationInternals.applyGovernedSemanticMerge(
      current,
      {
        unitId: CURRENT_UNIT_ID,
        semanticFingerprint: 'a'.repeat(64),
        renderedSentence: priorValue.fields.quote,
        unitType: current.meaning.unit_type,
        labelKey: current.meaning.label.key,
        labelSchemaVersion: current.meaning.label.version,
        value: priorValue,
        qualifiers: current.meaning.qualifiers,
        observedAt: '2026-10-19T08:00:00.000Z',
      }
    )
    expect(merged.meaning.value).toEqual(priorValue)
    expect(merged.meaning.observed_at).toBe('2026-10-19T08:00:00.000Z')
    expect(merged.evidence_refs).toEqual(current.evidence_refs)
    expect(merged.evidence_refs[0]).toMatchObject({ locator: { type: 'text_span', segment_ref: sourceRef.object, start_offset: source.userMessage.indexOf(extraction.sourceQuote), end_offset: source.userMessage.indexOf(extraction.sourceQuote) + extraction.sourceQuote.length }, provenance: { source: 'owner', form: 'summarized', origin: 'chat' } })
  })

  it.each([
    ['ordinary abstention', {
      sourceAttribution: 'user_explicit', proposals: [], abstentionReason: 'uncertain',
    }],
    ['a genuinely new fact', {
      sourceAttribution: 'user_explicit', proposals: [{ meaning: {} }],
    }],
    ['no completed extraction', null],
  ])('does not merge %s', async (_case, result) => {
    const candidate = {
      unitId: CURRENT_UNIT_ID,
      renderedSentence: 'Lea writes her invoices with Moco.',
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Lea writes her invoices with Moco.' } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observedAt: '2026-10-20T08:00:00.000Z',
    }
    await expect(
      preparedAtomicUnitChatMaterializationInternals.findSemanticallySavedAssertion(
        { extract: vi.fn().mockResolvedValue(result) } as never,
        source,
        'Lea uses Moco for invoicing.',
        [candidate] as never
      )
    ).resolves.toBeNull()
  })

  it('declines an internal semantic-match sentence absent from governed DATA', async () => {
    const candidate = {
      unitId: CURRENT_UNIT_ID,
      renderedSentence: 'Lea writes her invoices with Moco.',
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Lea writes her invoices with Moco.' } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observedAt: '2026-10-20T08:00:00.000Z',
    }
    await expect(
      preparedAtomicUnitChatMaterializationInternals.findSemanticallySavedAssertion(
        { extract: vi.fn().mockResolvedValue({
          sourceAttribution: 'user_explicit', proposals: [], alreadySavedSentence: 'Unknown fact.',
        }) } as never,
        source,
        'Lea uses Moco for invoicing.',
        [candidate] as never
      )
    ).resolves.toBeNull()
  })

  it('declines an ordinary abstention that also claims a saved match', async () => {
    const candidate = {
      unitId: CURRENT_UNIT_ID,
      renderedSentence: 'Lea writes her invoices with Moco.',
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Lea writes her invoices with Moco.' } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observedAt: '2026-10-20T08:00:00.000Z',
    }
    await expect(
      preparedAtomicUnitChatMaterializationInternals.findSemanticallySavedAssertion(
        { extract: vi.fn().mockResolvedValue({
          sourceAttribution: 'user_explicit',
          proposals: [],
          alreadySavedSentence: candidate.renderedSentence,
          abstentionReason: 'uncertain',
        }) } as never,
        source,
        'Lea uses Moco for invoicing.',
        [candidate] as never
      )
    ).resolves.toBeNull()
  })

  // The old sentence match survives only for internal doubles; it is rejected on the v10 wire.
  it.each([
    ['unknown sentence', { already_saved_sentence: 'Unknown.', abstain: false, proposals: [] }],
    ['ordinary abstention', {
      already_saved_sentence: 'Saved.', abstain: true, abstention_reason: 'uncertain', proposals: [],
    }],
    ['a competing proposal', {
      already_saved_sentence: 'Saved.', abstain: false, proposals: [{
        category: 'source_fact', source_act: 'assertion' as const, label_key: 'chat.source_fact', summary: 'New.',
        source_quote: 'New.',
      }],
    }],
    ['an unsupported statement', {
      already_saved_sentence: 'Saved.', abstain: false, proposals: [],
      unsupported_statements: [{ source_quote: 'New.' }],
    }],
  ])('rejects an invalid already_saved_sentence envelope: %s', (_case, variant) => {
    const envelope = ({ unsupported_statements: [],
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Lea uses Moco.',
      source_attribution: 'user_explicit' as const,
      ...variant,
    })
    expect(() =>
      preparedAtomicUnitChatMaterializationInternals.validateAlreadySavedMatchEnvelope(
        envelope,
        [{ renderedSentence: 'Saved.' }]
      )
    ).toThrow('CHAT_ATOMIC_UNIT_ALREADY_SAVED_MATCH_INVALID')
  })

  it('matches the exact escaped DATA serialization without normalizing stored line breaks', () => {
    const sentence = 'Saved\r\nexactly.'
    const serialized = preparedAtomicUnitChatMaterializationInternals
      .serializeAlreadySavedSentence(sentence)
    expect(serialized).toBe('Saved\\r\\nexactly.')
    const envelope = ({ unsupported_statements: [],
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Repeat.',
      source_attribution: 'user_explicit' as const,
      abstain: false,
      proposals: [],
      already_saved_sentence: serialized,
    })
    expect(preparedAtomicUnitChatMaterializationInternals.validateAlreadySavedMatchEnvelope(
      envelope,
      [{ renderedSentence: sentence }]
    )).toBe(serialized)
    expect(() => preparedAtomicUnitChatMaterializationInternals.validateAlreadySavedMatchEnvelope(
      { ...envelope, already_saved_sentence: 'Saved exactly.' },
      [{ renderedSentence: sentence }]
    )).toThrow('CHAT_ATOMIC_UNIT_ALREADY_SAVED_MATCH_INVALID')
  })

  it.each([
    ['present', { already_saved_sentence: 'Saved.' }, true],
    ['absent', {}, false],
  ])('logs only whether the raw already_saved_sentence field is %s', (_case, decoded, present) => {
    const info = vi.spyOn(console, 'info').mockImplementation(() => {})
    preparedAtomicUnitChatMaterializationInternals.logRawAlreadySavedFieldPresence(decoded, {
      runId: RUN_ID,
      userMessageId: USER_MESSAGE_ID,
    })
    expect(info).toHaveBeenCalledWith('[Chat Atomic Unit extraction]', {
      event: 'raw_already_saved_sentence_field',
      run_id: RUN_ID,
      source_message_id: USER_MESSAGE_ID,
      present,
    })
    expect(JSON.stringify(info.mock.calls)).not.toContain('Saved.')
    info.mockRestore()
  })

  it.each([
    ['access is revoked', { context: null }],
    ['the governed unit changes', {
      context: {
        schema: 'sara.atomic-context-result.v2',
        current: { units: [] },
        events: [{ assertion: {
          unit_id: CURRENT_UNIT_ID,
          unit_type: 'fact',
          label_key: 'chat.source_fact',
          label_schema_version: 1,
          value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Changed.' } },
          qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
          observed_at: '2026-10-20T08:00:00.000Z',
          lineage: { semantic_fingerprint: 'b'.repeat(64) },
        } }],
        coverage: { continuation_available: false },
        continuation_ref: null,
        events_continuation_ref: null,
      },
    }],
  ])('drops a preflight semantic match when %s before reconciliation', async (_case, response) => {
    const expected = {
      unitId: CURRENT_UNIT_ID,
      semanticFingerprint: 'a'.repeat(64),
      unitType: 'fact',
      labelKey: 'chat.source_fact',
      labelSchemaVersion: 1,
      value: { type: 'structured', schema_id: 'source_literal.v1', fields: { quote: 'Original.' } },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      renderedSentence: 'Original.',
      observedAt: '2026-10-20T08:00:00.000Z',
    }
    await expect(
      preparedAtomicUnitChatMaterializationInternals.revalidateSemanticallySavedAssertion(
        { execute: vi.fn().mockResolvedValue(response) } as never,
        source,
        OBJECT_REF_ID,
        expected as never
      )
    ).resolves.toBeNull()
  })

  it('rejects the superseded already_saved_unit_id model field as unknown', () => {
    const parsed = preparedAtomicUnitChatMaterializationInternals.extractorEnvelopeSchema.safeParse({
      source_message_id: USER_MESSAGE_ID,
      source_quote: 'Nora schreibt humorvoll.',
      source_attribution: 'user_explicit' as const,
      abstain: false,
      proposals: [{
        category: 'person_style_note',
        source_act: 'assertion' as const,
        label_key: 'person.style_note',
        summary: 'Nora schreibt humorvoll.',
        source_quote: 'Nora schreibt humorvoll.',
        about: { kind: 'contact', name: 'Nora' },
        already_saved_unit_id: '75000000-0000-4000-8000-000000000001',
      }],
    })

    expect(parsed.success).toBe(false)
  })
})

describe('chat source-fact fallback contract', () => {
  const context = {
    sourceMessageId: USER_MESSAGE_ID,
    provider: 'fixture',
    model: 'fixture',
  }
  const quote = 'The price is 20 EUR and the delivery is Tuesday.'
  const generic = {
    assertion_id: 'a1',
    category: 'source_fact',
    source_act: 'assertion' as const,
    label_key: 'chat.source_fact',
    summary: 'The user gave a price.',
    source_quote: quote,
    source_start: 0,
    source_end: quote.length,
  }

  it('lets a valid specialized paraphrase win the same assertion while retaining another fact on the same quote', () => {
    const unsupported: string[] = []
    const compiled = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        generic,
        {
          ...generic,
          category: 'goal',
          source_act: 'assertion' as const,
          label_key: 'chat.current_goal',
          summary: 'Deliver the priced item on Tuesday.',
        },
        { ...generic, assertion_id: 'a2', summary: 'The user gave the price of 20 EUR.' },
      ],
      { ...context, onUnsupported: (reason) => unsupported.push(reason) }
    )
    expect(unsupported).toEqual([])
    expect(compiled.map((proposal) => proposal.meaning.label.key)).toEqual([
      'chat.current_goal',
      'chat.source_fact',
    ])
    expect(compiled[1].meaning.value).toEqual({ type: 'string', value: 'The user gave the price of 20 EUR.' })
    expect(compiled[1].source_quote).toBe(quote)
  })

  it('keeps a specialized legacy input but marks an ungroupable generic alternative incomplete', () => {
    const unsupported: string[] = []
    const compiled = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [
        generic,
        {
          category: 'goal',
          source_act: 'assertion' as const,
          label_key: 'chat.current_goal',
          summary: 'Deliver on Tuesday.',
          source_quote: quote,
          source_start: 0,
          source_end: quote.length,
        },
      ],
      { ...context, onUnsupported: (reason) => unsupported.push(reason) }
    )
    expect(compiled.map((proposal) => proposal.meaning.label.key)).toEqual(['chat.current_goal'])
    expect(unsupported).toContain('CHAT_ATOMIC_UNIT_SOURCE_ASSERTION_INVALID')
  })

  it('rejects a known category mismatch without admitting its generic alternative', () => {
    const unsupported: string[] = []
    const compiled = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [generic, { ...generic, category: 'constraint', source_act: 'assertion' as const, label_key: 'chat.current_goal' }],
      { ...context, onUnsupported: (reason) => unsupported.push(reason) }
    )
    expect(compiled).toEqual([])
    expect(unsupported).toContain('CHAT_ATOMIC_UNIT_UNSUPPORTED_STATEMENT')
  })

  it('keeps a long supporting quote separate from the bounded statement value', () => {
    const longQuote = 'ä'.repeat(33_000)
    const [long] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [{ ...generic, source_quote: longQuote, source_end: longQuote.length }], context)
    expect(long.meaning.value).toEqual({ type: 'string', value: generic.summary })
    expect(long.source_quote).toBe(longQuote)
    const unsupported: string[] = []
    expect(preparedAtomicUnitChatMaterializationInternals.compileModelProposals(
      [{ ...generic, summary: 'x'.repeat(8193) }],
      { ...context, onUnsupported: (reason) => unsupported.push(reason) })).toEqual([])
    expect(unsupported).toEqual(['CHAT_ATOMIC_UNIT_CANDIDATE_UNREPRESENTED'])
  })

})

describe('chat full-source extraction and truthful settlement', () => {
  const input = {
    tenantId: TENANT_ID,
    preparedJobId: 'prepared-job-1',
    workerId: 'worker-1',
    leaseGeneration: 1,
  }
  const envelope = {
    source_message_id: USER_MESSAGE_ID,
    source_quote: 'ship the feature',
    source_attribution: 'user_explicit' as const,
    abstain: false,
    proposals: [{ category: 'goal', source_act: 'assertion' as const, label_key: 'chat.current_goal', summary: 'Ship the feature.' }],
  }
  function pipeline(
    content: string | null,
    options: { finishReason?: string; rows?: typeof chatSourceRows } = {}
  ) {
    createCompletion.mockReset().mockResolvedValue({
      choices: [{ message: { content }, finish_reason: options.finishReason ?? 'stop' }],
    })
    const rows = options.rows ?? chatSourceRows
    const workingClaim = structuredClone(claimedJob) as Omit<typeof claimedJob, 'metrics'> & {
      metrics: Record<string, unknown>
    }
    const db = fakeSourceDb(rows, () => workingClaim.metrics)
    const yieldCheckpoint = vi.fn().mockImplementation(async (value) => {
      workingClaim.metrics = {
        ...workingClaim.metrics,
        ...value.metrics,
        checkpoint_version: value.expectedCheckpointVersion + 1,
      }
      return true
    })
    const complete = vi.fn().mockResolvedValue(true)
    const fail = vi.fn().mockResolvedValue(undefined)
    const stageArtifact = vi.fn().mockImplementation(async ({ artifact }) => {
      workingClaim.metrics = { ...workingClaim.metrics, ...artifact }
      return true
    })
    const materialize = vi.fn().mockImplementation(async (value) => {
      const issue = await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(
        value.proposal, value.extraction, value.source)
      return issue ? { status: 'rejected', reason: issue }
        : { status: 'activated', unitId: CURRENT_UNIT_ID }
    })
    const extractor = new OpenAIChatAtomicUnitSemanticExtractor(db, {
      resolve: vi.fn().mockResolvedValue({
        execution: {
          provider_name: 'test',
          model: 'test-model',
          apiKey: 'test-only',
          credentialId: 'test-credential',
        },
      }),
    } as never)
    const service = new PreparedAtomicUnitChatMaterializationPipelineService(db, {
      store: {
        loadClaimed: vi.fn().mockImplementation(async () => structuredClone(workingClaim)),
        stageArtifact,
      },
      extractor,
      materializer: { materialize },
      ledger: { complete, fail, yieldCheckpoint },
    })
    return { service, complete, fail, stageArtifact, materialize, yieldCheckpoint, workingClaim }
  }
  it('retains the exact owner-question quote and abstention reason without person materialization', async () => {
    const question = 'Mit welchem Mail-Tool arbeitet Nora?'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: question },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(JSON.stringify({
      ...envelope,
      source_quote: question,
      proposals: [{
        category: 'open_question',
        label_key: 'chat.open_question',
        summary: question,
        source_quote: question,
        source_act: 'request_to_assistant',
        about: { kind: 'contact', name: 'Nora' },
      }],
    }), { rows })
    const result = await test.service.executeClaimed(input)
    expect(result.completed).toBe(true)
    expect(test.materialize).toHaveBeenCalledOnce()
    expect(test.fail).not.toHaveBeenCalled()
    expect(test.stageArtifact).toHaveBeenLastCalledWith(expect.objectContaining({
      artifact: expect.objectContaining({
        rejected: 1,
        unstored_statements: [{
          source_quote: question,
          reason: 'CHAT_SPEECH_ACT_NOT_KNOWLEDGE',
        }],
      }),
    }))
  })

  it('completes a quote-free no-fact abstention without inventing evidence or retrying', async () => {
    const question = 'Woher weißt du, welches Mail-Tool Nora nutzt? Ohne etwas zu speichern.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: question },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(JSON.stringify({
      ...envelope,
      source_quote: '   ',
      abstain: true,
      abstention_reason: 'The user asks for a source and makes no assertion.',
      proposals: [],
    }), { rows })
    expect((await test.service.executeClaimed(input)).completed).toBe(true)
    expect(createCompletion).toHaveBeenCalledOnce()
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.fail).not.toHaveBeenCalled()
    expect(test.complete).toHaveBeenCalledOnce()
  })

  it.each([
    { abstain: false, proposals: envelope.proposals.map(proposal => ({ ...proposal, source_quote: '' })) },
    { abstain: true, proposals: envelope.proposals },
    { abstain: true, proposals: [], unsupported_statements: [{ source_quote: '' }] },
    { abstain: true, proposals: [], already_saved_sentence: 'Ship the feature.' },
    { abstain: true, proposals: [], abstention_reason: ' ' },
  ])('rejects malformed or inconsistent v10 factual output: %j', async (fields) => {
    const test = pipeline(JSON.stringify({
      ...envelope,
      source_quote: '',
      abstention_reason: 'No assertion.',
      ...fields,
    }))
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID'
    )
    expect(createCompletion).toHaveBeenCalledTimes(2)
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.complete).not.toHaveBeenCalled()
  })

  it('checks source identity even for a quote-free abstention', async () => {
    const test = pipeline(JSON.stringify({
      ...envelope,
      source_message_id: FINAL_MESSAGE_ID,
      source_quote: '',
      abstain: true,
      abstention_reason: 'No assertion.',
      proposals: [],
    }))
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_QUOTE_MISMATCH'
    )
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.complete).not.toHaveBeenCalled()
  })

  it.each([null, '', '{broken', '{"abstain":true}'])(
    'fails unreadable model output %s without recording considered abstention',
    async (content) => {
      const test = pipeline(content)
      await expect(test.service.executeClaimed(input)).rejects.toThrow(
        'CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID'
      )
      expect(test.complete).not.toHaveBeenCalled()
      expect(test.stageArtifact).not.toHaveBeenCalled()
      expect(test.fail).toHaveBeenCalledWith(
        expect.objectContaining({
          error: expect.objectContaining({ code: 'CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID' }),
        })
      )
    }
  )
  it('rejects parseable length output for an irreducible span without claiming considered abstention', async () => {
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: '😀' },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(JSON.stringify(envelope), { finishReason: 'length', rows })
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_MODEL_OUTPUT_TRUNCATED'
    )
    expect(test.complete).not.toHaveBeenCalled()
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.yieldCheckpoint).not.toHaveBeenCalled()
    expect(test.fail).toHaveBeenCalledOnce()
  })

  it('preserves valid considered abstention as a distinct positive control', async () => {
    const test = pipeline(
      JSON.stringify({
        ...envelope,
        abstain: true,
        proposals: [],
        abstention_reason: 'NO_SOURCE_ASSERTION',
      })
    )
    expect((await test.service.executeClaimed(input)).metrics.status).toBe('abstained')
    expect(test.complete).toHaveBeenCalledOnce()
    expect(test.fail).not.toHaveBeenCalled()
  })
  it('derives exact original offsets for a generic quote in a non-windowed extraction', async () => {
    const userContent = 'An ordinary fact. ship the feature'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: userContent },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(
      JSON.stringify({
        ...envelope,
        source_quote: userContent,
        proposals: [
          {
            assertion_id: 'a1',
            category: 'source_fact',
            source_act: 'assertion' as const,
            label_key: 'chat.source_fact',
            summary: 'An ordinary fact.',
            source_quote: 'An ordinary fact.',
          },
          {
            assertion_id: 'a2',
            category: 'goal',
            source_act: 'assertion' as const,
            label_key: 'chat.current_goal',
            summary: 'Ship the feature.',
            source_quote: 'ship the feature',
          },
        ],
      }),
      { rows }
    )
    expect((await test.service.executeClaimed(input)).metrics.source_complete).toBe(true)
    expect(test.materialize).toHaveBeenCalledTimes(2)
    expect(test.materialize.mock.calls[0][0].proposal).toMatchObject({
      source_quote: 'An ordinary fact.',
      source_span: { start: 0, end: 'An ordinary fact.'.length },
      meaning: {
        value: { type: 'string', value: 'An ordinary fact.' },
      },
    })
  })
  it('leaves a repeated generic quote incomplete without explicit original offsets', async () => {
    const userContent = 'Fact. Fact.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: userContent },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(
      JSON.stringify({
        ...envelope,
        source_quote: userContent,
        proposals: [
          {
            assertion_id: 'a1',
            category: 'source_fact',
            source_act: 'assertion' as const,
            label_key: 'chat.source_fact',
            summary: 'A fact was stated.',
            source_quote: 'Fact.',
          },
        ],
      }),
      { rows }
    )
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE'
    )
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.fail).toHaveBeenCalledWith(
      expect.objectContaining({ error: expect.objectContaining({ source_complete: false }) })
    )
  })
  it('delivers source and context beyond 4000 characters and eight messages and materializes every fact', async () => {
    const userContent =
      'Ordinary source detail. '.repeat(220) +
      Array.from({ length: 12 }, (_, i) => `Independent source-supported detail ${i}.`).join(' ') +
      'ship the feature'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: userContent },
        chatSourceRows.chat_messages[1],
        ...Array.from({ length: 10 }, (_, i) => ({
          ...chatSourceRows.chat_messages[0],
          id: `context-${i}`,
          content: 'Context detail. '.repeat(400) + `context-tail-${i}`,
        })),
      ],
    }
    const proposals = Array.from({ length: 12 }, (_, i) => ({
      ...envelope.proposals[0],
      summary: `Independent source-supported detail ${i}.`,
    }))
    const test = pipeline(JSON.stringify({ ...envelope, source_quote: userContent, proposals }), {
      rows,
    })
    const result = await test.service.executeClaimed(input)
    expect(result.completed).toBe(true)
    expect(test.materialize).toHaveBeenCalledTimes(12)
    const sent = JSON.parse(createCompletion.mock.calls[0][0].messages[1].content)
    expect(sent.current_user_message).toBe(userContent)
    expect(JSON.stringify(sent)).toContain('context-tail-9')
    expect(sent.bounded_context).toHaveLength(12)
    expect(result.metrics).toMatchObject({ processed: 12, activated: 12, source_complete: true })
  })
  it('keeps source provenance and prior coverage open when an unsupported label rolls back its partition', async () => {
    const test = pipeline(
      JSON.stringify({
        ...envelope,
        proposals: [
          ...envelope.proposals,
          { category: 'unknown', source_act: 'assertion' as const, label_key: 'unknown.fact', summary: 'An unsupported fact.' },
        ],
      })
    )
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE'
    )
    expect(test.materialize).toHaveBeenCalledOnce()
    expect(test.complete).not.toHaveBeenCalled()
    expect(test.stageArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        artifact: expect.objectContaining({
          source_hash: SOURCE_HASH,
          source_version: 1,
          source_object_ref_id: OBJECT_REF_ID,
          source_message_id: USER_MESSAGE_ID,
          unsupported: 1,
          processed: 0,
          activated: 0,
          unit_ids: [],
          source_complete: false,
        }),
      })
    )
    expect(JSON.stringify(test.stageArtifact.mock.calls)).not.toContain('An unsupported fact.')
  })
  it('records explicit unsupported statements without inventing a person.attribute fallback', async () => {
    const test = pipeline(
      JSON.stringify({
        ...envelope,
        proposals: [],
        unsupported_statements: [{ source_quote: 'ship the feature' }],
      })
    )
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE'
    )
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.complete).not.toHaveBeenCalled()
  })
  it.each(['source_hash', 'no_ai_usage'])(
    'rejects source mutation or revoked policy after provider work: %s',
    async (field) => {
      const rows = { ...chatSourceRows, object_ref: { ...chatSourceRows.object_ref } }
      const test = pipeline(JSON.stringify(envelope), { rows })
      createCompletion.mockImplementation(async () => {
        Object.assign(
          rows.object_ref,
          field === 'source_hash' ? { source_hash: 'c'.repeat(64) } : { no_ai_usage: true }
        )
        return {
          choices: [{ message: { content: JSON.stringify(envelope) }, finish_reason: 'stop' }],
        }
      })
      await expect(test.service.executeClaimed(input)).rejects.toThrow(
        'CHAT_ATOMIC_UNIT_SOURCE_FENCE_INVALID'
      )
      expect(test.materialize).not.toHaveBeenCalled()
      expect(test.complete).not.toHaveBeenCalled()
    }
  )
  it('processes every primary source span after measured input overflow without duplicate facts', async () => {
    const facts = Array.from({ length: 16 }, (_, i) => `I will deliver independent feature ${i}.`)
    const text = facts.join(' ')
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion.mockImplementation(async (request) => {
      const sent = JSON.parse(request.messages[1].content)
      if (sent.current_user_message.length > 300)
        throw Object.assign(new Error('measured input window overflow'), {
          code: 'context_length_exceeded',
        })
      const window = sent.source_window
      const owned = facts.filter(
        (fact) =>
          text.indexOf(fact) >= window.primaryStart && text.indexOf(fact) < window.primaryEnd
      )
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: sent.current_user_message,
                abstain: owned.length === 0,
                proposals: owned.map((fact) => ({
                  ...envelope.proposals[0],
                  summary: fact,
                  source_quote: fact,
                })),
              }),
            },
          },
        ],
      }
    })
    let result
    for (let part = 0; part < 40; part++) {
      result = await test.service.executeClaimed(input)
      if (result.completed) break
    }
    expect(result).toMatchObject({
      completed: true,
      metrics: {
        source_complete: true,
        processed: 16,
        activated: 16,
        remaining_source_span_count: 0,
      },
    })
    expect(test.materialize.mock.calls.map(([value]) => value.proposal.source_quote)).toEqual(facts)
    expect(test.complete).toHaveBeenCalledOnce()
    expect(test.fail).not.toHaveBeenCalled()
    const checkpoints = test.yieldCheckpoint.mock.calls.map(
      ([value]) => value.metrics.chat_continuation
    )
    expect(checkpoints.length).toBeGreaterThan(1)
    for (const checkpoint of checkpoints) {
      const spans = [...checkpoint.pending_spans, ...checkpoint.completed_spans].sort(
        (a, b) => a.start - b.start
      )
      expect(spans[0].start).toBe(0)
      expect(spans.at(-1).end).toBe(text.length)
      for (let i = 1; i < spans.length; i++) expect(spans[i].start).toBe(spans[i - 1].end)
    }
  })

  it('commits later supported spans while retaining unresolved source accounting', async () => {
    const facts = Array.from({ length: 12 }, (_, i) => `I will deliver verified feature ${i}.`)
    const text = facts.join(' ')
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion.mockImplementation(async (request) => {
      const sent = JSON.parse(request.messages[1].content)
      if (sent.current_user_message.length > 300)
        throw Object.assign(new Error('measured input window overflow'), {
          code: 'context_length_exceeded',
        })
      const window = sent.source_window
      const owned = facts.filter(
        (fact) =>
          text.indexOf(fact) >= window.primaryStart && text.indexOf(fact) < window.primaryEnd
      )
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: sent.current_user_message,
                proposals: owned.map((fact) => ({
                  ...envelope.proposals[0],
                  summary: fact,
                  source_quote: fact,
                })),
                unsupported_statements:
                  window.primaryStart === 0 ? [{ source_quote: facts[0] }] : [],
              }),
            },
          },
        ],
      }
    })

    let result
    for (let part = 0; part < 40; part++) {
      result = await test.service.executeClaimed(input)
      if (result.metrics.status === 'incomplete') break
    }

    expect(result).toMatchObject({
      completed: false,
      metrics: {
        status: 'incomplete',
        source_complete: false,
        processed: facts.length,
        activated: facts.length,
        unsupported: 1,
        remaining_source_span_count: 0,
        chat_continuation: {
          pending_spans: [],
          unsupported: 1,
          completed_spans: expect.any(Array),
        },
      },
    })
    expect(test.materialize.mock.calls.map(([value]) => value.proposal.source_quote)).toEqual(facts)
    expect(test.complete).not.toHaveBeenCalled()
    expect(test.fail).toHaveBeenCalledOnce()
    expect(test.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        retryAt: null,
        error: expect.objectContaining({
          code: 'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE',
          source_complete: false,
        }),
      })
    )
    const checkpoints = test.yieldCheckpoint.mock.calls.map(
      ([value]) => value.metrics.chat_continuation
    )
    expect(checkpoints.some((checkpoint) => checkpoint.unsupported === 1)).toBe(true)
    expect(checkpoints.some((checkpoint) => checkpoint.reasons.length > 0)).toBe(true)
    expect(test.workingClaim.metrics).toMatchObject({
      source_complete: false,
      chat_continuation: {
        pending_spans: [],
        unsupported: 1,
      },
    })

    const extractionCalls = createCompletion.mock.calls.length
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE'
    )
    expect(createCompletion).toHaveBeenCalledTimes(extractionCalls)
    expect(test.materialize).toHaveBeenCalledTimes(facts.length)
    expect(test.complete).not.toHaveBeenCalled()
  })

  it('owns a boundary-crossing fact once while adjacent text remains contextual', async () => {
    const text = 'I will ship the client. This includes the server.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    let first = true
    createCompletion.mockImplementation(async (request) => {
      if (first) {
        first = false
        return { choices: [{ finish_reason: 'length', message: { content: '{}' } }] }
      }
      const sent = JSON.parse(request.messages[1].content)
      const owns = sent.source_window.primaryStart === 0
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: sent.current_user_message,
                abstain: !owns,
                proposals: owns
                  ? [
                      {
                        ...envelope.proposals[0],
                        source_quote: text,
                        summary: 'Ship the client and server.',
                      },
                    ]
                  : [],
              }),
            },
          },
        ],
      }
    })
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect((await test.service.executeClaimed(input)).completed).toBe(true)
    expect(test.materialize).toHaveBeenCalledOnce()
    expect(test.materialize.mock.calls[0][0].proposal.source_span).toEqual({
      start: 0,
      end: text.length,
    })
  })

  it('invalidates a resumed checkpoint when an earlier context message changed', async () => {
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        ...chatSourceRows.chat_messages.map((row) => ({ ...row })),
        {
          ...chatSourceRows.chat_messages[0],
          id: 'earlier-context',
          content: 'Previous relevant context.',
        },
      ],
    }
    const test = pipeline(JSON.stringify(envelope), { rows })
    createCompletion.mockRejectedValue(
      Object.assign(new Error('measured input overflow'), { code: 'context_length_exceeded' })
    )
    await test.service.executeClaimed(input)
    rows.chat_messages[2].content = 'Changed previous context.'
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_CHECKPOINT_STALE_RESTART_REQUIRED'
    )
    expect(createCompletion).toHaveBeenCalledOnce()
    expect(test.materialize).not.toHaveBeenCalled()
  })

  it('rejects a prior context edit made during provider work before any intake', async () => {
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        ...chatSourceRows.chat_messages.map((row) => ({ ...row })),
        {
          ...chatSourceRows.chat_messages[0],
          id: 'earlier-context',
          content: 'Previous relevant context.',
        },
      ],
    }
    const test = pipeline(JSON.stringify(envelope), { rows })
    createCompletion.mockImplementation(async () => {
      rows.chat_messages[2].content = 'Changed previous context.'
      return {
        choices: [{ finish_reason: 'stop', message: { content: JSON.stringify(envelope) } }],
      }
    })
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_FENCE_INVALID'
    )
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.complete).not.toHaveBeenCalled()
  })

  it.each(['authentication_error', 'ETIMEDOUT', 'ECONNRESET'])(
    'does not partition or refund ordinary provider failure %s',
    async (code) => {
      const test = pipeline(null)
      createCompletion.mockRejectedValue(
        Object.assign(new Error('ordinary provider failure'), { code })
      )
      await expect(test.service.executeClaimed(input)).rejects.toThrow('ordinary provider failure')
      expect(test.yieldCheckpoint).not.toHaveBeenCalled()
      expect(test.complete).not.toHaveBeenCalled()
      expect(test.fail).toHaveBeenCalledOnce()
    }
  )

  it('resumes long single-sentence source windows without losing or duplicating facts', async () => {
    const sourceFacts = Array.from(
      { length: 64 },
      (_, index) => `fact${String(index).padStart(4, '0')}`
    )
    const userContent = `Context: ${sourceFacts.slice(0, -1).join(' ')}. ${sourceFacts.at(-1)}.`
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: userContent },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    const facts: string[] = []
    const primaryRanges: Array<[number, number]> = []
    createCompletion.mockImplementation(async (request) => {
      const payload = JSON.parse(request.messages[1].content) as {
        current_user_message: string
        source_window?: { start: number; primaryStart: number; primaryEnd: number }
      }
      if (payload.current_user_message.length > 120) {
        throw Object.assign(new Error('measured input window overflow'), {
          code: 'context_length_exceeded',
        })
      }
      const window = payload.source_window
      expect(window).toBeDefined()
      const primaryStart = window!.primaryStart
      const primaryEnd = window!.primaryEnd
      primaryRanges.push([primaryStart, primaryEnd])
      const pattern = /fact\d{4}/g
      pattern.lastIndex = primaryStart
      const proposals = []
      let match: RegExpExecArray | null
      while ((match = pattern.exec(userContent)) && match.index < primaryEnd) {
        if (match.index + match[0].length > primaryEnd) continue
        facts.push(match[0])
        proposals.push({
          ...envelope.proposals[0],
          summary: match[0],
          source_quote: match[0],
          source_start: match.index,
          source_end: match.index + match[0].length,
        })
      }
      expect(proposals.length).toBeGreaterThan(0)
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: proposals[0].source_quote,
                proposals,
              }),
            },
          },
        ],
      }
    })

    let result = await test.service.executeClaimed(input)
    let leases = 1
    while (!result.completed && leases < 100) {
      result = await test.service.executeClaimed(input)
      leases += 1
    }

    expect(result.completed).toBe(true)
    expect(leases).toBeGreaterThan(1)
    expect(test.materialize).toHaveBeenCalledTimes(64)
    expect([...facts].sort()).toEqual(
      Array.from({ length: 64 }, (_, index) => `fact${String(index).padStart(4, '0')}`)
    )
    const orderedRanges = [...primaryRanges].sort(([left], [right]) => left - right)
    expect(orderedRanges[0]?.[0]).toBe(0)
    for (let index = 1; index < orderedRanges.length; index += 1) {
      expect(orderedRanges[index - 1]?.[1]).toBe(orderedRanges[index]?.[0])
    }
    expect(orderedRanges.at(-1)?.[1]).toBe(userContent.length)
    expect(result.metrics).toMatchObject({ processed: 64, activated: 64, source_complete: true })
  })

  it('continues long unbroken Unicode source at grapheme boundaries without losing facts', async () => {
    const sourceGrapheme = '👩🏽‍💻'
    const sourceUnits = Array.from({ length: 65 }, () => sourceGrapheme)
    const userContent = sourceUnits.join('')
    const sourceSegments = sourceUnits.map((segment, index) => ({
      segment,
      index: index * sourceGrapheme.length,
    }))
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: userContent },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    const facts: string[] = []
    const primaryRanges: Array<[number, number]> = []
    createCompletion.mockImplementation(async (request) => {
      const payload = JSON.parse(request.messages[1].content) as {
        current_user_message: string
        source_window?: { start: number; primaryStart: number; primaryEnd: number }
      }
      if (payload.current_user_message.length > 120) {
        throw Object.assign(new Error('measured input window overflow'), {
          code: 'context_length_exceeded',
        })
      }
      const window = payload.source_window
      expect(window).toBeDefined()
      const primaryStart = window!.primaryStart
      const primaryEnd = window!.primaryEnd
      primaryRanges.push([primaryStart, primaryEnd])
      const proposals = sourceSegments.flatMap((segment, index) => {
        const sourceStart = segment.index
        const sourceEnd = sourceStart + segment.segment.length
        if (sourceStart < primaryStart || sourceEnd > primaryEnd) return []
        const fact = `grapheme${String(index).padStart(4, '0')}`
        facts.push(fact)
        return [
          {
            ...envelope.proposals[0],
            summary: fact,
            source_quote: segment.segment,
            source_start: sourceStart,
            source_end: sourceEnd,
          },
        ]
      })
      expect(proposals.length).toBeGreaterThan(0)
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: proposals[0].source_quote,
                proposals,
              }),
            },
          },
        ],
      }
    })

    let result = await test.service.executeClaimed(input)
    let leases = 1
    while (!result.completed && leases < 100) {
      result = await test.service.executeClaimed(input)
      leases += 1
    }

    const boundaries = new Set([
      0,
      ...sourceSegments.map((segment) => segment.index + segment.segment.length),
    ])
    expect(result.completed).toBe(true)
    expect(leases).toBeGreaterThan(1)
    expect(test.materialize).toHaveBeenCalledTimes(sourceUnits.length)
    expect([...facts].sort()).toEqual(
      Array.from(
        { length: sourceUnits.length },
        (_, index) => `grapheme${String(index).padStart(4, '0')}`
      )
    )
    for (const [start, end] of primaryRanges) {
      expect(boundaries.has(start)).toBe(true)
      expect(boundaries.has(end)).toBe(true)
    }
    expect(result.metrics).toMatchObject({
      processed: sourceUnits.length,
      activated: sourceUnits.length,
      source_complete: true,
    })
  })

  it('keeps an irreducible over-window statement incomplete with source provenance', async () => {
    const text = '😀'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion.mockRejectedValue(
      Object.assign(new Error('measured input window overflow'), {
        code: 'context_length_exceeded',
      })
    )
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_MODEL_INPUT_TOO_LARGE'
    )
    expect(test.yieldCheckpoint).toHaveBeenCalledOnce()
    expect(test.workingClaim.metrics).toMatchObject({
      source_complete: false,
      source_hash: SOURCE_HASH,
      remaining_source_span_count: 1,
    })
    expect(test.complete).not.toHaveBeenCalled()
  })

  it.each(['context-only', 'forged-offset'])(
    'rejects %s proposal ownership instead of materializing a duplicate or skipped source span',
    async (pole) => {
      const text = 'I will ship the client. I will ship the server.'
      const rows = {
        ...chatSourceRows,
        chat_messages: [
          { ...chatSourceRows.chat_messages[0], content: text },
          chatSourceRows.chat_messages[1],
        ],
      }
      const test = pipeline(null, { finishReason: 'length', rows })
      await test.service.executeClaimed(input)
      const quote = pole === 'context-only' ? 'I will ship the server.' : 'I will ship the client.'
      createCompletion.mockResolvedValue({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: text,
                proposals: [
                  {
                    ...envelope.proposals[0],
                    source_quote: quote,
                    ...(pole === 'forged-offset'
                      ? { source_start: 1, source_end: 1 + quote.length }
                      : {}),
                  },
                ],
              }),
            },
          },
        ],
      })
      await expect(test.service.executeClaimed(input)).rejects.toThrow(
        'CHAT_ATOMIC_UNIT_SOURCE_SPAN_INVALID'
      )
      expect(test.materialize).not.toHaveBeenCalled()
      expect(test.complete).not.toHaveBeenCalled()
    }
  )
  it('downgrades adjacent context before partitioning and visibly failing on an irreducible span', async () => {
    const text = 'I will ship the client. I will ship the server.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion.mockRejectedValue(
      Object.assign(new Error('measured input overflow'), { code: 'context_length_exceeded' })
    )
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect(test.workingClaim.metrics.chat_continuation).toMatchObject({ context_mode: 'primary' })
    expect(createCompletion).toHaveBeenCalledTimes(2)
    let failure: unknown
    for (let attempt = 0; attempt < 100 && !failure; attempt += 1) {
      try {
        expect((await test.service.executeClaimed(input)).completed).toBe(false)
      } catch (error) {
        failure = error
      }
    }
    expect(failure).toMatchObject({ message: 'CHAT_ATOMIC_UNIT_MODEL_INPUT_TOO_LARGE' })
    const sent = createCompletion.mock.calls.map(([request]) =>
      JSON.parse(request.messages[1].content)
    )
    expect(sent[2].current_user_message).toBe(
      text.slice(sent[2].source_window.primaryStart, sent[2].source_window.primaryEnd)
    )
    expect(sent[2].current_user_message.length).toBeLessThan(sent[1].current_user_message.length)
    expect(test.yieldCheckpoint).toHaveBeenCalled()
    expect(test.fail).toHaveBeenCalledOnce()
    expect(test.complete).not.toHaveBeenCalled()
  })

  it('awaits overflow checkpoint rejection and settles the failed lease instead of stranding running work', async () => {
    const test = pipeline(null)
    createCompletion.mockRejectedValue(
      Object.assign(new Error('measured input overflow'), { code: 'context_length_exceeded' })
    )
    test.yieldCheckpoint.mockRejectedValue(new Error('checkpoint transaction rejected'))
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'checkpoint transaction rejected'
    )
    expect(test.fail).toHaveBeenCalledOnce()
    expect(test.complete).not.toHaveBeenCalled()
  })
  it('rejects an empty proposal envelope that never explicitly declares considered abstention', async () => {
    const test = pipeline(JSON.stringify({ ...envelope, proposals: [], abstain: false }))
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID'
    )
    expect(test.complete).not.toHaveBeenCalled()
    expect(test.stageArtifact).not.toHaveBeenCalled()
  })
  it('preserves every earlier context message and a cross-message referent during output-only source splits', async () => {
    const text = 'I will handle it. I will send the report.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
        {
          ...chatSourceRows.chat_messages[0],
          id: 'context-project',
          content: 'The launch is Project Atlas.',
        },
        {
          ...chatSourceRows.chat_messages[1],
          id: 'context-question',
          content: 'Will you lead Project Atlas?',
        },
      ],
    }
    const test = pipeline(null, { rows })
    let first = true
    createCompletion.mockImplementation(async (request) => {
      if (first) {
        first = false
        return { choices: [{ finish_reason: 'length', message: { content: '{}' } }] }
      }
      const sent = JSON.parse(request.messages[1].content)
      expect(sent.current_user_message).toBe(text)
      expect(sent.bounded_context).toHaveLength(4)
      expect(sent.context_coverage).toMatchObject({
        complete: true,
        providedMessageCount: 4,
        totalMessageCount: 4,
        reason: 'full_context',
      })
      expect(JSON.stringify(sent.bounded_context)).toContain('Project Atlas')
      const ownsFirst = sent.source_window.primaryStart === 0
      return {
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: text,
                proposals: [
                  {
                    ...envelope.proposals[0],
                    source_quote: ownsFirst ? 'I will handle it.' : 'I will send the report.',
                    summary: ownsFirst ? 'Lead Project Atlas.' : 'Send the Project Atlas report.',
                  },
                ],
              }),
            },
          },
        ],
      }
    })
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect((await test.service.executeClaimed(input)).completed).toBe(true)
    expect(test.materialize).toHaveBeenCalledTimes(2)
    expect(
      test.materialize.mock.calls.filter(
        ([value]) => value.proposal.meaning.value.value === 'Lead Project Atlas.'
      )
    ).toHaveLength(1)
    expect(
      test.yieldCheckpoint.mock.calls.every(
        ([value]) => value.metrics.chat_continuation.context_mode === 'full'
      )
    ).toBe(true)
  })

  it('discloses missing historical context after input overflow and keeps an unresolved referent incomplete', async () => {
    const text = 'Yes.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
        { ...chatSourceRows.chat_messages[1], id: 'context-question', content: 'Are you Fred?' },
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion
      .mockRejectedValueOnce(
        Object.assign(new Error('measured input overflow'), { code: 'context_length_exceeded' })
      )
      .mockImplementation(async (request) => {
        const sent = JSON.parse(request.messages[1].content)
        expect(sent.bounded_context).toEqual([])
        expect(sent.context_coverage).toMatchObject({
          complete: false,
          providedMessageCount: 0,
          totalMessageCount: 3,
          reason: 'provider_input_limit',
        })
        return {
          choices: [
            {
              finish_reason: 'stop',
              message: {
                content: JSON.stringify({
                  ...envelope,
                  source_quote: text,
                  proposals: [],
                  unsupported_statements: [{ source_quote: text }],
                }),
              },
            },
          ],
        }
      })
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    await expect(test.service.executeClaimed(input)).resolves.toMatchObject({
      completed: false,
      metrics: {
        status: 'partial',
        source_complete: false,
        remaining_source_span_count: 1,
      },
    })
    await expect(test.service.executeClaimed(input)).rejects.toThrow(
      'CHAT_ATOMIC_UNIT_SOURCE_INCOMPLETE'
    )
    expect(test.materialize).not.toHaveBeenCalled()
    expect(test.complete).not.toHaveBeenCalled()
    expect(test.stageArtifact).toHaveBeenLastCalledWith(
      expect.objectContaining({
        artifact: expect.objectContaining({
          source_complete: false,
          context_coverage: expect.objectContaining({ complete: false, totalMessageCount: 3 }),
        }),
      })
    )
  })
  it('does not complete the whole source when only its first output partition explicitly abstains', async () => {
    const text = 'Hello there. I will ship the feature.'
    const rows = {
      ...chatSourceRows,
      chat_messages: [
        { ...chatSourceRows.chat_messages[0], content: text },
        chatSourceRows.chat_messages[1],
      ],
    }
    const test = pipeline(null, { rows })
    createCompletion
      .mockResolvedValueOnce({ choices: [{ finish_reason: 'length', message: { content: '{}' } }] })
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: text,
                abstain: true,
                proposals: [],
                abstention_reason: 'NO_SOURCE_ASSERTION_IN_PRIMARY_SPAN',
              }),
            },
          },
        ],
      })
      .mockResolvedValueOnce({
        choices: [
          {
            finish_reason: 'stop',
            message: {
              content: JSON.stringify({
                ...envelope,
                source_quote: text,
                proposals: [{ ...envelope.proposals[0], source_quote: 'I will ship the feature.' }],
              }),
            },
          },
        ],
      })
    await test.service.executeClaimed(input)
    expect((await test.service.executeClaimed(input)).completed).toBe(false)
    expect(test.complete).not.toHaveBeenCalled()
    expect((await test.service.executeClaimed(input)).completed).toBe(true)
    expect(test.materialize).toHaveBeenCalledOnce()
  })
})

const lifecycleObservedAt = new Date('2026-01-01T12:00:00Z')
const lifecycleHash = (value: string) => value.repeat(64)
function lifecycleCandidate(
  overrides: Partial<AtomicUnitCandidateRecord> = {}
): AtomicUnitCandidateRecord {
  return {
    id: '10000000-0000-4000-8000-000000000001',
    tenantId: '20000000-0000-4000-8000-000000000001',
    workspaceKey: TENANT_WORKSPACE_KEY,
    schemaVersion: 1,
    status: 'pending',
    statusVersion: 0,
    producerIdempotencyKey: lifecycleHash('1'),
    semanticFingerprint: lifecycleHash('2'),
    canonicalMeaningHash: lifecycleHash('3'),
    subject: {
      objectRefId: '30000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    primaryScope: {
      objectRefId: '30000000-0000-4000-8000-000000000001',
      objectType: 'initiative',
      objectId: 'initiative-1',
    },
    unitType: 'observation',
    labelKey: 'initiative.observed_target_date',
    labelSchemaVersion: 1,
    valueType: 'date',
    value: { type: 'date', value: '2026-08-01' },
    qualifierSchemaVersion: 1,
    qualifiers: {},
    extractorKind: 'deterministic',
    extractorVersion: '1.0.0',
    supportProposal: 'supported',
    persistenceIntent: 'object_scoped',
    proposalReasonCode: 'TEST_FIXTURE',
    limitations: {},
    sensitivity: 'internal',
    inheritedPolicy: {},
    trustTier: 'source_explicit',
    sourceSetHash: lifecycleHash('4'),
    evidenceSetHash: lifecycleHash('5'),
    fingerprintContractVersion: 1,
    sources: [
      {
        object: {
          objectRefId: '40000000-0000-4000-8000-000000000001',
          objectType: 'chat_message',
          objectId: 'message-1',
        },
        sourceVersion: 'v1',
        sourceHash: lifecycleHash('6'),
        addressHash: lifecycleHash('7'),
        role: 'origin',
        policyVersion: 3,
        sensitivity: 'internal',
        observedAt: lifecycleObservedAt,
        policySnapshot: { policy_version: 3, no_ai_usage: false },
      },
    ],
    evidence: [],
    originFence: { originRunId: 'run-1', ownershipEpoch: 2 },
    expiresAt: new Date('2026-07-19T12:00:00.000Z'),
    sealedAt: lifecycleObservedAt,
    createdAt: lifecycleObservedAt,
    ...overrides,
  }
}

describe('chat candidate lifetime and immutable producer replay', () => {
  const intake =
    preparedAtomicUnitChatMaterializationInternals.intakeChatCandidateWithStableLifecycle
  function storeWith(existing?: AtomicUnitCandidateRecord) {
    let persisted = existing
    const transaction = {
      getCandidateByProducerKey: vi.fn(async () => persisted),
      getCandidate: vi.fn(async () => persisted),
      insertCandidate: vi.fn(async (record: AtomicUnitCandidateRecord) => {
        persisted = { ...record, sealedAt: record.createdAt }
        return 'inserted' as const
      }),
    }
    const adapter = {
      transaction: async <T>(work: (trx: AtomicUnitTransaction) => Promise<T>) =>
        work(transaction as unknown as AtomicUnitTransaction),
    } as AtomicUnitPersistenceAdapter
    return { store: new AtomicUnitStore(adapter), transaction }
  }
  it('retains an existing expired producer lifetime without renewing it on later replay', async () => {
    const existing = lifecycleCandidate()
    const { store, transaction } = storeWith(existing)
    const later = new Date()
    const replay = lifecycleCandidate({
      createdAt: later,
      expiresAt: new Date(later.getTime() + 30 * 86_400_000),
    })
    const actual = await intake(store, replay)
    expect(actual.createdAt).toEqual(existing.createdAt)
    expect(actual.expiresAt).toEqual(existing.expiresAt)
    expect(actual.expiresAt.getTime()).toBeLessThan(Date.now())
    expect(transaction.insertCandidate).not.toHaveBeenCalled()
  })
  it('retains first-admission judgment provenance on an exact producer replay', async () => {
    const original = { state:'unjudged', reason:'billing', next_attempt_at:'2026-11-10T16:00:00Z' }
    const existing = lifecycleCandidate({ inheritedPolicy:{ memory_write_judgment:original } })
    const {store}=storeWith(existing)
    const actual=await intake(store,lifecycleCandidate({inheritedPolicy:{memory_write_judgment:{state:'unjudged',reason:'provider_error',next_attempt_at:'2026-11-10T17:00:00Z'}}}))
    expect(actual.inheritedPolicy.memory_write_judgment).toEqual(original)
  })
  it('does not rewrite a previously checked admission as unchecked on replay', async () => {
    const {store}=storeWith(lifecycleCandidate())
    const actual=await intake(store,lifecycleCandidate({inheritedPolicy:{memory_write_judgment:{state:'unjudged'}}}))
    expect(actual.inheritedPolicy.memory_write_judgment).toBeUndefined()
  })
  it('revalidates immutable meaning instead of trusting the existing producer record', async () => {
    const { store } = storeWith(lifecycleCandidate())
    await expect(
      intake(store, lifecycleCandidate({ value: { type: 'date', value: '2026-10-01' } }))
    ).rejects.toThrow('different candidate payload')
  })
  it.each(['future observation', 'reversed validity'] as const)(
    'preserves the %s rejection on replay',
    async (pole) => {
      const { store } = storeWith(lifecycleCandidate())
      const record = lifecycleCandidate(
        pole === 'future observation'
          ? { observedAt: new Date(Date.now() + 86_400_000) }
          : { validFrom: new Date('2026-10-02'), validUntil: new Date('2026-10-01') }
      )
      await expect(intake(store, record)).rejects.toThrow(
        'observation or validity timestamps are invalid'
      )
    }
  )
})


describe('1.74 chat object links', () => {
  const second = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
  function deps(two = false) {
    const base = subjectResolverDeps()
    return { ...base, contacts: { list: async () => ({ ...(await contactList(two ? 2 : 1)()),
      contacts: [{ ref: `person:${CONTACT_ID}`, display_name: 'ZQabc T2350', primary_email: 'a@example.invalid', emails: ['a@example.invalid'], company: null },
        ...(two ? [{ ref: `person:${second}`, display_name: 'ZQabc T2350', primary_email: 'b@example.invalid', emails: ['b@example.invalid'], company: null }] : [])],
      continuation: { supported: true, token: null },
    }) } as never }
  }
  const about = { kind: 'contact' as const, name: 'ZQabc T2350' }
  it('1.74 unique name yields exactly one target', async () => {
    const binding = await resolveChatAtomicUnitSubject(deps(), TENANT_ID, about, { text: 'ZQabc T2350 mag Golf.', userId: USER_ID })
    const targets = await chatStatementObjectTargets(deps(), { tenantId: TENANT_ID, requestedByUserId: USER_ID },
      { about } as never, binding, 'ZQabc T2350 mag Golf.')
    expect(targets.map(x => x.object_id)).toEqual([CONTACT_ID])
  })
  it('1.74 address selects exactly its candidate among two names', async () => {
    const binding = await resolveChatAtomicUnitSubject(deps(true), TENANT_ID, about,
      { text: 'ZQabc T2350 (b@example.invalid) fährt Rad.', userId: USER_ID })
    expect(binding.subject?.object_id).toBe(second)
  })
  it('1.74 ambiguous name has suggestions and zero targets', async () => {
    const binding = await resolveChatAtomicUnitSubject(deps(true), TENANT_ID, about, { text: 'ZQabc T2350 mag Jazz.', userId: USER_ID })
    expect(binding.subjectCandidates).toHaveLength(2)
    expect(await chatStatementObjectTargets(deps(true), { tenantId: TENANT_ID, requestedByUserId: USER_ID },
      { about } as never, { ...binding, subjectUnresolved: { ...about, candidate_count: 2 } }, 'ZQabc T2350 mag Jazz.')).toEqual([])
  })
  it('1.74 my wife links the contact and speaker once each', async () => {
    const binding = await resolveChatAtomicUnitSubject(deps(), TENANT_ID, about)
    const targets = await chatStatementObjectTargets(deps(), { tenantId: TENANT_ID, requestedByUserId: USER_ID },
      { about, also_about: [{ kind: 'user', name: 'speaker' }] } as never, binding, 'ZQabc T2350 ist meine Frau.')
    expect(targets.map(x => x.object_id)).toEqual([CONTACT_ID, USER_ID])
  })
})


describe('Link role by resolved object', () => {
  it.each([
    ['contact', 'about'],
    ['company', 'company'],
    ['initiative', 'project'],
    ['user', 'about'],
  ] as const)('%s resolves to the %s role', (objectType, role) => {
    expect(chatStatementObjectLinkRole({ object_type: objectType })).toBe(role)
  })
})


it('1.74 email domain me.com and Roman I do not attribute a statement to the speaker', async () => {
  const deps = subjectResolverDeps()
  const binding = { outcome: 'resolved' as const, subject: { tenant_id: TENANT_ID, object_type: 'contact' as const, object_id: CONTACT_ID }, limitation: null }
  const targets = await chatStatementObjectTargets(deps, { tenantId: TENANT_ID, requestedByUserId: USER_ID },
    {} as never, binding, 'Projekt I: Die Adresse von Erika ist erika@me.com.')
  expect(targets.map(target => target.object_id)).toEqual([CONTACT_ID])
})


describe('1.74 Nacharbeit — actual extractor wire and contact lookup', () => {
  const name = 'ZQ7e7e74d6cd T0201' // Form recorded in the W2 acceptance failure (NK2).
  const secondId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'
  async function extracted(aboutName: string, clause: string) {
    createCompletion.mockReset().mockResolvedValue({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ source_message_id: USER_MESSAGE_ID, abstain: false, proposals: [{
        assertion_id: 'a1', source_act: 'assertion', label_key: 'chat.source_fact', statement: clause,
        source_quote: clause, about: { kind: 'contact', name: aboutName },
        provenance: { speaker: 'owner', form: 'literal' },
      }], unsupported_statements: [] }),
    } }] })
    const extractor = new OpenAIChatAtomicUnitSemanticExtractor({} as never, {
      resolve: async () => ({ execution: { provider_name: 'test', model: 'test-model',
        apiKey: 'test-only', credentialId: 'test-credential' } }),
    } as never)
    const result = await extractor.extract({ tenantId: TENANT_ID, requestedByUserId: USER_ID,
      threadId: THREAD_ID, turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
      userMessage: `Merk dir: ${clause}`, userMessageStatedAt: '2026-11-03T01:00:00.000Z', context: [],
      userDisplayName: 'Test Nutzer' })
    expect(result?.proposals).toHaveLength(1)
    return result!.proposals[0]
  }
  function strictNamedBook(count: number) {
    const list = vi.fn(async ({ name: queryName }: { name: string }) => {
      const matched = queryName === name ? count : 0
      return { ...(await contactList(matched)()),
        contacts: matched ? [
          { ref: `person:${CONTACT_ID}`, display_name: name, primary_email: 'a@example.invalid', emails: ['a@example.invalid'], company: null },
          ...(matched === 2 ? [{ ref: `person:${secondId}`, display_name: name, primary_email: 'b@example.invalid', emails: ['b@example.invalid'], company: null }] : []),
        ] : [], continuation: { supported: true, token: null } }
    })
    return { list, dependencies: subjectResolverDeps({ contacts: { list } as never }) }
  }
  it.each(['Herr ', 'Herr Dr. Mag. ', 'Frau ', 'Dr. ', 'Mag. ', 'Prof. Ing. '])(
    'normalizes only leading honorifics %s at the shared lookup boundary', async prefix => {
      const { list, dependencies } = strictNamedBook(1)
      const binding = await resolveChatAtomicUnitSubject(dependencies, TENANT_ID,
        { kind: 'contact', name: prefix + name })
      expect(binding.subject?.object_id).toBe(CONTACT_ID)
      expect(list).toHaveBeenCalledWith(expect.objectContaining({ name }))
    })
  it('replays the live Herr X Y provider shape through extractor, compiler and unique-name resolution', async () => {
    const proposal = await extracted(`Herr ${name}`, `Herr ${name} mag Golf.`)
    const { dependencies } = strictNamedBook(1)
    const binding = await resolveChatAtomicUnitSubject(dependencies, TENANT_ID, proposal.about,
      { text: proposal.source_quote, userId: USER_ID })
    expect(binding.subject?.object_id).toBe(CONTACT_ID)
    expect(proposal.about?.name).toBe(`Herr ${name}`) // Original hint is immutable provenance.
    expect(await chatStatementObjectTargets(dependencies, { tenantId: TENANT_ID, requestedByUserId: USER_ID },
      proposal, binding, proposal.source_quote!)).toHaveLength(1)
  })
  it('uses an address after stripping Herr from two actual wire candidates', async () => {
    const proposal = await extracted(`Herr ${name}`, `Herr ${name} (b@example.invalid) fährt Rad.`)
    const { dependencies } = strictNamedBook(2)
    const binding = await resolveChatAtomicUnitSubject(dependencies, TENANT_ID, proposal.about,
      { text: proposal.source_quote, userId: USER_ID })
    expect(binding.subject?.object_id).toBe(secondId)
  })
  it('keeps two honorific-name candidates open with suggestions instead of claiming zero matches', async () => {
    const proposal = await extracted(`Herr ${name}`, `Herr ${name} mag Jazz.`)
    const { dependencies } = strictNamedBook(2)
    const binding = await resolveChatAtomicUnitSubject(dependencies, TENANT_ID, proposal.about,
      { text: proposal.source_quote, userId: USER_ID })
    expect(binding.subject).toBeNull()
    expect(binding.subjectUnresolved?.candidate_count).toBe(2)
    expect(binding.subjectCandidates).toHaveLength(2)
    expect(await chatStatementObjectTargets(dependencies, { tenantId: TENANT_ID, requestedByUserId: USER_ID },
      proposal, binding, proposal.source_quote!)).toEqual([])
  })
  it('preserves a bare alphanumeric third-party name from the provider and sends its identity instruction', async () => {
    const proposal = await extracted(name, `${name} mag Golf.`)
    const { dependencies } = strictNamedBook(1)
    expect((await resolveChatAtomicUnitSubject(dependencies, TENANT_ID, proposal.about)).subject?.object_id).toBe(CONTACT_ID)
    const request = createCompletion.mock.calls[0]?.[0]
    expect(request.messages[0].content).toContain('including an unfamiliar or alphanumeric proper name')
    expect(request.messages[0].content).toContain('Absence from known memory or the contact book never makes that person the speaker')
  })
  it('does not strip the start of an actual name or reinterpret a nameless statement', async () => {
    const list = vi.fn(contactList(1))
    await resolveChatAtomicUnitSubject(subjectResolverDeps({ contacts: { list } as never }), TENANT_ID,
      { kind: 'contact', name: 'Dragan Herrmann' })
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ name: 'Dragan Herrmann' }))
    expect(await resolveChatAtomicUnitSubject(subjectResolverDeps(), TENANT_ID, undefined))
      .toEqual({ outcome: 'thread_default', subject: null, limitation: null })
  })
})

it('does not treat a pass new proposal as proof that its earlier candidate snapshot is still current', async () => {
  const materializer = new GovernedChatAtomicUnitMaterializer({} as never)
  const isExecutionAllowed = vi.fn().mockResolvedValue(false)
  ;(materializer as unknown as { rollout: unknown }).rollout = { isExecutionAllowed }
  const find = (materializer as unknown as {
    findExplicitStatementSemanticMerge(input: unknown): Promise<unknown>
  }).findExplicitStatementSemanticMerge.bind(materializer)
  await expect(find({
    memoryPass: {}, // Internal authority is subsequently rechecked by the native source gate.
    memorySubject: { tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID },
    memoryScope: 'user', tenantId: TENANT_ID, requestedByUserId: USER_ID,
    threadId: THREAD_ID, turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
    proposal: { assertionId: 'p1', category: 'source_fact', labelKey: 'chat.source_fact',
      summary: 'Ich trinke gern Verbenentee.', sourceQuote: 'Ich trinke gern Verbenentee.',
      sourceStart: 0, sourceEnd: 27 },
    classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'fixture' },
  })).resolves.toBeNull()
  // A disabled native gate still denies; the old pass shortcut never even reached it.
  expect(isExecutionAllowed).toHaveBeenCalledOnce()
})

it('batches known memory while preserving single-subject order, scopes, coverage, and denials', async () => {
  const refs = [
    { id: '00000000-0000-4000-8000-000000000001', object_type: 'user', object_id: USER_ID },
    { id: '00000000-0000-4000-8000-000000000002', object_type: 'chat_thread', object_id: THREAD_ID },
    { id: '00000000-0000-4000-8000-000000000003', object_type: 'contact', object_id: CONTACT_ID },
    { id: '00000000-0000-4000-8000-000000000004', object_type: 'company', object_id: COMPANY_ID },
    { id: '00000000-0000-4000-8000-000000000005', object_type: 'initiative', object_id: INITIATIVE_ID },
  ] as const
  const [user, thread, contact, company, denied] = refs
  const fixture = (unit_id: string, value: string) => ({
    head: { exposure_state: 'active' },
    assertion: {
      unit_id, unit_type: 'fact', label_key: 'chat.source_fact', label_schema_version: 1,
      value: { type: 'string', value },
      qualifiers: { schema_id: 'empty.v1', schema_version: 1, fields: {} },
      observed_at: '2026-10-20T08:00:00.000Z',
      lineage: { semantic_fingerprint: HEAD_KEY_HASH },
    },
  }) as AtomicContextResponse['units'][number]
  const shared = fixture(CURRENT_UNIT_ID, 'Linked owner fact.')
  const lastOwner = fixture(CANDIDATE_ID, 'Continued owner fact.')
  const threadFact = fixture(USER_MESSAGE_ID, 'Thread fact.')
  const contactFact = fixture(CONTACT_ID, 'Contact fact.')
  const companyFact = fixture(COMPANY_ID, 'Company fact.')
  const page = (units: AtomicContextResponse['units'], next: string | null = null) => ({
    status: next ? 'partial' as const : 'success' as const,
    units,
    coverage: { continuation_available: Boolean(next) },
    continuation_ref: next,
  })
  const firstPages = new Map<string, ReturnType<typeof page>>([
    [user.id, page([shared], HEAD_KEY_HASH)], [thread.id, page([threadFact])],
    [contact.id, page([contactFact, shared])], [company.id, page([companyFact])],
  ])
  const getPage = ({ object_ref_id, after }: { object_ref_id: string; after?: string }) =>
    object_ref_id === user.id && after ? page([lastOwner]) : firstPages.get(object_ref_id)
  const scopeRows = [
    { unit_id: CURRENT_UNIT_ID, scope_type: 'user', subject_type: 'chat_thread' },
    { unit_id: CANDIDATE_ID, scope_type: 'user', subject_type: 'user' },
    { unit_id: USER_MESSAGE_ID, scope_type: 'chat_thread', subject_type: 'chat_thread' },
    { unit_id: CONTACT_ID, scope_type: 'contact', subject_type: 'contact' },
    { unit_id: COMPANY_ID, scope_type: 'company', subject_type: 'company' },
  ]
  const scopes = new Map(scopeRows.map(row => [row.unit_id, row.scope_type]))
  const singleLimitations: string[] = []
  const single = new Map<string, unknown>()
  for (const ref of refs) {
    const assertions = await preparedAtomicUnitChatMaterializationInternals.readAlreadySavedSubjectAssertions({
      execute: async (input: { object_ref_id: string; after?: string }) => {
        const result = getPage(input)
        return { context: result && { ...result, schema: 'sara.atomic-context-result.v2', current: { units: result.units } } }
      },
    } as never, source, {
      subjectRefId: ref.id, labels: ['chat.source_fact'], activeOnly: true,
      onLimitation: reason => singleLimitations.push(reason),
    })
    for (const assertion of assertions) {
      const scope = scopes.get(assertion.unitId)
      single.set(assertion.unitId, { ...assertion, subjectType: scopeRows.find(row => row.unit_id === assertion.unitId)?.subject_type!,
        scope: scope === 'user' ? 'user' : scope === 'chat_thread' ? 'thread' : 'object' })
    }
  }
  const { db, queries } = createRecordingKysely(index => index === 0 ? [...refs].reverse() : scopeRows)
  const executeSubjects = vi.spyOn(AtomicContextReadCapabilityHandler.prototype, 'executeSubjects')
    .mockImplementation(async ({ subjects }) => new Map(subjects.map(subject => [subject.object_ref_id, getPage(subject)])))
  const limitations: string[] = []
  try {
    const batched = await db.transaction().execute(trx => readChatMemoryPassKnownMemory(trx, source, [
      { type: 'person', id: CONTACT_ID }, { type: 'company', id: COMPANY_ID }, { type: 'topic', id: INITIATIVE_ID },
    ], reason => limitations.push(reason)))

    expect(batched).toEqual([...single.values()])
    expect(batched.map(({ unitId, scope, subjectType }) => [unitId, scope, subjectType])).toEqual([
      [CURRENT_UNIT_ID, 'user', 'chat_thread'], [CANDIDATE_ID, 'user', 'user'],
      [USER_MESSAGE_ID, 'thread', 'chat_thread'], [CONTACT_ID, 'object', 'contact'], [COMPANY_ID, 'object', 'company'],
    ])
    expect(limitations).toEqual(singleLimitations)
    expect(limitations).toEqual(['KNOWN_MEMORY_CONTEXT_PARTIAL', 'KNOWN_MEMORY_CONTEXT_UNAVAILABLE'])
    expect(executeSubjects).toHaveBeenCalledTimes(2)
    const coverageScope = executeSubjects.mock.calls[0]?.[1]
    expect(coverageScope).toEqual({ tenantId: TENANT_ID, userId: USER_ID })
    expect(executeSubjects.mock.calls[1]?.[1]).toBe(coverageScope)
    expect(executeSubjects).toHaveBeenNthCalledWith(1, expect.objectContaining({
      tenant_id: TENANT_ID, user_id: USER_ID, limit: 100,
      subjects: [user, thread, contact, company, denied].map(({ id }) => ({ object_ref_id: id })),
    }), coverageScope)
    expect(executeSubjects).toHaveBeenNthCalledWith(2, expect.objectContaining({
      subjects: [{ object_ref_id: user.id, after: HEAD_KEY_HASH }],
    }), coverageScope)
    expect(queries).toHaveLength(2)
    expect(queries[0]!.sql).toContain('("object_type", "object_id") in')
    expect(queries[0]!.sql).toContain('"deleted_at" is null')
    expect(queries[0]!.sql).toContain('"no_ai_usage" =')
    expect(queries[0]!.parameters).toEqual([TENANT_ID, false, ...refs.flatMap(ref => [ref.object_type, ref.object_id])])
  } finally {
    executeSubjects.mockRestore()
  }
})

it('matches a fallback fact that arrived after an empty pass candidate snapshot', async () => {
  const find = preparedAtomicUnitChatMaterializationInternals.findSemanticallySavedAssertion
  const source = { tenantId: TENANT_ID, requestedByUserId: USER_ID, threadId: THREAD_ID,
    turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
    userMessageStatedAt: new Date('2026-11-04T08:30:00Z') }
  const saved = { unitId: CURRENT_UNIT_ID, renderedSentence: 'Die Testkiste ist türkis.',
    unitType: 'fact', labelKey: 'chat.source_fact', labelSchemaVersion: 3,
    value: { type: 'string', value: 'Die Testkiste ist türkis.' },
    qualifiers: { schema_id: 'statement.v1', fields: {} }, observedAt: '2026-11-04T08:32:35Z' }
  const extract = vi.fn().mockResolvedValue({ sourceAttribution: 'user_explicit',
    proposals: [{ same_as: CURRENT_UNIT_ID, source_act: 'assertion', provenance: { speaker: 'owner' } }] })
  const proposed = 'Meine Testkiste hat die Farbe Türkis.'
  await expect(find({ extract } as never, source as never, proposed, [], proposed)).resolves.toBeNull()
  expect(extract).not.toHaveBeenCalled()
  await expect(find({ extract } as never, source as never, proposed, [saved] as never, proposed))
    .resolves.toBe(saved)
  expect(extract).toHaveBeenCalledOnce()
  expect(extract.mock.calls[0][0].alreadySavedAssertions).toEqual([
    { id: 'm1', unitId: CURRENT_UNIT_ID, renderedSentence: saved.renderedSentence },
  ])
})

it('restricts pass semantic candidates to this tenant and turn without suppressing unrelated new memory', async () => {
  const { db, queries } = createRecordingKysely(() => [{ unit_id: CURRENT_UNIT_ID }])
  const sameTurn = { unitId: CURRENT_UNIT_ID }, older = { unitId: CANDIDATE_ID }
  const result = await db.transaction().execute(trx =>
    preparedAtomicUnitChatMaterializationInternals.readFreshPassSemanticMergeCandidates(
      trx, { memoryPass: {}, tenantId: TENANT_ID, turnId: TURN_ID } as never, [sameTurn, older] as never))
  expect(result).toEqual([sameTurn])
  expect(queries).toHaveLength(1)
  expect(queries[0]!.sql).toContain('"tenant_id" =')
  expect(queries[0]!.sql).toContain('"origin_turn_id" =')
  expect(queries[0]!.sql).toContain('"transition_type" =')
  expect(queries[0]!.parameters).toEqual(expect.arrayContaining([TENANT_ID, TURN_ID, 'created']))
})

it.each([{}, { memoryPass: {}, memoryTargetUnitId: CURRENT_UNIT_ID }])(
  'keeps the existing non-pass or explicit-target semantic candidates unchanged (%j)', async input => {
    const db = { selectFrom: vi.fn() }, assertions = [{ unitId: CURRENT_UNIT_ID }]
    await expect(preparedAtomicUnitChatMaterializationInternals.readFreshPassSemanticMergeCandidates(
      db as never, input as never, assertions as never)).resolves.toBe(assertions)
    expect(db.selectFrom).not.toHaveBeenCalled()
  })

// Classic fallback must retain the extractor's update judgment through native head binding.
describe('classic fallback owner update target', () => {
  const updateSource = 'Nein, 2021, merk dir das.'
  const corrected = 'Testfirma wurde 2021 gegründet.'
  async function extractUpdate(target = 'm1', extra: Record<string, unknown> = {}, nativeId: string | undefined = CURRENT_UNIT_ID) {
    createCompletion.mockReset().mockResolvedValue({ choices: [{ finish_reason: 'stop', message: {
      content: JSON.stringify({ source_message_id: USER_MESSAGE_ID, abstain: false, proposals: [{
        assertion_id: 'a1', source_act: 'assertion', label_key: 'chat.source_fact', statement: corrected,
        source_quote: 'Nein, 2021', provenance: { speaker: 'owner', form: 'summarized' },
        updates: target, ...extra,
      }], unsupported_statements: [] }),
    } }] })
    const extractor = new OpenAIChatAtomicUnitSemanticExtractor({} as never, {
      resolve: async () => ({ execution: { provider_name: 'test', model: 'test-model',
        apiKey: 'test-only', credentialId: 'test-credential' } }),
    } as never)
    return extractor.extract({ tenantId: TENANT_ID, requestedByUserId: USER_ID,
      threadId: THREAD_ID, turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
      userMessage: updateSource, userMessageStatedAt: '2026-11-05T18:00:00Z',
      context: [{ id: FINAL_MESSAGE_ID, role: 'assistant', content: 'Testfirma wurde 2019 gegründet.',
        createdAt: '2026-11-05T17:00:00Z' }],
      alreadySavedAssertions: [{ id: 'm1', unitId: nativeId, renderedSentence: 'Testfirma wurde 2019 gegründet.' }] })
  }
  it('carries a corrected fact and exact owner quote with its offered native update identity', async () => {
    const result = await extractUpdate()
    expect(result?.knownMemoryUnitIds).toContain(CURRENT_UNIT_ID)
    expect(result?.proposals).toHaveLength(1)
    expect(result?.proposals[0]).toMatchObject({ updates: CURRENT_UNIT_ID,
      source_quote: 'Nein, 2021', meaning: { label: { key: 'chat.source_fact', version: 3 },
        value: { type: 'string', value: corrected } } })
    expect(result?.proposals[0]).not.toHaveProperty('same_as')
  })
  it.each([['m9', CURRENT_UNIT_ID], ['m1', 'not-a-native-unit']])(
    'retains the corrected owner fact without replacing invalid target %s/%s', async (target, nativeId) => {
      const result = await extractUpdate(target, {}, nativeId)
      expect(result?.proposals).toHaveLength(1)
      expect(result?.proposals[0]).toMatchObject({ source_quote: 'Nein, 2021',
        meaning: { value: { type: 'string', value: corrected } } })
      expect(result?.proposals[0]).not.toHaveProperty('updates')
    })
  it('rejects a simultaneous duplicate and replacement judgment', async () => {
    await expect(extractUpdate('m1', { same_as: 'm1' })).rejects.toThrow('CHAT_ATOMIC_UNIT_MODEL_OUTPUT_INVALID')
  })
  it('denies a foreign speaker before an offered update target can reach the write path', async () => {
    const materializer = new GovernedChatAtomicUnitMaterializer({} as never)
    await expect(materializer.materialize({ claim: claimedJob, source,
      extraction: { ...extraction, knownMemoryUnitIds: [CURRENT_UNIT_ID] },
      proposal: { ...proposal, updates: CURRENT_UNIT_ID,
        provenance: { speaker: 'third_party', form: 'literal' } },
    })).resolves.toEqual({ status: 'rejected', reason: 'CHAT_FOREIGN_SPEAKER' })
  })

  const native = {
    tenant_id: TENANT_ID, workspace_key: TENANT_WORKSPACE_KEY, current_unit_id: CURRENT_UNIT_ID,
    exposure_state: 'active', subject_object_ref_id: OBJECT_REF_ID, primary_scope_object_ref_id: OBJECT_REF_ID,
    label_key: 'chat.source_fact', label_semantic_major_version: 3,
    head_key_hash: Buffer.from(HEAD_KEY_HASH, 'hex'), cardinality_key: 'prior-native-cardinality',
  }
  const lookup = { tenantId: TENANT_ID, unitId: CURRENT_UNIT_ID, offeredUnitIds: [CURRENT_UNIT_ID],
    subjectRefId: OBJECT_REF_ID, primaryScopeRefId: OBJECT_REF_ID,
    labelKey: 'chat.source_fact', labelMajorVersion: 3 }
  function headDb(row: Record<string, unknown>) {
    const filters: [string, unknown][] = []
    const lock = vi.fn()
    const query = {
      select: () => query,
      where: (key: string, operator: string, value: unknown) => { expect(operator).toBe('='); filters.push([key, value]); return query },
      forUpdate: () => { lock(); return query },
      forNoKeyUpdate: () => { lock(); return query },
      executeTakeFirst: async () => filters.every(([key, value]) => row[key] === value) ? row : undefined,
    }
    const selectFrom = vi.fn().mockReturnValue(query)
    return { db: { selectFrom } as never, selectFrom, lock }
  }
  it('selects and locks the existing head/cardinality rather than the new value fingerprint head', async () => {
    const { db, lock, selectFrom } = headDb(native)
    const head = await preparedAtomicUnitChatMaterializationInternals.readClassicChatUpdateHead(db, lookup)
    expect(head).toMatchObject({ head_key_hash: native.head_key_hash, cardinality_key: 'prior-native-cardinality' })
    expect(selectFrom).toHaveBeenCalledWith('atomic_unit_head')
    expect(lock).toHaveBeenCalledOnce()
    const subject = { objectRefId: OBJECT_REF_ID, objectType: 'user', objectId: USER_ID }
    const record = { id: CANDIDATE_ID, tenantId: TENANT_ID, workspaceKey: TENANT_WORKSPACE_KEY,
      labelKey: 'chat.source_fact', labelSchemaVersion: 3, subject, primaryScope: subject,
      semanticFingerprint: SOURCE_HASH, value: { type: 'string', value: corrected },
      qualifiers: { schema_id: 'statement.v1', schema_version: 1, fields: {} },
      sensitivity: 'internal', createdAt: source.completedAt } as unknown as AtomicUnitCandidateRecord
    const newValueHead = 'e'.repeat(64)
    const cardinalityKeyHash = vi.fn(async () => ({ value: SOURCE_HASH }))
    const registry = await preparedAtomicUnitChatMaterializationInternals.createChatRegistry({
      headKey: async () => ({ value: newValueHead }), cardinalityKeyHash,
    } as never, record, head!)
    expect(registry.resolve(record)).toMatchObject({ targetHeadKeyHash: HEAD_KEY_HASH,
      cardinalityKey: native.cardinality_key })
    expect(registry.resolve(record).targetHeadKeyHash).not.toBe(newValueHead)
    expect(cardinalityKeyHash).toHaveBeenCalledWith(TENANT_ID, 'projection.chat.chat.source_fact', native.cardinality_key)
  })
  it.each([
    { current_unit_id: CANDIDATE_ID },
    { tenant_id: THREAD_ID },
    { workspace_key: THREAD_ID },
    { subject_object_ref_id: CANDIDATE_ID },
    { primary_scope_object_ref_id: CANDIDATE_ID },
    { exposure_state: 'contested' },
    { label_key: 'chat.user_correction' },
    { label_semantic_major_version: 2 },
  ])('denies stale, foreign or incompatible native target %j', async wrong => {
    const { db } = headDb({ ...native, ...wrong })
    await expect(preparedAtomicUnitChatMaterializationInternals.readClassicChatUpdateHead(db, lookup)).resolves.toBeNull()
  })
  it('does not look up a target which was not offered to the extractor', async () => {
    const { db, selectFrom } = headDb(native)
    await expect(preparedAtomicUnitChatMaterializationInternals.readClassicChatUpdateHead(db,
      { ...lookup, offeredUnitIds: [] })).resolves.toBeNull()
    expect(selectFrom).not.toHaveBeenCalled()
  })
})


describe('1.4 stored live memory-pass replay', () => {
  it.each([
    ['Neria Falken', 'Testdaten B05: Neria Falken (Ref T235612W1) nutzt MailerLite.', 'Testdaten B05 Neria Falken T235612W1 nutzt MailerLite.', 'initiative'],
    ['Testdaten B05', 'Testdaten B05, Silvan Eberst, T235938W2 nutzt CleverReach.', 'Testdaten B05 Silvan Eberst T235938W2 nutzt CleverReach.', 'initiative'],
    ['Maren Quell', 'Testdaten B05: Maren Quell (T000257W3) nutzt Brevo.', 'Testdaten B05 Maren Quell T000257W3 nutzt Brevo.', 'contact'],
  ])('replays stored assertion %s through the real candidate compiler and fingerprint meaning schema', async (name, summary, quote, kind) => {
    const about = {kind, name} as {kind:'contact'|'initiative';name:string}
    const message = 'Merk dir für später: ' + quote
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category:'source_fact',label_key:'chat.source_fact',summary,assertion_id:'u0',
      source_quote:quote,source_start:message.indexOf(quote),source_end:message.length,about,
    }], {sourceMessageId:USER_MESSAGE_ID,provider:'deepseek',model:'deepseek-flash'})
    const binding = {outcome:'thread_default' as const,subject:null,limitation:null,
      subjectUnresolved:{...about,candidate_count:0}}
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      {...source,userMessage:message}, {...extraction,sourceQuote:quote}, compiled, sourceRef,binding,'user')
    const parsed = AssertionMeaningSchema.safeParse(candidate.meaning)
    expect(parsed.success ? [] : parsed.error.issues).toEqual([])
    expect(candidate.meaning.subject.object_type).toBe('chat_thread')
    const scope = ScopeRefSchema.safeParse(candidate.scopes.primary)
    expect(scope.success ? [] : scope.error.issues).toEqual([])
    expect(candidate.scopes.primary.class).toBe('thread')
    expect(candidate.evidence_refs[0].quote).toBe(quote)
    let storedKey: EncryptedTenantFingerprintKey | undefined
    const fingerprints = new AtomicUnitFingerprintService({
      get: async () => storedKey,
      insertIfAbsent: async record => storedKey ??= record,
      compareAndSwap: async () => false,
    }, { encrypt: async plaintext => `fixture:${plaintext}`,
      decrypt: async ciphertext => ciphertext.slice('fixture:'.length) })
    await fingerprints.provisionTenantKey(TENANT_ID, 'fixture-v1')
    const fingerprintInput = { tenantId:TENANT_ID, workspaceKey:TENANT_WORKSPACE_KEY,
      primaryScope:candidate.scopes.primary, meaning:candidate.meaning }
    // Exact pre-fix live combination: scope=user, reference=chat_thread.
    await expect(fingerprints.semanticFingerprint({...fingerprintInput,
      primaryScope:{class:'user',ref:candidate.meaning.subject}})).rejects.toMatchObject({
        name:'AtomicUnitFingerprintError',code:'INVALID_INPUT',
        message:'Invalid Atomic Unit fingerprint primary scope.',
      })
    await expect(fingerprints.semanticFingerprint(fingerprintInput)).resolves.toMatchObject({
      algorithm:'HMAC-SHA-256',value:expect.stringMatching(/^[a-f0-9]{64}$/),
    })
  })
})

describe('1.4 explicit subject binding overrides a misdeclared user profile', () => {
  const quote = 'Testdaten B05 Lirena Feldau R49T010318W3 nutzt Brevo.'
  const summary = 'Testdaten B05: Lirena Feldau, Referenz R49T010318W3, nutzt Brevo als Mail-Tool.'
  const about = { kind: 'contact' as const, name: 'Lirena Feldau' }
  const input = { memoryPass: {} as never,
    memorySubject: { tenant_id: TENANT_ID, object_type: 'user' as const, object_id: USER_ID },
    memoryScope: 'user' as const, tenantId: TENANT_ID, requestedByUserId: USER_ID,
    threadId: THREAD_ID, turnId: TURN_ID, runId: RUN_ID, userMessageId: USER_MESSAGE_ID,
    classifier: { provider: 'fixture', model: 'fixture', promptVersion: 'fixture' },
    proposal: { assertionId: 'u0', category: 'source_fact' as const, labelKey: 'chat.source_fact', summary, sourceQuote: quote } }
  it.each([0, 1])('stores the real R49 quote against the named subject with %s matching contact', async count => {
    const list = vi.fn(async () => { const page = await contactList(count)()
      return { ...page, retrieval: { ...page.retrieval, name_tokens: ['lirena', 'feldau'] },
        contacts: page.contacts.map(contact => ({ ...contact, display_name: about.name })) } })
    const deps = subjectResolverDeps({ contacts: { list } as never })
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveExplicitChatStatementSubject(
      deps, input, 'chat.source_fact', about)
    const [compiled] = preparedAtomicUnitChatMaterializationInternals.compileModelProposals([{
      category: 'source_fact', label_key: 'chat.source_fact', assertion_id: 'u0', summary,
      source_quote: quote, source_start: 0, source_end: quote.length, about,
    }], { sourceMessageId: USER_MESSAGE_ID, provider: 'fixture', model: 'fixture' })
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: quote }, { ...extraction, sourceQuote: quote }, compiled,
      sourceRef, binding, 'user')
    expect(candidate.meaning.subject).toEqual({ tenant_id: TENANT_ID,
      object_type: count ? 'contact' : 'chat_thread', object_id: count ? CONTACT_ID : THREAD_ID })
    expect(candidate.scopes.primary.class).toBe(count ? 'object' : 'thread')
    expect(candidate.evidence_refs[0].quote).toBe(quote)
    expect(list).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT_ID,
      userId: USER_ID, name: about.name, activeOnly: true }))
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })
  it('retains a genuine own fact and does not infer a contact from user authorship', async () => {
    const binding = await preparedAtomicUnitChatMaterializationInternals.resolveExplicitChatStatementSubject(
      subjectResolverDeps(), input, 'chat.source_fact', undefined)
    expect(binding.subject).toEqual(input.memorySubject)
  })
})

describe('5.64 combined native review and speaker repair', () => {
  it('shares ONE batch between validation and materialization of the same source/proposal', async () => {
    const p = { ...proposal }
    const before = vi.mocked(judgeMemoryWrite).mock.calls.length
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(p, extraction, source)).toBeNull()
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(p, extraction, source)).toBeNull()
    await preparedAtomicUnitChatMaterializationInternals.chatProposalJudgment(p, extraction, source)
    expect(vi.mocked(judgeMemoryWrite).mock.calls.length - before).toBe(1)
  })
  it('does not reuse a verdict for another source and never starts a second batch for that stale proposal', async () => {
    const p = { ...proposal }, before = vi.mocked(judgeMemoryWrite).mock.calls.length
    await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(p, extraction, source)
    const changed = { ...source, userMessage: source.userMessage + ' Changed context.' }
    const result = await preparedAtomicUnitChatMaterializationInternals.chatProposalJudgment(p, extraction, changed)
    expect(result.skipped).toEqual(['source_changed'])
    expect(result.referent).toBeUndefined()
    expect(vi.mocked(judgeMemoryWrite).mock.calls.length - before).toBe(1)
  })
  it('consumes the server-side batch supplied by memory_commit without a second native call', async () => {
    const p = { ...proposal }, before = vi.mocked(judgeMemoryWrite).mock.calls.length
    const previous = { sourceKey: memoryWriteSourceKey({ tenantId: source.tenantId, userId: source.requestedByUserId,
      threadId: source.threadId, runId: source.runId, sourceMessageId: source.userMessageId,
      currentMessage: source.userMessage, sourceQuote: extraction.sourceQuote,
      entryValue: 'Ship the feature.', subject: { type: 'user_profile' } }), withdraw: false, foreign: false,
      referent: 'speaker_only' as const, skipped: [] }
    expect(await preparedAtomicUnitChatMaterializationInternals.validateProductionProposal(p, extraction, source, false, previous)).toBeNull()
    expect(await preparedAtomicUnitChatMaterializationInternals.chatProposalJudgment(p, extraction, source)).toBe(previous)
    expect(vi.mocked(judgeMemoryWrite).mock.calls.length - before).toBe(0)
  })
  it('keeps the statement/quote while making a repaired person label valid on the speaker; wrong-subject targets stay untouched', () => {
    const quote = 'Ich habe einen Task "Hubert Holzbaum anrufen" angelegt'
    const p = { ...proposal, source_quote: quote, about: { kind: 'contact' as const, name: 'Hubert Holzbaum' },
      updates: CURRENT_UNIT_ID, same_as: CURRENT_UNIT_ID,
      meaning: { ...proposal.meaning, label: { key: 'person.attribute', version: 1 },
        value: { type: 'string' as const, value: quote } } }
    const repaired = preparedAtomicUnitChatMaterializationInternals.speakerFactProposal(p)
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(
      { ...source, userMessage: quote }, { ...extraction, sourceQuote: quote }, repaired, sourceRef,
      { outcome: 'resolved', subject: { tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID }, limitation: null })
    expect(candidate.meaning.subject).toEqual({ tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID })
    expect(candidate.meaning.value).toEqual(p.meaning.value)
    expect(candidate.evidence_refs[0]?.quote).toBe(quote)
    expect(candidate.meaning.label).toEqual({ key: 'chat.source_fact', version: 3 })
    expect(repaired.updates).toBeUndefined(); expect(repaired.same_as).toBeUndefined(); expect(repaired.about).toBeUndefined()
    expect(p.updates).toBe(CURRENT_UNIT_ID)
    expect(validateAtomicUnitCandidate(candidate, { expected_tenant_id: TENANT_ID, mode: 'shape' }).ok).toBe(true)
  })
  it('preserves an explicit thread scope when the repaired primary subject is the speaker', () => {
    const repaired = preparedAtomicUnitChatMaterializationInternals.speakerFactProposal(proposal)
    const candidate = preparedAtomicUnitChatMaterializationInternals.compileChatCandidate(source, extraction, repaired, sourceRef,
      { outcome: 'resolved', subject: { tenant_id: TENANT_ID, object_type: 'user', object_id: USER_ID }, limitation: null }, 'thread')
    expect(candidate.meaning.subject.object_type).toBe('user')
    expect(candidate.scopes.primary).toEqual({ class: 'thread', ref: { tenant_id: TENANT_ID, object_type: 'chat_thread', object_id: THREAD_ID } })
  })
  it('preserves a label already permitted on user subjects rather than weakening a rule into a generic fact', () => {
    const p = { ...proposal, meaning: { ...proposal.meaning, label: { key: 'chat.stable_constraint', version: 1 } } }
    expect(preparedAtomicUnitChatMaterializationInternals.speakerFactProposal(p).meaning).toEqual(p.meaning)
  })
})

it('records each relation decision once, including rejected and lost hints in a completed job', async ({ onTestFinished }) => {
  const repository = await import('../../db/repositories/atomicUnitMaterialization')
  for (const method of ['readAtomicWholeSourceCandidatesPage', 'readSavedAtomicSubjectLabelsPage', 'readAtomicConceptSubjectsPage'] as const) {
    const read = vi.spyOn(repository, method).mockResolvedValue({ rows: [], next: null })
    onTestFinished(() => read.mockRestore())
  }
  const stageArtifact = vi.fn().mockResolvedValue(true)
  const service = new PreparedAtomicUnitChatMaterializationPipelineService(Object.assign(fakeSourceDb(chatSourceRows), { isTransaction: true }), {
    store: { loadClaimed: vi.fn().mockResolvedValue(claimedJob), stageArtifact },
    extractor: { extract: vi.fn().mockResolvedValue({ ...extraction, proposals: [
      { ...proposal, about: { kind: 'company', name: 'Acme' }, subject_unresolved: true },
      { ...proposal, updates: 'unknown', source_act: 'request_to_assistant' },
    ] }) },
    materializer: { async materialize({ proposal: input, relations }) {
      if (input.source_act === 'request_to_assistant')
        return { status: 'rejected', reason: 'CHAT_SPEECH_ACT_NOT_KNOWLEDGE' }
      Object.assign(relations![0]!, { outcome: 'accepted', reason_code: 'subject_linked' })
      return { status: 'activated', unitId: 'unit' }
    } },
    ledger: { complete: vi.fn().mockResolvedValue(true), fail: vi.fn() },
  })
  await service.executeClaimed({ tenantId: TENANT_ID, preparedJobId: 'prepared-job-1', workerId: 'worker-1', leaseGeneration: 1 })
  expect(stageArtifact.mock.calls[0][0].artifact.relation_outcomes).toEqual([
    { kind: 'about', outcome: 'accepted', reason_code: 'subject_linked' },
    { kind: 'subject_unresolved', outcome: 'lost', reason_code: 'no_relation_decision' },
    { kind: 'updates', outcome: 'rejected', reason_code: 'CHAT_SPEECH_ACT_NOT_KNOWLEDGE' },
  ])
})
