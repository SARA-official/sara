import { createHash } from 'node:crypto'
import { describe, expect, it, vi } from 'vitest'
import { deliveredMailKey, resumeMailOrder } from './EmailReadCursor'
import { workspaceReadSingleSchema } from '../../ai-employees/canonical/tools/schemas'
import { toWorkspaceReadAdapterInput } from './workspaceReadRequest'

import type {
  EmailIdentityResolution,
  EmailMailboxScopeFacts,
  EmailMessageDetailResult,
  EmailParticipantThreadRecencyResult,
  EmailRetrievalGatewayResult,
  EmailSenderRecencyResult,
  EmailParticipantOpenThreadsResult,
} from '../retrieval/EmailRetrievalGatewayService'
import {
  EmailMailboxScopeError,
  EmailRankedSearchCursorError,
  EmailRankedSearchUnavailableError,
  emailMessageDetailCursorBinding,
  scoreEmailRetrievalCandidate,
} from '../retrieval/EmailRetrievalGatewayService'
import {
  EmailReadAdapter,
  selectEmailReadShape,
  type EmailCanonicalReadGateway,
  type EmailWorkspaceReadInput,
} from './EmailReadAdapter'
import {
  runReadAdapterWithDeadline,
  compareEmailQueryDimensions,
  type EmailQueryDimensionsV1,
  ReadAdapterRequestError,
  ReadCursorStaleError,
  sealReadCursor,
  readCursorBinding,
} from './ReadAdapter'
import { withNewerSender } from '../retrieval/sameNameSenders'
import { chatReadNotes, chatSourceStatusNoticeMessageParams } from '../chat/chatSemanticMessages'
import { mailMarkdown } from '../../ai-employees/canonical/runtime/mailMarkdown'

const TENANT = '00000000-0000-4000-8000-000000000001'
const USER = '11111111-1111-4111-8111-111111111111'
const LATEST = '2026-07-29T14:00:33.000Z'
const DETAIL_MESSAGE_REF = 'email_message:fd6e6b73-3249-4686-be24-b5d165e3322b'

/** The mailbox scope a gateway reports for a user who still owns an active mailbox. */
function scopedMailbox(overrides: Partial<EmailMailboxScopeFacts> = {}): EmailMailboxScopeFacts {
  return {
    kind: 'owner',
    outcome: 'scoped',
    active_mailbox_count: 1,
    inactive_mailbox_count: 0,
    effective_source_account_count: 1,
    dropped_source_account_ids: [],
    scope_digest: 'a'.repeat(32),
    ...overrides,
  }
}

/** What the gateway reports once the user's last mailbox is disconnected or no longer theirs. */
function withdrawnMailbox(): EmailMailboxScopeFacts {
  return scopedMailbox({
    outcome: 'no_active_mailbox',
    active_mailbox_count: 0,
    effective_source_account_count: 0,
    scope_digest: 'b'.repeat(32),
  })
}

function syntacticDetailCursor(
  tenantId = TENANT,
  messageRef = DETAIL_MESSAGE_REF,
  offset = 2_000,
  userId = USER,
  attachmentAfter?: string | null
): string {
  const payload = {
    v: 1,
    s: 'email.message_detail',
    b: emailMessageDetailCursorBinding(tenantId, userId, messageRef),
    c: 'a'.repeat(64),
    o: offset,
    ...(attachmentAfter !== undefined ? { a: attachmentAfter, g: 'b'.repeat(64) } : {}),
  }
  const body = Buffer.from(JSON.stringify(payload), 'utf8').toString('base64url')
  return `${body}.${'a'.repeat(43)}`
}

function resolution(
  outcome: EmailIdentityResolution['outcome'] = 'unambiguous',
  alternatives = 0
): EmailIdentityResolution {
  return {
    input_kind: 'name',
    method: 'person_book',
    outcome,
    matched_person_count: outcome === 'unambiguous' ? 1 : alternatives,
    address_count: outcome === 'unambiguous' ? 1 : 0,
    alternatives_count: alternatives,
    alternatives: [],
    addresses: outcome === 'unambiguous' ? ['contactb81101e4@example.invalid'] : [],
    address_sources: outcome === 'unambiguous' ? ['person_contacts'] : [],
    requested_roles: ['any'],
    per_selector: [],
    limitations: [],
  }
}

function senderRecencyResult(
  overrides: Partial<EmailSenderRecencyResult['coverage']> = {},
  outcome: EmailIdentityResolution['outcome'] = 'unambiguous',
  alternatives = 0
): EmailSenderRecencyResult {
  const resolved = outcome === 'unambiguous'
  return {
    schema: 'sara.retrieval-gateway.email.sender-recency.v1',
    executed_shape: 'email.sender_recency',
    status: resolved ? 'success' : 'insufficient',
    resolution: resolution(outcome, alternatives),
    retrieval: {
      order_by: 'newest_first',
      direction: 'all',
      date_range: { from: null, to: null },
      source_account_ids: [],
      address_count: resolved ? 1 : 0,
    },
    messages: resolved
      ? [
          {
            ref: 'email_message:fd6e6b73-3249-4686-be24-b5d165e3322b',
            message_id: 'fd6e6b73-3249-4686-be24-b5d165e3322b',
            thread_ref: 'email_thread:47b7ae33-4313-43e4-877d-05383f1adfab',
            subject: 'Angebot',
            from_email_norm: 'contactb81101e4@example.invalid',
            direction: 'inbound',
            effective_at: LATEST,
          },
        ]
      : [],
    coverage: {
      returned_count: resolved ? 1 : 0,
      requested_count: 3,
      matched_total: resolved ? 1 : 0,
      has_more: false,
      predicate_exhausted: resolved,
      negative_claims_allowed: resolved,
      continuation: { supported: true, cursor: null },
      ...overrides,
    },
    mailbox_scope: scopedMailbox(),
    limitations: ['Message metadata only: no body, header or attachment bytes were read.'],
    stage_timings: { pool_wait_ms: 2, resolution_ms: 7, query_ms: 31 },
  }
}

function threadRecencyResult(): EmailParticipantThreadRecencyResult {
  return {
    schema: 'sara.retrieval-gateway.email.participant-thread-recency.v1',
    executed_shape: 'email.participant_thread_recency',
    status: 'success',
    resolution: resolution(),
    retrieval: {
      order_by: 'newest_first',
      thread_ref: null,
      participant_roles_scanned: [],
      address_count: 1,
      reply_state_included: true,
    },
    threads: [
      {
        ref: 'email_thread:47b7ae33-4313-43e4-877d-05383f1adfab',
        thread_id: '47b7ae33-4313-43e4-877d-05383f1adfab',
        subject_norm: 'Angebot',
        last_message_at: LATEST,
        message_count: 4,
        participant_roles: ['sender'],
        participant_message_count: 2,
        reply_state: { last_outbound_at: null, last_from_person_at: LATEST, replied: null },
      },
    ],
    coverage: {
      returned_count: 1,
      requested_count: 3,
      matched_total: 1,
      has_more: false,
      predicate_exhausted: true,
      negative_claims_allowed: true,
      continuation: { supported: false, cursor: null },
    },
    mailbox_scope: scopedMailbox(),
    limitations: [],
    stage_timings: { pool_wait_ms: 3, resolution_ms: 11, query_ms: 44 },
  }
}

function messageDetailResult(found = true): EmailMessageDetailResult {
  return {
    schema: 'sara.retrieval-gateway.email.message-detail.v1' as const,
    executed_shape: 'email.message_detail' as const,
    status: found ? ('success' as const) : ('insufficient' as const),
    message: found
      ? {
          ref: 'email_message:fd6e6b73-3249-4686-be24-b5d165e3322b',
          mail_labels: [],
          pipeline_verdict: null,
          payment_facts: [],
          message_id: 'fd6e6b73-3249-4686-be24-b5d165e3322b',
          thread_ref: 'email_thread:47b7ae33-4313-43e4-877d-05383f1adfab',
          subject: 'Angebot',
          from_email_norm: 'contactb81101e4@example.invalid',
          direction: 'inbound' as const,
          effective_at: LATEST,
          body_preview: 'Wir brauchen das Angebot bis Freitag.',
          body_source: 'body_clean_text' as const,
          body_truncated: false,
          body_chars: 36,
          quoted_text_removed: false,
          attachments: [],
          attachments_has_more: false,
          inline_attachments_excluded_count: 0,
          source_declared_attachment_presence: 'unknown',
          attachment_acquisition_status: 'unknown',
        }
      : null,
    insufficient_reason: found ? null : 'No message with that reference exists for this tenant.',
    continuation_token: null,
    mailbox_scope: scopedMailbox(),
    limitations: ['Message content is served as cleaned plain text only.'],
    stage_timings: { pool_wait_ms: 1, resolution_ms: 0, query_ms: 9 },
  }
}

function truncatedMessageDetailResult(): EmailMessageDetailResult {
  const result = messageDetailResult()
  return {
    ...result,
    status: 'partial',
    message: {
      ...result.message!,
      body_preview: 'x'.repeat(2_000),
      body_truncated: true,
      body_chars: 2_000,
    },
    continuation_token: syntacticDetailCursor(),
    limitations: [
      ...result.limitations,
      'This page returned body characters 1-2000 of 2500; 500 characters remain unread.',
    ],
  }
}

function rankedResult(): EmailRetrievalGatewayResult {
  return {
    schema: 'sara.retrieval-gateway.email.v1',
    status: 'partial',
    source_policy: {
      raw_source_inspected: false,
      raw_bodies_included: false,
      raw_headers_included: false,
      file_bytes_accessed: false,
      prepared_signals_preferred: true,
      ranking_scores_are_calibrated_confidence: false,
    },
    retrieval: {
      strategy: 'paged_indexed_sparse_candidate_narrowing',
      query_terms: ['angebot'],
      order_by: 'relevance',
      noise_policy: 'default',
      candidate_offset: 0,
      next_candidate_offset: null,
    },
    candidates: [
      { ref: 'email_message:aaa' },
    ] as unknown as EmailRetrievalGatewayResult['candidates'],
    coverage: {
      candidate_pool_examined: 41,
      candidate_offset: 0,
      candidate_pool_limit: 41,
      candidate_pool_has_more: false,
      next_candidate_offset: null,
      returned_count: 1,
      excluded_no_ai_usage_count: 0,
      reply_state_filter_excluded_count: 0,
      materialized_noise_signal_count: 0,
      materialized_reply_signal_count: 0,
      materialized_semantic_signal_count: 0,
      configured_mailbox_count: 0,
      mailbox_role_coverage_complete: true,
      sparse_candidate_scan: {
        mode: 'bounded_candidate_window',
        pages_examined: 1,
        candidates_found: 41,
        complete: true,
        non_advancing_page_detected: false,
      },
      negative_claims_allowed: false,
      prepared_email_intelligence:
        {} as EmailRetrievalGatewayResult['coverage']['prepared_email_intelligence'],
    },
    limitations: [],
    recommended_next_actions: [],
  }
}

function gateway(overrides: Partial<EmailCanonicalReadGateway> = {}): {
  gateway: EmailCanonicalReadGateway
  calls: string[]
} {
  const calls: string[] = []
  const base: EmailCanonicalReadGateway = {
    readAttachmentMetadata: async ({recordRefs}) => recordRefs.map(ref => ({
      ref, has_attachments:false, attachment_count:0, attachments:[], attachments_has_more:false,
      source_declared_attachment_presence:'unknown', attachment_acquisition_status:'unknown',
    })),
    senderRecency: async () => {
      calls.push('senderRecency')
      return senderRecencyResult()
    },
    participantThreadRecency: async () => {
      calls.push('participantThreadRecency')
      return threadRecencyResult()
    },
    search: async () => {
      calls.push('search')
      return rankedResult()
    },
    messageDetail: async () => {
      calls.push('messageDetail')
      return messageDetailResult()
    },
  }
  return { gateway: { ...base, ...overrides }, calls }
}

function request(overrides: Partial<EmailWorkspaceReadInput> = {}): EmailWorkspaceReadInput {
  return {
    domain: 'email',
    tenantId: TENANT,
    userId: USER,
    answerContract: 'fact',
    participants: [{ name: 'Erika Muster' }],
    count: 3,
    ...overrides,
  }
}

function dimensions(
  overrides: Partial<Omit<EmailQueryDimensionsV1, 'version'>> = {}
): EmailQueryDimensionsV1 {
  return {
    version: 'EmailQueryDimensionsV1',
    subject: 'participant',
    participant_role: 'sender',
    direction: 'received',
    temporal_scope: {
      kind: 'recency',
      from: null,
      to: null,
      order_by: 'newest_first',
    },
    claim_evidence_intent: {
      answer_contract: 'fact',
      required_evidence_classes: ['email_message_metadata'],
    },
    ...overrides,
  }
}

describe('compareEmailQueryDimensions: the exact AC-P08 boundary', () => {
  it.each([
    {
      substitution: 'recipient_to_sender',
      changedDimension: 'participant_role',
      requested: dimensions({ participant_role: 'recipient' }),
      candidate: dimensions({ participant_role: 'sender' }),
    },
    {
      substitution: 'received_to_sent',
      changedDimension: 'direction',
      requested: dimensions({ direction: 'received' }),
      candidate: dimensions({ direction: 'sent' }),
    },
    {
      substitution: 'mailbox_to_participant',
      changedDimension: 'subject',
      requested: dimensions({ subject: 'mailbox' }),
      candidate: dimensions({ subject: 'participant' }),
    },
    {
      substitution: 'any_to_sender',
      changedDimension: 'participant_role',
      requested: dimensions({ participant_role: 'any' }),
      candidate: dimensions({ participant_role: 'sender' }),
    },
  ] as const)(
    'classifies $substitution as different_question with the complete dimensions',
    ({ substitution, changedDimension, requested, candidate }) => {
      const comparison = compareEmailQueryDimensions(requested, candidate)

      expect(comparison).toEqual({
        classification: 'different_question',
        substitutions: [substitution],
        changed_dimensions: [changedDimension],
        requested,
        candidate,
      })
    }
  )

  it('does not silently authorize an adjacent change or hide any changed dimension', () => {
    const requested = dimensions({
      participant_role: 'recipient',
      temporal_scope: {
        kind: 'range_recency',
        from: '2026-09-01T00:00:00.000Z',
        to: '2026-09-02T00:00:00.000Z',
        order_by: 'newest_first',
      },
      claim_evidence_intent: {
        answer_contract: 'verify',
        required_evidence_classes: [
          'email_message_metadata',
          'email_message_metadata',
          'reply_state',
        ],
      },
    })
    const candidate = dimensions({
      participant_role: 'sender',
      temporal_scope: {
        kind: 'relevance',
        from: null,
        to: null,
        order_by: 'relevance',
      },
      claim_evidence_intent: {
        answer_contract: 'research',
        required_evidence_classes: ['email_message_metadata'],
      },
    })

    expect(compareEmailQueryDimensions(requested, candidate)).toEqual({
      classification: 'unclassified_change',
      substitutions: ['recipient_to_sender'],
      changed_dimensions: ['participant_role', 'temporal_scope', 'claim_evidence_intent'],
      requested,
      candidate,
    })
  })

  it('uses equality, not a fallback classification, for the same complete question', () => {
    const requested = dimensions()
    expect(compareEmailQueryDimensions(requested, dimensions())).toMatchObject({
      classification: 'same_question',
      substitutions: [],
      changed_dimensions: [],
      requested,
    })
  })
})

describe('EmailReadAdapter: the contract selects the shape', () => {
  it('maps each contract to the reviewed shape that can serve it', () => {
    expect(selectEmailReadShape({ answerContract: 'fact', hasThreadRef: false })).toBe(
      'email.sender_recency'
    )
    expect(selectEmailReadShape({ answerContract: 'list', hasThreadRef: false })).toBe(
      'email.sender_recency'
    )
    expect(selectEmailReadShape({ answerContract: 'verify', hasThreadRef: false })).toBe(
      'email.participant_thread_recency'
    )
    expect(selectEmailReadShape({ answerContract: 'fact', hasThreadRef: true })).toBe(
      'email.participant_thread_recency'
    )
    for (const contract of ['research', 'explain', 'relationship'] as const) {
      expect(selectEmailReadShape({ answerContract: contract, hasThreadRef: false })).toBe(
        'email.ranked_search'
      )
    }
    // No counting shape exists for email yet, and absence is disclosed rather than approximated.
    expect(selectEmailReadShape({ answerContract: 'aggregate', hasThreadRef: false })).toBeNull()
  })

  it('runs no query at all for a contract no shape can serve, and says which gap that is', async () => {
    const { gateway: port, calls } = gateway()
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'aggregate' }))

    expect(calls).toEqual([])
    expect(result.records).toEqual([])
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.limitations.join(' ')).toContain('not an empty result')
  })

  it('probes reply state for a verify contract, because that is what verify is asking', async () => {
    let includeReplyState: boolean | undefined
    const { gateway: port } = gateway({
      participantThreadRecency: async (input) => {
        includeReplyState = input.includeReplyState
        return threadRecencyResult()
      },
    })
    await new EmailReadAdapter(port).read(request({ answerContract: 'verify' }))
    expect(includeReplyState).toBe(true)
  })
})

describe('EmailReadAdapter: a field used for the wrong contract fails loudly', () => {
  it('refuses topic terms on a fact read instead of quietly searching for the person by name', async () => {
    const { gateway: port, calls } = gateway()
    // This is how "the latest mail from Erika" becomes "the best-matching mail containing the word
    // Erika" with nobody choosing it.
    await expect(
      new EmailReadAdapter(port).read(request({ topicTerms: ['erika'] }))
    ).rejects.toThrow(/topic_terms applies to research/)
    expect(calls).toEqual([])
  })

  it('serves the live list-plus-topic request as a literal list without changing its contract', async () => {
    const record = { ref: DETAIL_MESSAGE_REF, subject: 'TEST 5.46 Rechnung',
      relevance: { word_match: true, matched_in: ['subject'], match_excerpt: 'Rechnung' } }
    const questionRanking = vi.fn(async () => ({ records: [record], readable: true,
      resolution: null, fallback: false, revision: 'a'.repeat(64), stage_timings: {}, limitations: [],
      text_search: { examined_count: 42, matched_count: 1, import_window: [] },
    }))
    const { gateway: port, calls } = gateway({ questionRanking })
    const result = await new EmailReadAdapter(port)
      .read(request({ answerContract: 'list', topicTerms: ['Rechnung'], participants: undefined }))
    expect(questionRanking).toHaveBeenCalledWith(expect.objectContaining({ queryTerms: ['Rechnung'] }))
    expect(result.records).toHaveLength(1)
    expect(result.records[0]).toMatchObject(record)
    expect(result.meta.answerability).toMatchObject({ answer_contract: 'list',
      executed_shape: 'email.text_search', answerability: 'AUTHORITATIVE' })
    expect(result.meta.coverage).toMatchObject({ examined_count: 1, returned_count: 1,
      complete_for_request: true, predicate_exhausted: true, negative_claims_allowed: true })
    expect(result.meta.predicate_facts?.executed?.text_search).toMatchObject({ examined_count: 42, matched_count: 1 })
    expect(calls).toEqual([])
  })

  it('requires topic terms or a question rather than searching for nothing', async () => {
    const { gateway: port } = gateway()
    await expect(
      new EmailReadAdapter(port).read(request({ answerContract: 'research' }))
    ).rejects.toThrow(/topic_terms or a nonempty question is required/)
  })

  it('refuses role=recipient on the sender shape instead of answering the opposite question', async () => {
    // "Wann habe ich Mueller zuletzt geschrieben?" is a question about who RECEIVED a message.
    // The sender shape reads from_email_norm, so answering it from there returns the latest mail
    // FROM Mueller - a structurally wrong-dimension read that would then be labelled
    // AUTHORITATIVE, which is precisely the incident this design exists to kill. Recipient
    // This exact request has no recipient-recency list shape. The refusal stays query-local and
    // never turns an unexecuted shape into a statement about all inbound-email capability.
    const { gateway: port, calls } = gateway()
    const error: unknown = await new EmailReadAdapter(port)
      .read(request({ participants: [{ name: 'Mueller', role: 'recipient' }] }))
      .then(
        () => null,
        (caught: unknown) => caught
      )

    expect(error).toBeInstanceOf(ReadAdapterRequestError)
    expect((error as ReadAdapterRequestError).message).toContain('different question')
    expect((error as ReadAdapterRequestError).message).toContain('no query was run')
    expect((error as ReadAdapterRequestError).email_query_dimension_comparison).toMatchObject({
      classification: 'different_question',
      substitutions: ['recipient_to_sender'],
      changed_dimensions: ['participant_role'],
      requested: { participant_role: 'recipient' },
      candidate: { participant_role: 'sender' },
    })
    expect(calls).toEqual([])
  })

  it('refuses it for a list read too, since the dimension is wrong either way', async () => {
    const { gateway: port, calls } = gateway()
    await expect(
      new EmailReadAdapter(port).read(
        request({
          answerContract: 'list',
          participants: [{ name: 'Erika Muster' }, { name: 'Mueller', role: 'recipient' }],
        })
      )
    ).rejects.toThrow(/role=recipient cannot run/)
    expect(calls).toEqual([])
  })

  it('still accepts role=recipient where the shape can honour it', async () => {
    // The thread shape scans participant roles, so recipient is meaningful there. The refusal is
    // about the sender shape's dimension, not about the role vocabulary.
    const { gateway: port, calls } = gateway()
    await new EmailReadAdapter(port).read(
      request({ answerContract: 'verify', participants: [{ name: 'Mueller', role: 'recipient' }] })
    )
    expect(calls).toEqual(['participantThreadRecency'])
  })

  it('says which side of the traffic the sender shape read', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(request())
    const limitations = result.meta.limitations.join(' ')
    expect(limitations).toContain('sent BY the resolved person')
    expect(limitations).toContain('did not test messages addressed TO that person')
    expect(limitations).toContain('not general inbox recency')
    expect(limitations).not.toContain('does not exist yet')
  })

  it('requires a participant for thread verification', async () => {
    const { gateway: port } = gateway()
    await expect(new EmailReadAdapter(port).read(request({ participants: [], answerContract:'verify' }))).rejects.toThrow(
      /participants is required/
    )
  })
})

describe('EmailReadAdapter: the envelope states what the read can carry', () => {
  it('settles a fact from the recency shape and offers no directive', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({ participants: [{ name: 'Erika Muster', role: 'sender' }] })
    )

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.reason_code).toBe('contract_dimension_ordering')
    expect(result.meta.answerability.executed_shape).toBe('email.sender_recency')
    expect(result.meta.answerability.answer_contract).toBe('fact')
    expect(result.meta.answerability.directive).toBeNull()
    expect(result.meta.coverage.complete_for_request).toBe(true)
    expect(result.meta.email_query_dimension_comparison).toMatchObject({
      classification: 'same_question',
      substitutions: [],
      changed_dimensions: [],
      requested: { participant_role: 'sender' },
      candidate: { participant_role: 'sender' },
    })
    expect(result.records[0]?.effective_at).toBe(LATEST)
  })

  it('puts the directive first in limitations, where a weak model cannot skip it', async () => {
    const { gateway: port } = gateway({
      senderRecency: async () => senderRecencyResult({}, 'ambiguous', 2),
    })
    const result = await new EmailReadAdapter(port).read(
      request({ participants: [{ name: 'Erika Muster', role: 'sender' }] })
    )

    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.limitations[0]).toBe(result.meta.answerability.directive)
    expect(result.meta.limitations[0]).toContain('Do not state an answer')
    expect(result.meta.coverage.complete_for_request).toBe(false)
  })

  /**
   * The contradictory triple of doc 51 §3, which cannot be assembled any more.
   *
   * The turn-1 email read declared `has_more: true`, `omitted_count: 0` and
   * `complete_for_request` at the same time. The first two cannot both be true, and the adapter
   * built them by collapsing `examined_count` into `returned_count` — so whatever the gateway knew
   * about the remainder was thrown away on the way out.
   *
   * `complete_for_request` next to `has_more` is NOT the contradiction and is deliberately kept: a
   * fact contract over a temporal scan is settled by the first row, and rows behind the window are
   * further from the extremum rather than closer to it. That is the rule that turned the anchor
   * question from a wrong date into a right one. What it needs is an honest omission count beside
   * it, so "complete for this fact" cannot be read as "and there is nothing else".
   */
  it('cannot report a remainder of zero while saying more remains', async () => {
    const { gateway: port } = gateway({
      senderRecency: async () =>
        senderRecencyResult({
          has_more: true,
          matched_total: 37,
          predicate_exhausted: false,
          negative_claims_allowed: false,
        }),
    })
    const result = await new EmailReadAdapter(port).read(
      request({ participants: [{ name: 'Erika Muster', role: 'sender' }] })
    )

    const coverage = result.meta.coverage
    expect(coverage.has_more).toBe(true)
    // What the Broker publishes as omitted_count is this difference.
    expect(coverage.examined_count - coverage.returned_count).toBe(36)
    expect(coverage.examined_count).toBeGreaterThan(coverage.returned_count)
    // The fact verdict stands; it is the omission count that had to become true.
    expect(coverage.complete_for_request).toBe(true)
  })

  it('carries the resolution evidence out with the result', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(request())

    expect(result.meta.answerability.resolution?.outcome).toBe('unambiguous')
    // The envelope's resolution type states the minimum every domain must carry; the email domain's
    // own richer block rides through structurally, which is what the caller actually reads.
    const resolved = result.meta.answerability.resolution as EmailIdentityResolution
    expect(resolved.addresses).toEqual(['contactb81101e4@example.invalid'])
  })

  it('never lets a rank pool claim it exhausted a predicate', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({ answerContract: 'research', topicTerms: ['angebot'] })
    )

    expect(result.meta.answerability.executed_shape).toBe('email.ranked_search')
    // A rank pool examined the top of a bounded set and stopped; it never reached the end of a
    // predicate, and the ceiling on an interpretive contract holds regardless.
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.coverage.complete_for_request).toBe(false)
  })

  it('records the question without letting it change the read', async () => {
    // "Takes a question AND filters" degenerates into "the question is enough" the moment the
    // question can alter the result. For fixed filters the output must be identical.
    const withoutQuestion = await new EmailReadAdapter(gateway().gateway).read(request())
    const withQuestion = await new EmailReadAdapter(gateway().gateway).read(
      request({ question: 'Wann kam die letzte Mail von Erika?' })
    )

    expect(JSON.stringify(withQuestion)).toBe(JSON.stringify(withoutQuestion))
  })
})

describe('EmailReadAdapter: the anchor pair through the adapter', () => {
  it('answers the anchor question authoritatively through the recency shape', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({
        question: 'Wann kam die letzte Mail von Erika?',
        participants: [{ name: 'Erika Muster', role: 'sender' }],
      })
    )

    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.records[0]?.effective_at).toBe(LATEST)
  })

  it('refuses the same question when it is forced through the ranked shape', async () => {
    const { gateway: port } = gateway()
    // Forced by declaring the fact contract while the ranked shape is what ran. The adapter would
    // not route here; the assertion is that the verdict does not depend on it having routed well.
    const result = await new EmailReadAdapter(port).read(
      request({ answerContract: 'research', topicTerms: ['erika'] })
    )

    expect(result.meta.answerability.executed_shape).toBe('email.ranked_search')
    expect(result.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
  })

  it('carries the direct read stage timings out on the envelope', async () => {
    // The broker writes these onto the run row. If the adapter drops them, a slow read is one
    // number on the run and the seconds inside it are unattributed again.
    const { gateway: port } = gateway()
    const adapter = new EmailReadAdapter(port)

    const sender = await adapter.read(request({ answerContract: 'fact' }))
    expect(sender.meta.stage_timings).toEqual({ pool_wait_ms: 2, resolution_ms: 7, query_ms: 31 })

    const threads = await adapter.read(request({ answerContract: 'verify' }))
    expect(threads.meta.stage_timings).toEqual({ pool_wait_ms: 3, resolution_ms: 11, query_ms: 44 })
  })

  it('reports no stage timings for a shape that does not measure them', async () => {
    // Absent, not zeroed: zeros would read as a read that cost nothing, which is a different claim
    // from a read that was never instrumented.
    const { gateway: port } = gateway()

    const ranked = await new EmailReadAdapter(port).read(
      request({ answerContract: 'research', topicTerms: ['angebot'], participants: undefined })
    )
    expect(ranked.meta.stage_timings).toBeUndefined()
  })
})

describe('EmailReadAdapter: explicit latest sender message content', () => {
  it('says that a mailbox stopped syncing 43 hours ago when asked whether anything more came from Nora', async () => {
    const own = senderRecencyResult({ requested_count: 1 })
    own.retrieval.direction = 'inbound'
    own.mailbox_scope = scopedMailbox({ active_mailbox_count: 3, effective_source_account_count: 3, mail_sync_unavailable: [
      { provider: 'imap', count: 1, last_success_vienna: '2026-12-28 00:20', names: ['sk@fixture-group-4296.example'] }] })
    const { gateway: port } = gateway({ senderRecency: vi.fn(async () => own) })
    const result = await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'fact', count: 1,
      question: 'Kam noch etwas von Nora?', participants: [{ name: 'Nora', role: 'sender' }], direction: 'inbound' }))
    const model = mailMarkdown({ records: result.records, read_adapter_meta: result.meta, local_time_zone: 'Europe/Vienna' })!
    expect(model).toContain('Stopped syncing, newer mail there is not here: sk@fixture-group-4296.example (last sync 2026-12-28 00:20 Vienna).')
    expect(model).toContain('when the question is about new or latest mail')
    const params = chatSourceStatusNoticeMessageParams(chatReadNotes({ statuses: [result.meta.mailbox_status!] }, 'de'))
    expect(JSON.parse(String(params.source_status_notice)).summary).toBe('sk@fixture-group-4296.example: kein Abgleich seit 28.12.2026 00:20')
  })
  it('says nowhere that the other address is missing, also after a second page was merged', async () => {
    const stale = 'Not included: 2 mails from "nora@gmail.example" under the name "Nora Example".'
    const newer = [{ address: 'nora@gmail.example', name: 'Nora Example', messages: 2,
      newest_at: '2026-12-29T10:54:13.000Z', shared: false }]
    const first = senderRecencyResult({ requested_count: 25, has_more: true, matched_total: 2, predicate_exhausted: false,
      continuation: { supported: true, cursor: { effective_at: LATEST, id: 'fd6e6b73-3249-4686-be24-b5d165e3322b' } } })
    first.messages[0]!.effective_at = '2026-12-17T11:38:00.000Z'
    first.resolution.same_name = newer
    first.limitations = withNewerSender([], newer, first.messages[0]!.effective_at)
    const otherRef = 'email_message:22222222-2222-4222-8222-222222222222'
    const other = senderRecencyResult({ requested_count: 1 })
    other.messages = [{ ...other.messages[0]!, ref: otherRef, message_id: otherRef.slice(14), from_email_norm: 'nora@gmail.example',
      effective_at: '2026-12-29T10:54:13.000Z' }]
    const olderRef = 'email_message:33333333-3333-4333-8333-333333333333'
    const second = senderRecencyResult({ requested_count: 25 })
    second.messages = [{ ...second.messages[0]!, ref: olderRef, message_id: olderRef.slice(14) }]
    second.limitations = [stale]
    const sender = vi.fn(async (asked: { participants: Array<{ email?: string }>; cursor?: unknown }) =>
      asked.participants[0]?.email ? other : asked.cursor ? second : first)
    const { gateway: port } = gateway({ senderRecency: sender })
    // A list by person with a signal reads on over the next page and merges it.
    const result = await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'list', count: 25,
      participants: [{ name: 'Nora', role: 'sender' }], direction: 'inbound', signal: new AbortController().signal }))
    expect(result.records.map(record => String(record.ref))).toContain(olderRef)
    const meta = JSON.stringify(result.meta)
    expect(meta).not.toContain('Not included:')
    expect(meta).toContain('1 more from this address, read them by naming this address')
  })
  it('names a stopped mailbox on a word search too, once', async () => {
    const stopped = 'Mail sync unavailable: 1 IMAP mailbox, last successful mail sync at 2026-12-28 00:20 (Europe/Vienna).'
    const questionRanking = vi.fn(async () => ({ records: [], readable: true, resolution: null, fallback: false,
      revision: 'a'.repeat(64), stage_timings: {}, limitations: [stopped],
      text_search: { examined_count: 10, matched_count: 0, import_window: [] },
      mailbox_scope: scopedMailbox({ active_mailbox_count: 3, effective_source_account_count: 3, mail_sync_unavailable: [
        { provider: 'imap', count: 1, last_success_vienna: '2026-12-28 00:20', names: ['sk@fixture-group-4296.example'] }] }) }))
    const { gateway: port } = gateway({ questionRanking } as never)
    const result = await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'list', count: 3,
      participants: undefined, topicTerms: ['nora'] }))
    expect(questionRanking).toHaveBeenCalledOnce()
    const model = mailMarkdown({ records: result.records, read_adapter_meta: result.meta, local_time_zone: 'Europe/Vienna' })!
    expect(model.match(/sk@fixture-group-4296\.example/g)).toHaveLength(1)
    expect(model).not.toContain('Mail sync unavailable')
    expect(chatReadNotes({ statuses: [result.meta.mailbox_status!] }, 'de'))
      .toContain('sk@fixture-group-4296.example: kein Abgleich seit 28.12.2026 00:20')
  })
  it('puts the newer mail of the same name right behind the newest mail, where no page is cut off before it', async () => {
    const own = senderRecencyResult({ requested_count: 3, matched_total: 3 })
    const first = own.messages[0]!
    own.messages = ['1', '2', '3'].map(n => ({ ...first, ref: `email_message:${n.repeat(8)}-1111-4111-8111-111111111111` }))
    own.resolution.same_name = [{ address: 'nora@gmail.example', name: 'Nora Example', messages: 1, newest_at: '2026-12-29T10:54:13.000Z', shared: false }]
    const other = senderRecencyResult({ requested_count: 1 })
    other.messages = [{ ...first, ref: 'email_message:99999999-9999-4999-8999-999999999999', from_email_norm: 'nora@gmail.example' }]
    const { gateway: port } = gateway({ senderRecency: vi.fn(async (asked: { participants: Array<{ email?: string }> }) => asked.participants[0]?.email ? other : own) })
    const result = await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'fact', count: 3,
      participants: [{ name: 'Nora', role: 'sender' }], direction: 'inbound' }))
    expect(result.records.map(record => record.same_name_other_address === true)).toEqual([false, true, false, false])
  })
  it('delivers the newer mail of the same name with the page, beside five mailboxes without sync', async () => {
    const own = senderRecencyResult({ requested_count: 1, matched_total: 178, has_more: true, predicate_exhausted: false,
      negative_claims_allowed: false })
    own.retrieval.direction = 'inbound'
    own.messages[0]!.effective_at = '2026-12-17T11:38:00.000Z'
    own.resolution.same_name = [{ address: 'nora@gmail.example', name: 'Nora Example', messages: 2,
      newest_at: '2026-12-29T10:54:13.000Z', shared: false }]
    // As the gateway says it on the first page.
    own.limitations = withNewerSender([], own.resolution.same_name, own.messages[0]!.effective_at)
    own.mailbox_scope = scopedMailbox({ active_mailbox_count: 8, effective_source_account_count: 8,
      mail_sync_unavailable: [{ provider: 'imap', count: 5, last_success_vienna: null, names: ['TEST 1', 'TEST 2', 'TEST 3', 'TEST 4', 'TEST 5'] }] })
    const otherRef = 'email_message:22222222-2222-4222-8222-222222222222'
    const other = senderRecencyResult({ requested_count: 1 })
    other.messages = [{ ...other.messages[0]!, ref: otherRef, message_id: otherRef.slice(14), from_email_norm: 'nora@gmail.example',
      subject: 'Making of', effective_at: '2026-12-29T10:54:13.000Z' }]
    const sender = vi.fn(async (asked: { participants: Array<{ email?: string }> }) => asked.participants[0]?.email ? other : own)
    const { gateway: port } = gateway({ senderRecency: sender })
    const result = await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'fact', count: 1,
      participants: [{ name: 'Nora', role: 'sender' }], direction: 'inbound' }))
    expect(sender).toHaveBeenCalledTimes(2)
    expect(result.records.map(record => record.same_name_other_address === true)).toEqual([false, true])
    expect(result.meta.source_refs).toContain(otherRef)
    expect(result.meta.coverage).toMatchObject({ returned_count: 2 })
    const text = mailMarkdown({ records: result.records, read_adapter_meta: { ...result.meta,
      limitations: result.meta.limitations.map(note => 'Recency metadata read: ' + note) }, local_time_zone: 'Europe/Vienna' })!
    expect(text.match(/A newer mail may be from this person too/g)).toHaveLength(1)
    expect(text).toContain('Other address, same name.')
    expect(text).not.toContain('Not included:')
    // The newer mail of the other address stands first, the contact's own after it.
    expect(text.indexOf('Making of')).toBeGreaterThan(-1)
    expect(text.indexOf('Making of')).toBeLessThan(text.indexOf(String(own.messages[0]!.subject)))
    expect(text).toContain('Never synced: TEST 1, TEST 2, TEST 3, TEST 4, TEST 5.')
    expect(text).not.toContain('Name this in the answer')

    sender.mockClear()
    own.resolution.same_name = []
    await new EmailReadAdapter(port).read(request({ readMode: 'list', answerContract: 'fact', count: 1,
      participants: [{ name: 'Nora', role: 'sender' }], direction: 'inbound' }))
    expect(sender).toHaveBeenCalledOnce()
  })

  it.each([true, false])('keeps owner mailbox coverage separate from recency paging (body %s)', async includeLatestBody => {
    const recent = senderRecencyResult({ requested_count: 1, has_more: true, matched_total: 178, predicate_exhausted: false,
      negative_claims_allowed: false,
      continuation: { supported: true, cursor: { effective_at: LATEST, id: 'fd6e6b73-3249-4686-be24-b5d165e3322b' } },
    })
    recent.retrieval.direction = 'inbound'
    recent.resolution.requested_roles = ['sender']
    recent.mailbox_scope = scopedMailbox({ active_mailbox_count: 10, effective_source_account_count: 8,
      inactive_mailbox_count: 1, mail_sync_unavailable: [
        { provider: 'imap', count: 4, last_success_vienna: null },
        { provider: 'imap', count: 1, last_success_vienna: '2026-12-17 12:38' },
      ] })
    const sender = vi.fn(async () => recent)
    const detail = vi.fn(async () => messageDetailResult())
    const { gateway: port } = gateway({ senderRecency: sender, messageDetail: detail })
    const latest = request({
      readMode: 'list', answerContract: 'fact', orderBy: 'newest_first', count: 1,
      participants: [{ name: 'Erika Muster', role: 'sender' }], direction: 'inbound',
      ...(includeLatestBody ? { includeLatestBody: true } : {}),
    })
    const result = await new EmailReadAdapter(port).read(latest)
    expect(sender).toHaveBeenCalledOnce()
    expect(result.meta.query_shape).toBe('email.sender_recency')
    expect(detail).toHaveBeenCalledTimes(includeLatestBody ? 1 : 0)
    if (includeLatestBody) expect(detail).toHaveBeenCalledWith(expect.objectContaining({
      messageRef: DETAIL_MESSAGE_REF, tenantId: latest.tenantId, userId: latest.userId,
    }), undefined)
    expect(result.meta.mailbox_status).toEqual({ active: 8, inactive: 1, sync_unavailable: 5, no_recorded_sync: 4 })
    recent.mailbox_scope = scopedMailbox()
    recent.limitations = ['Mail sync unavailable: 42 IMAP mailboxes.']
    const healthy = await new EmailReadAdapter(port).read(latest)
    expect(healthy.meta.coverage.has_more).toBe(true)
    expect(healthy.meta.mailbox_status).toEqual({ active: recent.mailbox_scope.effective_source_account_count,
      inactive: 0, sync_unavailable: 0, no_recorded_sync: 0 })
  })

  it('reads only the first authorized newest message through the existing fresh detail port', async () => {
    const recent = senderRecencyResult({ returned_count: 2, matched_total: 2 })
    recent.resolution.addresses = ['erika@example.test', 'erika.other@example.test']
    recent.resolution.address_count = 2
    recent.messages.push({ ...recent.messages[0]!, ref: 'email_message:22222222-2222-4222-8222-222222222222',
      message_id: '22222222-2222-4222-8222-222222222222' })
    const sender = vi.fn(async () => recent)
    const body = messageDetailResult()
    body.disclosure_receipt = { message_ref: DETAIL_MESSAGE_REF, source_revision: 'source',
      content_revision: 'content', attachment_graph_revision: 'attachments' }
    const detail = vi.fn(async () => body)
    const { gateway: port } = gateway({ senderRecency: sender, messageDetail: detail })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true }))
    expect(sender).toHaveBeenCalledOnce()
    expect(detail).toHaveBeenCalledOnce()
    expect(detail).toHaveBeenCalledWith({ tenantId: TENANT, userId: USER,
      messageRef: DETAIL_MESSAGE_REF, signal: undefined })
    expect(result.meta.query_shape).toBe('email.sender_recency')
    expect(result.records).toHaveLength(2)
    expect(result.records[1]).not.toHaveProperty('latest_message_detail')
    const nested = result.records[0]!.latest_message_detail as any
    expect(nested.records[0].body_preview).toBe('Wir brauchen das Angebot bis Freitag.')
    expect(nested.read_adapter_meta.query_shape).toBe('email.message_detail')
    expect(nested.read_adapter_meta.disclosure_receipt).toEqual(body.disclosure_receipt)
    expect(nested.provenance.source_refs).toEqual([DETAIL_MESSAGE_REF])
    expect(result.meta.limitations.join(' ')).toContain('All other records remain metadata only')
  })
  it('5.62 accepts the captured list+latest-body combination without reducing the metadata list', async () => {
    const recent = senderRecencyResult({ returned_count: 2, matched_total: 2 })
    recent.messages.push({ ...recent.messages[0]!, ref: 'email_message:22222222-2222-4222-8222-222222222222',
      message_id: '22222222-2222-4222-8222-222222222222' })
    const detail = vi.fn(async () => messageDetailResult())
    const { gateway: port } = gateway({ participantRecency: async () => ({ ...recent, executed_shape: 'email.participant_recency' }), messageDetail: detail })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list', includeLatestBody: true }))
    expect(result.records).toHaveLength(2)
    expect(detail).toHaveBeenCalledOnce()
    expect(result.records[0]).toHaveProperty('latest_message_detail')
    expect(result.records[1]).not.toHaveProperty('latest_message_detail')
    expect(result.meta.recency_coverage).toMatchObject({ examined_count: 2, returned_count: 2 })
  })
  it('keeps the flag absent or false as the unchanged metadata-only reader', async () => {
    for (const includeLatestBody of [undefined, false]) {
      const { gateway: port, calls } = gateway()
      const result = await new EmailReadAdapter(port).read(request({ includeLatestBody }))
      expect(calls).toEqual(['senderRecency'])
      expect(result.records[0]).not.toHaveProperty('latest_message_detail')
    }
  })
  it('preserves both original coverage states and the independent body cursor on partial detail', async () => {
    const detail = truncatedMessageDetailResult()
    const { gateway: port } = gateway({ messageDetail: async () => detail })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true,
      participants: [{ name: 'Erika Muster', role: 'sender' }] }))
    const meta = result.meta as any
    expect(meta.recency_coverage.complete_for_request).toBe(true)
    expect(meta.recency_answerability.answerability).toBe('AUTHORITATIVE')
    expect(meta.coverage).toMatchObject({ complete_for_request: false, negative_claims_allowed: false })
    expect(meta.answerability).toMatchObject({ answerability: 'USEFUL_PARTIAL', reason_code: 'latest_message_body_incomplete' })
    expect(meta.continuation.token).toBeNull()
    expect((result.records[0]!.latest_message_detail as any).read_adapter_meta.continuation.token).toBe(detail.continuation_token)
    expect(meta.stage_timings.latest_body_body_chars).toBe(2000)
  })
  it('reports a freshly denied body as incomplete and never substitutes another message', async () => {
    const detail = vi.fn(async () => messageDetailResult(false))
    const { gateway: port } = gateway({ messageDetail: detail })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true,
      participants: [{ name: 'Erika Muster', role: 'sender' }] }))
    expect(detail).toHaveBeenCalledOnce()
    expect((result.records[0]!.latest_message_detail as any).records).toEqual([])
    expect(result.meta.coverage.complete_for_request).toBe(false)
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.limitations.join(' ')).toContain('No other message was substituted')
  })
  it.each(['ambiguous', 'unresolved'] as const)('never reads body for %s identity', async outcome => {
    const detail = vi.fn(async () => messageDetailResult())
    const { gateway: port } = gateway({ senderRecency: async () => senderRecencyResult({}, outcome, 2), messageDetail: detail })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true }))
    expect(detail).not.toHaveBeenCalled()
    expect(result.records).toEqual([])
  })
  it('does not read a message that the existing fresh attachment scope removed', async () => {
    const detail = vi.fn(async () => messageDetailResult())
    const { gateway: port } = gateway({ readAttachmentMetadata: async () => [], messageDetail: detail })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true }))
    expect(result.records).toEqual([])
    expect(detail).not.toHaveBeenCalled()
  })
  it('does not replace a now-unreadable newest message with an older remaining metadata row', async () => {
    const recent = senderRecencyResult({ returned_count: 2, matched_total: 2 })
    const older = { ...recent.messages[0]!, ref: 'email_message:22222222-2222-4222-8222-222222222222',
      message_id: '22222222-2222-4222-8222-222222222222' }
    recent.messages.push(older)
    const detail = vi.fn(async () => messageDetailResult())
    const base = gateway().gateway
    const { gateway: port } = gateway({ senderRecency: async () => recent, messageDetail: detail,
      readAttachmentMetadata: input => base.readAttachmentMetadata({ ...input, recordRefs: [older.ref] }) })
    const result = await new EmailReadAdapter(port).read(request({ includeLatestBody: true }))
    expect(result.records[0]?.ref).toBe(older.ref)
    expect(result.records[0]).not.toHaveProperty('latest_message_detail')
    expect(detail).not.toHaveBeenCalled()
    expect(result.meta.limitations.join(' ')).toContain('No other message was substituted')
  })
  it('keeps an oversized composite losslessly continuable despite new timing values, with bound MAC/actor checks', async () => {
    const body = messageDetailResult()
    body.message = { ...body.message!, body_preview: '😀'.repeat(16000), body_chars: 16000 }
    let reads = 0
    const detail = vi.fn(async () => ({ ...body, stage_timings: { query_ms: ++reads } }))
    const { gateway: port } = gateway({ messageDetail: detail })
    const adapter = new EmailReadAdapter(port)
    let page = await adapter.read(request({ includeLatestBody: true }))
    const firstCursor = page.meta.continuation.token!
    expect(firstCursor).toBeTruthy()
    const chunks: string[] = []
    const consume = (result: typeof page) => {
      const fragment = result.records[0]?.content_fragment as { text: string } | undefined
      expect(fragment).toBeDefined()
      chunks.push(fragment!.text)
    }
    consume(page)
    const seen = new Set<string>()
    while (page.meta.continuation.token) {
      const cursor = page.meta.continuation.token
      expect(seen.has(cursor)).toBe(false)
      seen.add(cursor)
      page = await adapter.read(request({ includeLatestBody: true, cursor }))
      consume(page)
    }
    const reassembled = JSON.parse(chunks.join(''))
    expect(reassembled.records[0].latest_message_detail.records[0].body_preview).toBe(body.message.body_preview)
    expect(reassembled.records[0].latest_message_detail.read_adapter_meta).not.toHaveProperty('stage_timings')
    expect(reassembled.read_adapter_meta.stage_timings.latest_body_query_ms).toBe(1)
    expect(reads).toBeGreaterThan(1)
    const callsBeforeDenied = detail.mock.calls.length
    await expect(adapter.read(request({ includeLatestBody: true, cursor: firstCursor,
      userId: '22222222-2222-4222-8222-222222222222' }))).rejects.toBeInstanceOf(ReadCursorStaleError)
    const parts = firstCursor.split('.')
    parts[2] = (parts[2]!.startsWith('A') ? 'B' : 'A') + parts[2]!.slice(1)
    await expect(adapter.read(request({ includeLatestBody: true, cursor: parts.join('.') }))).rejects.toBeInstanceOf(ReadCursorStaleError)
    expect(detail.mock.calls).toHaveLength(callsBeforeDenied)
  })
  const unsupported: Partial<EmailWorkspaceReadInput>[] = [
    { answerContract: 'verify' },
    { readMode: 'detail', recordRef: DETAIL_MESSAGE_REF }, { readMode: 'thread', threadRef: 'email_thread:other' },
    { participants: [] }, { participants: [{ email: 'erika@example.test', role: 'recipient' }] },
    { orderBy: 'oldest_first' }, { cursor: 'metadata-cursor' }, { topicTerms: ['query'] },
  ]
  it.each(unsupported)('refuses unsupported selectors before any query: %j', async overrides => {
    const indexLag = vi.fn(), sender = vi.fn(), detail = vi.fn()
    const { gateway: port } = gateway({ indexLag, senderRecency: sender, messageDetail: detail })
    await expect(new EmailReadAdapter(port).read(request({ ...overrides, includeLatestBody: true })))
      .rejects.toBeInstanceOf(ReadAdapterRequestError)
    expect(indexLag).not.toHaveBeenCalled()
    expect(sender).not.toHaveBeenCalled()
    expect(detail).not.toHaveBeenCalled()
  })
  it.each([{ answerContract: 'research', question: 'Was schrieb Erika zum Angebot?' }, { answerContract: 'research', topicTerms: ['Angebot'] },
    { answerContract: 'list', topicTerms: ['Angebot'] }] as Partial<EmailWorkspaceReadInput>[])(
    'runs a search that also asks for the latest text and says how to open it: %j', async overrides => {
    const questionRanking = vi.fn(async (_input: any) => ({ records: [{ ref: DETAIL_MESSAGE_REF, subject: 'Angebot' }], readable: true,
      resolution: null, fallback: false, revision: 'a'.repeat(64), stage_timings: {}, limitations: [],
      text_search: { examined_count: 42, matched_count: 1, import_window: [] } }) as any)
    const detail = vi.fn()
    const { gateway: port } = gateway({ questionRanking, messageDetail: detail })
    const plain = await new EmailReadAdapter(port).read(request(overrides))
    const asked = await new EmailReadAdapter(port).read(request({ ...overrides, includeLatestBody: true }))
    expect(JSON.stringify(questionRanking.mock.calls[1])).toBe(JSON.stringify(questionRanking.mock.calls[0]))
    expect(asked.records).toHaveLength(1)
    expect(asked.records).toEqual(plain.records)
    expect(asked.meta.limitations).toEqual([...plain.meta.limitations, expect.stringContaining('read_mode=detail')])
    expect(detail).not.toHaveBeenCalled()
  })
  it('keeps absent actors and cancellation outside the detail reader', async () => {
    const controller = new AbortController()
    const detail = vi.fn(async () => messageDetailResult())
    const base = gateway().gateway
    const { gateway: port } = gateway({ messageDetail: detail,
      readAttachmentMetadata: async input => { const records = await base.readAttachmentMetadata(input); controller.abort(); return records } })
    await expect(new EmailReadAdapter(port).read(request({ includeLatestBody: true, userId: undefined as never }))).rejects.toBeInstanceOf(EmailMailboxScopeError)
    await expect(new EmailReadAdapter(port).read(request({ includeLatestBody: true, signal: controller.signal }))).rejects.toThrow()
    expect(detail).not.toHaveBeenCalled()
  })
  it('refuses a mismatched detail reference rather than returning another mail', async () => {
    const wrong = messageDetailResult()
    wrong.message = { ...wrong.message!, ref: 'email_message:22222222-2222-4222-8222-222222222222' }
    const detail = vi.fn(async () => wrong)
    const { gateway: port } = gateway({ messageDetail: detail })
    await expect(new EmailReadAdapter(port).read(request({ includeLatestBody: true }))).rejects.toBeInstanceOf(ReadAdapterRequestError)
    expect(detail).toHaveBeenCalledOnce()
  })
})

describe('EmailReadAdapter: read_mode=detail reads message content', () => {
  const REF = DETAIL_MESSAGE_REF

  it('projects oversized wake details to explicit compact excerpts while public reads keep lossless byte paging', async () => {
    const detail = truncatedMessageDetailResult()
    Object.assign(detail.message!, { from_name: 'TEST sender', received_at: '2026-11-03T08:30:00.000Z' })
    detail.message!.speaker_text = 'Attributed source '.repeat(8_000)
    detail.message!.attachments = [{ ref: 'email_attachment:00000000-0000-4000-8000-000000000021',
      filename: 'source-report.pdf', mime_type: 'application/pdf', size_bytes: 120,
      dam_ingest_status: 'ready', asset_id: '00000000-0000-4000-8000-000000000022',
      asset_ref: 'asset:00000000-0000-4000-8000-000000000022', has_extracted_text: true }]
    const { gateway: port } = gateway({ messageDetail: async () => detail })
    const adapter = new EmailReadAdapter(port)
    const input = request({ readMode: 'detail', recordRef: REF, participants: undefined, count: 1 })
    const wire = await adapter.read(input)
    expect(wire.records[0]).toHaveProperty('content_fragment')
    expect(wire.meta.continuation.token).toBeTruthy()
    const native = await adapter.read({ ...input, sourceDisclosure: true })
    expect(native.records[0]).toMatchObject({ ref: detail.message!.ref,
      subject: detail.message!.subject, from_name: detail.message!.from_name,
      from_email_norm: detail.message!.from_email_norm, received_at: detail.message!.received_at,
      body_preview: detail.message!.body_preview, source_projection: 'wake_preview' })
    for (const field of ['speaker_text', 'segments', 'attachments', 'links'])
      expect(native.records[0]).not.toHaveProperty(field)
    expect(Buffer.byteLength(JSON.stringify(native.records))).toBeLessThan(4_000)
    expect(native.meta.source_refs).toEqual(wire.meta.source_refs)
    expect(native.meta.limitations).toContainEqual(expect.stringContaining('Compact wake excerpt'))
    expect(native.meta.coverage).toMatchObject({ has_more: true, complete_for_request: false })
    expect(native.meta.continuation.token).toBe(detail.continuation_token)
    port.messageDetail = async () => messageDetailResult(false)
    const revoked = await adapter.read({ ...input, sourceDisclosure: true })
    expect(revoked.records).toEqual([])
    expect(revoked.meta.answerability.answerability).toBe('INSUFFICIENT')
  })

  it('does not expose server source disclosure to public tool arguments or non-detail reads', async () => {
    const args = { domain: 'email', answer_contract: 'fact', read_mode: 'detail', record_ref: REF, count: 1,
      status_message: 'Ich lese die ausgewählte Nachricht.' }
    expect(workspaceReadSingleSchema.safeParse(args).success).toBe(true)
    for (const key of ['sourceDisclosure', 'source_disclosure'])
      expect(workspaceReadSingleSchema.safeParse({ ...args, [key]: true }).success).toBe(false)
    const mapped = toWorkspaceReadAdapterInput({ tenantId: TENANT, userId: USER,
      workspace: { ...args, sourceDisclosure: true } as never })
    expect(mapped).not.toHaveProperty('sourceDisclosure')
    const { gateway: port } = gateway()
    const adapter = new EmailReadAdapter(port)
    for (const readMode of ['list', 'thread', undefined] as const)
      await expect(adapter.read(request({ readMode, sourceDisclosure: true, recordRef: REF })))
        .rejects.toThrow('Server mail source disclosure requires one exact detail')
    await expect(adapter.read(request({ readMode: 'detail', sourceDisclosure: true, recordRef: REF }),
      { kind: 'durable_source_page' })).rejects.toThrow('Server mail source disclosure requires one exact detail')
  })

  it('offers attachment continuation without calling a capped message complete', async () => {
    const { gateway: port } = gateway()
    const detail = messageDetailResult()
    detail.status = 'partial'
    detail.message!.attachments_has_more = true
    detail.message!.attachments = [
      {
        ref: 'email_attachment:00000000-0000-4000-8000-000000000021',
        filename: 'offer.pdf',
        mime_type: 'application/pdf',
        size_bytes: 120,
        dam_ingest_status: 'ready',
        asset_id: '00000000-0000-4000-8000-000000000022',
        asset_ref: 'asset:00000000-0000-4000-8000-000000000022',
        has_extracted_text: true,
      },
    ]
    detail.continuation_token = syntacticDetailCursor(
      TENANT,
      REF,
      0,
      USER,
      '00000000-0000-4000-8000-000000000023'
    )
    detail.limitations = [
      'Additional attachment metadata remains unread on this page and is reachable with the returned email_cursor.',
    ]
    port.messageDetail = async () => detail

    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )
    expect(result.records[0]?.attachments).toEqual(detail.message!.attachments)
    expect(result.meta.coverage).toMatchObject({
      has_more: true,
      complete_for_request: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.answerability.answerability).not.toBe('AUTHORITATIVE')
    expect(result.meta.continuation).toEqual({
      supported: true,
      token: detail.continuation_token,
    })
    expect(result.meta.limitations.join(' ')).toContain('reachable with the returned email_cursor')
  })

  it('fails closed when attachment metadata is unread but no continuation token is executable', async () => {
    const { gateway: port } = gateway()
    const detail = messageDetailResult()
    detail.status = 'partial'
    detail.message!.attachments_has_more = true
    port.messageDetail = async () => detail

    await expect(
      new EmailReadAdapter(port).read(
        request({
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: REF,
          participants: undefined,
        })
      )
    ).rejects.toThrow(/unread content without an executable continuation token/)
  })

  it('reads the message by ref instead of selecting a metadata shape', async () => {
    // The hole this closes: every other email shape is metadata-only, so "what was it about" had
    // no content-bearing option in this surface at all.
    const { gateway: port, calls } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )

    expect(calls).toEqual(['messageDetail'])
    expect(result.records).toHaveLength(1)
    expect(result.records[0]!.body_preview).toBe('Wir brauchen das Angebot bis Freitag.')
    expect(result.meta.query_shape).toBe('email.message_detail')
    expect(result.meta.source_refs).toEqual([REF])
  })

  it('keeps a complete legacy detail call authoritative and without a cursor', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )

    expect(result.meta.coverage.complete_for_request).toBe(true)
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.coverage.has_more).toBe(false)
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
  })

  it('does not present a truncated detail page as complete or authoritative', async () => {
    const { gateway: port } = gateway({
      messageDetail: async () => truncatedMessageDetailResult(),
    })
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )

    expect(result.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: true,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.continuation.supported).toBe(true)
    expect(result.meta.continuation.token).toEqual(expect.any(String))
    expect(result.meta.limitations.join(' ')).toContain('characters 1-2000 of 2500')
  })

  it('replays the opaque detail cursor into the next body range', async () => {
    const first = await new EmailReadAdapter(
      gateway({ messageDetail: async () => truncatedMessageDetailResult() }).gateway
    ).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )
    const token = first.meta.continuation.token!
    expect(token).not.toContain('{')

    let seenContinuationToken: string | undefined
    const finalPage = messageDetailResult()
    finalPage.message = {
      ...finalPage.message!,
      body_preview: 'y'.repeat(500),
      body_chars: 500,
    }
    finalPage.limitations = [
      ...finalPage.limitations,
      'This page returned body characters 2001-2500 of 2500 and reached the end.',
    ]
    const { gateway: port } = gateway({
      messageDetail: async (input) => {
        seenContinuationToken = input.continuationToken
        return finalPage
      },
    })
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
        cursor: token,
      })
    )

    expect(seenContinuationToken).toBe(token)
    expect(result.records[0]?.body_preview).toBe('y'.repeat(500))
    expect(result.meta.coverage).toMatchObject({
      complete_for_request: false,
      has_more: false,
      predicate_exhausted: false,
      negative_claims_allowed: false,
    })
    expect(result.meta.answerability.answerability).toBe('USEFUL_PARTIAL')
    expect(result.meta.continuation).toEqual({ supported: false, token: null })
    expect(result.meta.limitations.join(' ')).toContain('characters 2001-2500 of 2500')
  })

  it('refuses a detail cursor when the tenant or message binding changes before reading', async () => {
    const first = await new EmailReadAdapter(
      gateway({ messageDetail: async () => truncatedMessageDetailResult() }).gateway
    ).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )
    const token = first.meta.continuation.token!
    let calls = 0
    const { gateway: port } = gateway({
      messageDetail: async () => {
        calls += 1
        return messageDetailResult()
      },
    })

    await expect(
      new EmailReadAdapter(port).read(
        request({
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: 'email_message:22222222-2222-4222-8222-222222222222',
          participants: undefined,
          cursor: token,
        })
      )
    ).rejects.toThrow(/issued for a different question/)
    await expect(
      new EmailReadAdapter(port).read(
        request({
          tenantId: '33333333-3333-4333-8333-333333333333',
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: REF,
          participants: undefined,
          cursor: token,
        })
      )
    ).rejects.toThrow(/issued for a different question/)
    expect(calls).toBe(0)
  })

  it('reports what the read cost in content next to what it cost in time', async () => {
    const { gateway: port } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )

    expect(result.meta.stage_timings).toEqual({
      pool_wait_ms: 1,
      resolution_ms: 0,
      query_ms: 9,
      body_chars: 36,
    })
  })

  it('refuses a detail read with no ref, and names what it needs', async () => {
    const { gateway: port, calls } = gateway()

    await expect(
      new EmailReadAdapter(port).read(
        request({ answerContract: 'fact', readMode: 'detail', participants: undefined })
      )
    ).rejects.toThrow(/record_ref/)
    expect(calls).toEqual([])
  })

  it('opens a mail that was asked for as a list as the one mail it is', async () => {
    const { gateway: port } = gateway()
    const read = (answerContract: 'fact' | 'list') => new EmailReadAdapter(port).read(
      request({ answerContract, readMode: 'detail', recordRef: REF, participants: undefined }))
    const [asked, plain] = [await read('list'), await read('fact')]
    expect(asked.records).toEqual(plain.records)
    expect(asked.meta.query_shape).toBe('email.message_detail')
    expect(asked.meta.answerability).toEqual(plain.meta.answerability)
  })

  it('reports an unresolvable ref as insufficient with the reason, not as an empty success', async () => {
    const { gateway: port } = gateway({
      messageDetail: async () => messageDetailResult(false) as never,
    })
    const result = await new EmailReadAdapter(port).read(
      request({
        answerContract: 'fact',
        readMode: 'detail',
        recordRef: REF,
        participants: undefined,
      })
    )

    expect(result.records).toEqual([])
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(result.meta.limitations.join(' ')).toContain('No message with that reference')
  })
})

describe('EmailReadAdapter: the sender scan hands back a token it will accept', () => {
  const CURSOR_AT = '2026-07-29T14:00:33.000Z'
  const CURSOR_ID = 'fd6e6b73-3249-4686-be24-b5d165e3322b'
  const DETAIL_REF = 'email_message:fd6e6b73-3249-4686-be24-b5d165e3322b'

  function continuable(): EmailSenderRecencyResult {
    return senderRecencyResult({
      has_more: true,
      matched_total: 42,
      predicate_exhausted: false,
      negative_claims_allowed: false,
      continuation: { supported: true, cursor: { effective_at: CURSOR_AT, id: CURSOR_ID } },
    })
  }

  async function firstPage(overrides: Partial<EmailWorkspaceReadInput> = {}): Promise<string> {
    const result = await new EmailReadAdapter(
      gateway({ senderRecency: async () => continuable() }).gateway
    ).read(request({ answerContract: 'list', ...overrides }))
    return result.meta.continuation.token!
  }

  it('9.13 forwards ingestion time and refuses a received-time continuation for that window', async () => {
    const receivedCursor = await firstPage({ participants: [] })
    const ingestedCursor = await firstPage({ participants: [], dateBasis: 'ingested_at' })
    const sender = vi.fn(async () => continuable())
    const adapter = new EmailReadAdapter(gateway({ senderRecency: sender }).gateway)
    await expect(adapter.read(request({ answerContract: 'list', participants: [], dateBasis: 'ingested_at', cursor: receivedCursor })))
      .rejects.toMatchObject({ code: 'stale_cursor' })
    expect(sender).not.toHaveBeenCalled()
    await adapter.read(request({ answerContract: 'list', participants: [], dateBasis: 'ingested_at', cursor: ingestedCursor }))
    expect(sender).toHaveBeenCalledWith(expect.objectContaining({ dateBasis: 'ingested_at',
      cursor: { effective_at: CURSOR_AT, id: CURSOR_ID } }))
  })
  it('binds sender pagination to person_ref and forwards the unchanged identity', async () => {
    const participants = [{ person_ref: 'person:22222222-2222-4222-8222-222222222222', role: 'sender' as const }]
    const cursor = await firstPage({ participants })
    const { gateway: port, calls } = gateway()
    let seen: unknown = null
    const delegate = port.senderRecency.bind(port)
    port.senderRecency = async input => { seen = input.participants; return delegate(input) }
    const adapter = new EmailReadAdapter(port)
    await expect(adapter.read(request({ answerContract: 'list', cursor,
      participants: [{ person_ref: 'person:33333333-3333-4333-8333-333333333333', role: 'sender' }],
    }))).rejects.toMatchObject({ code: 'stale_cursor' })
    expect(calls).toEqual([])
    await adapter.read(request({ answerContract: 'list', cursor, participants }))
    expect(seen).toEqual(participants)
  })

  it('emits an opaque token, never a legible JSON object', async () => {
    // The defect this closes had two halves. This is the second: `JSON.stringify({effective_at,id})`
    // reads as an editable object, and an edited keyset position pages a predicate nobody checked.
    const { gateway: port } = gateway({ senderRecency: async () => continuable() })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list' }))

    const token = result.meta.continuation.token!
    expect(result.meta.continuation.supported).toBe(true)
    expect(token).not.toContain('effective_at')
    expect(token).not.toContain('{')
    const [format, body, mac] = token.split('.')
    expect(format).toBe('v1')
    expect(mac).toMatch(/^[A-Za-z0-9_-]{43}$/)
    expect(JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))).toMatchObject({
      a: 'email',
      s: 'email.sender_recency',
      p: { at: CURSOR_AT, id: CURSOR_ID },
    })
  })

  it('carries the token it issued back into the gateway keyset', async () => {
    // The first half: the gateway has taken a cursor and run the keyset since it was written, and
    // nothing could ever hand one back. A round trip through the schema field is the whole fix.
    const token = await firstPage()

    let seen: unknown = 'never called'
    const { gateway: port } = gateway({
      senderRecency: async (input) => {
        seen = input.cursor
        return senderRecencyResult()
      },
    })
    await new EmailReadAdapter(port).read(request({ answerContract: 'list', cursor: token }))

    expect(seen).toEqual({ effective_at: CURSOR_AT, id: CURSOR_ID })
  })

  it('refuses a token whose read changed, rather than paging a different question', async () => {
    // A cursor is a position inside ONE ordered predicate. Continue a different predicate from it
    // and the rows are real, ordered, and about a question nobody asked.
    const issued = await new EmailReadAdapter(gateway({
      senderRecency: async () => ({ ...continuable(), messages: [] }),
    }).gateway).read(request({ answerContract: 'list' }))
    const token = issued.meta.continuation.token!

    const { gateway: port, calls } = gateway({ senderRecency: async () => senderRecencyResult() })
    await expect(
      new EmailReadAdapter(port).read(
        request({ answerContract: 'list', cursor: token, direction: 'outbound' })
      )
    ).rejects.toThrow(/issued for a different question\. If question or selectors change, restart without email_cursor\. Only an unchanged read may repeat its original question and email_cursor\./)
    await expect(
      new EmailReadAdapter(port).read(
        request({ answerContract: 'list', cursor: token, orderBy: 'oldest_first' })
      )
    ).rejects.toThrow(/issued for a different question\. If question or selectors change, restart without email_cursor\. Only an unchanged read may repeat its original question and email_cursor\./)
    const originalRankedRead = request({ answerContract: 'research', readMode: 'list', question: 'Original requested topic', topicTerms: ['original', 'topic'] })
    const { cursor: _cursor, signal: _signal, ...selectors } = originalRankedRead
    const rankedToken = sealReadCursor({
      scope: { tenantId: TENANT, actorId: USER }, adapter: 'email',
      shape: 'email.question_ranked_search', binding: readCursorBinding(selectors),
      revision: 'a'.repeat(64), position: { offset: 1, character: 0 },
    })
    await expect(new EmailReadAdapter(port).read({
      ...originalRankedRead, question: 'Changed requested topic', cursor: rankedToken,
    })).rejects.toThrow(/issued for a different question\. If question or selectors change, restart without email_cursor/)
    // Refused before anything was read, so a rejected token can never cost a query.
    expect(calls).toEqual([])
  })

  it('continues the same read when the same people arrive in a different order', async () => {
    // Bound to the predicate, not to the spelling. Re-sending the same two people the other way
    // round selects the same rows, so refusing it would be a bind on typing.
    const two = [{ name: 'Erika Muster' }, { name: 'Martin Huber' }]
    const token = await firstPage({ participants: two })

    const { gateway: port } = gateway({ senderRecency: async () => senderRecencyResult() })
    await expect(
      new EmailReadAdapter(port).read(
        request({ answerContract: 'list', participants: [...two].reverse(), cursor: token })
      )
    ).resolves.toBeDefined()
  })

  it('refuses a hand-written token instead of guessing what it meant', async () => {
    const { gateway: port } = gateway()
    await expect(
      new EmailReadAdapter(port).read(
        request({ answerContract: 'list', cursor: 'not-a-token-this-read-issued' })
      )
    ).rejects.toThrow(/not a continuation token this read issued/)
  })

  it('refuses the sender token on a shape that did not issue it, rather than dropping it', async () => {
    // A token names one exact shape. Ignoring one here would
    // hand back page one of a different question while the caller believes it is holding page two.
    const { gateway: port, calls } = gateway()
    await expect(
      new EmailReadAdapter(port).read(request({ answerContract: 'verify', cursor: 'eyJ2IjoxfQ' }))
    ).rejects.toThrow(/continues a sender-recency, ranked-search or message-detail page only/)
    expect(calls).toEqual([])
  })

  it('refuses a sender-recency cursor on detail instead of treating it as a body offset', async () => {
    const token = await firstPage()
    const { gateway: port, calls } = gateway()

    await expect(
      new EmailReadAdapter(port).read(
        request({
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: DETAIL_REF,
          participants: undefined,
          cursor: token,
        })
      )
    ).rejects.toThrow(/not a continuation token this read issued/)
    expect(calls).toEqual([])
  })

  /** Rewrite the token body and keep the MAC: what an editor of a base64url token can do. */
  function reseal(token: string, edit: (body: Record<string, unknown>) => void): string {
    const [format, body, mac] = token.split('.')
    const decoded = JSON.parse(Buffer.from(body!, 'base64url').toString('utf8'))
    edit(decoded)
    return `${format}.${Buffer.from(JSON.stringify(decoded), 'utf8').toString('base64url')}.${mac}`
  }

  it('A:G12 refuses a moved keyset position even when the question is unchanged', async () => {
    // The measured gap: the unsigned token accepted an edited position as long as the question
    // fingerprint was left alone, and paged from a row nobody was handed.
    const moved = reseal(await firstPage(), (body) => {
      body.p = { at: '2020-01-01T00:00:00.000Z', id: '99999999-9999-4999-8999-999999999999' }
    })
    const { gateway: port, calls } = gateway()
    const refused = await new EmailReadAdapter(port)
      .read(request({ answerContract: 'list', cursor: moved }))
      .then(
        () => null,
        (error: unknown) => error
      )
    expect(refused).toBeInstanceOf(ReadCursorStaleError)
    expect(refused).toMatchObject({
      code: 'stale_cursor',
      reason: 'unverified',
      field: 'email_cursor',
    })
    expect(calls).toEqual([])
  })

  it('A:G12 refuses the token for another actor or tenant before the gateway runs, and resumes its own', async () => {
    const token = await firstPage()
    for (const presented of [
      { userId: '22222222-2222-4222-8222-222222222222' },
      { tenantId: '00000000-0000-4000-8000-000000000002' },
    ]) {
      const { gateway: port, calls } = gateway()
      await expect(
        new EmailReadAdapter(port).read(
          request({ answerContract: 'list', cursor: token, ...presented })
        )
      ).rejects.toMatchObject({ code: 'stale_cursor', reason: 'unverified' })
      expect(calls).toEqual([])
    }

    // The same-snapshot positive control: same tenant, same actor, same question.
    let seen: unknown = null
    const { gateway: port } = gateway({
      senderRecency: async (input) => {
        seen = input.cursor
        return senderRecencyResult()
      },
    })
    await new EmailReadAdapter(port).read(request({ answerContract: 'list', cursor: token }))
    expect(seen).toEqual({ effective_at: CURSOR_AT, id: CURSOR_ID })
  })

  /*
   * A:G13 / AR04-AC03 -- the revocation counterprobe.
   *
   * The token is a position and never a licence: page two re-runs the same tenant- and
   * actor-scoped read page one ran, so access withdrawn in between is withdrawn for page two. The
   * port stands in for the canonical reader's current authorization; nothing about page one is
   * cached or replayed.
   */
  describe('A:G13 / AR04-AC03: permission revoked between pages', () => {
    function revocableGateway() {
      const access = { allowed: true }
      const seen: Array<{ tenantId: string; cursor: unknown }> = []
      const port = gateway({
        senderRecency: async (input) => {
          seen.push({ tenantId: input.tenantId, cursor: input.cursor ?? null })
          // Revoked: the person the walk was about no longer resolves for this workspace user.
          return access.allowed ? continuable() : senderRecencyResult({}, 'unresolved')
        },
      }).gateway
      return { access, seen, adapter: new EmailReadAdapter(port) }
    }

    it('refuses page two as a typed restart once access is withdrawn, with no records', async () => {
      const { access, seen, adapter } = revocableGateway()
      const first = await adapter.read(request({ answerContract: 'list' }))
      expect(first.records).toHaveLength(1)
      const token = first.meta.continuation.token!

      access.allowed = false
      const refused = await adapter.read(request({ answerContract: 'list', cursor: token })).then(
        () => null,
        (error: unknown) => error
      )

      // The read ran again, under the current scope, from the verified position ...
      expect(seen).toEqual([
        { tenantId: TENANT, cursor: null },
        { tenantId: TENANT, cursor: { effective_at: CURSOR_AT, id: CURSOR_ID } },
      ])
      // ... and the denial is a restart the caller can see, not an empty last page.
      expect(refused).toBeInstanceOf(ReadCursorStaleError)
      expect(refused).toMatchObject({ reason: 'source_unavailable', field: 'email_cursor' })
      expect((refused as Error).message).toContain('not a complete answer')
      expect((refused as Error).message).not.toContain('Angebot')
    })

    it('lets an authorization failure of the reader through unchanged instead of serving page two', async () => {
      const denial = new ReadAdapterRequestError('not_found', 'The mailbox is not available.')
      let allowed = true
      const { gateway: port } = gateway({
        senderRecency: async () => {
          if (!allowed) throw denial
          return continuable()
        },
      })
      const adapter = new EmailReadAdapter(port)
      const token = (await adapter.read(request({ answerContract: 'list' }))).meta.continuation
        .token!

      allowed = false
      await expect(adapter.read(request({ answerContract: 'list', cursor: token }))).rejects.toBe(
        denial
      )
    })

    it("refuses page two once the user's mailbox is no longer theirs, even though the person still resolves", async () => {
      // #1292: before the gateway carried a per-user mailbox scope, a disconnected mailbox was a
      // revocation page two could not see -- the tenant-wide read simply went on. The gateway now
      // re-reads the acting user's active mailboxes in the page's own snapshot and reports them;
      // an owner with none left has no walk to resume. Resolution is deliberately still
      // unambiguous here, so it is the mailbox scope alone that refuses.
      const scope = { mailbox: scopedMailbox() }
      const seen: Array<{ userId: string; cursor: unknown }> = []
      const { gateway: port } = gateway({
        senderRecency: async (input) => {
          seen.push({ userId: input.userId, cursor: input.cursor ?? null })
          return { ...continuable(), mailbox_scope: scope.mailbox }
        },
      })
      const adapter = new EmailReadAdapter(port)
      const token = (await adapter.read(request({ answerContract: 'list' }))).meta.continuation
        .token!

      scope.mailbox = withdrawnMailbox()
      const refused = await adapter.read(request({ answerContract: 'list', cursor: token })).then(
        () => null,
        (error: unknown) => error
      )

      expect(seen).toEqual([
        { userId: USER, cursor: null },
        { userId: USER, cursor: { effective_at: CURSOR_AT, id: CURSOR_ID } },
      ])
      expect(refused).toBeInstanceOf(ReadCursorStaleError)
      expect(refused).toMatchObject({ reason: 'source_unavailable', field: 'email_cursor' })
    })

    it('refuses the next body page of a message that left the user mailbox scope', async () => {
      let readable = true
      const { gateway: port } = gateway({
        messageDetail: async (input) => {
          expect(input.userId).toBe(USER)
          return readable
            ? truncatedMessageDetailResult()
            : {
                ...messageDetailResult(false),
                insufficient_reason:
                  'The acting user has no active connected mailbox in this workspace, so no mail was read.',
                mailbox_scope: withdrawnMailbox(),
              }
        },
      })
      const adapter = new EmailReadAdapter(port)
      const detail = {
        answerContract: 'fact' as const,
        readMode: 'detail' as const,
        recordRef: DETAIL_REF,
        participants: undefined,
      }
      const token = (await adapter.read(request(detail))).meta.continuation.token!
      expect(token).toBeTruthy()

      readable = false
      await expect(adapter.read(request({ ...detail, cursor: token }))).rejects.toMatchObject({
        name: 'ReadCursorStaleError',
        reason: 'source_unavailable',
        field: 'email_cursor',
      })
      // Without a token the same unreadable message is an unserved read, not a restart.
      const unserved = await adapter.read(request(detail))
      expect(unserved.records).toEqual([])
      expect(unserved.meta.coverage.negative_claims_allowed).toBe(false)
    })

    it('still resumes page two while access stands (positive control)', async () => {
      const { seen, adapter } = revocableGateway()
      const token = (await adapter.read(request({ answerContract: 'list' }))).meta.continuation
        .token!
      const second = await adapter.read(request({ answerContract: 'list', cursor: token }))
      expect(second.records).toHaveLength(1)
      expect(seen).toHaveLength(2)
    })
  })
})

describe('Ranked email predicate and continuation contract', () => {
  it.each([
    { threadRef: 'email_thread:fd6e6b73-3249-4686-be24-b5d165e3322b', field: 'thread_ref' },
    { recordRef: DETAIL_MESSAGE_REF, field: 'record_ref' },
  ])('does not silently drop ranked reference $field', async ({ field, ...reference }) => {
    const { gateway: port, calls } = gateway()
    const result = await new EmailReadAdapter(port).read(
      request({ answerContract: 'research', topicTerms: ['Cedar'], ...reference })
    )
    expect(calls).toEqual([])
    expect(result.meta.predicate_facts).toMatchObject({ executed: null, unserved_fields: [field] })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })

  it('reports an unexecutable participant predicate without inventing results', async () => {
    const search = vi.fn(async () => {
      throw new EmailRankedSearchUnavailableError(
        'Recipient predicate unsupported; no query was run.'
      )
    })
    const result = await new EmailReadAdapter(gateway({ search }).gateway).read(
      request({
        answerContract: 'research',
        topicTerms: ['Cedar'],
        participants: [{ email: 'casey@example.test', role: 'recipient' }],
      })
    )
    expect(result.records).toEqual([])
    expect(result.meta.predicate_facts).toMatchObject({
      executed: null,
      unserved_fields: ['participants'],
    })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })

  it('maps stale ranked cursors to actionable invalid requests', async () => {
    const search = vi.fn(async () => {
      throw new EmailRankedSearchCursorError('Window changed; restart the read.')
    })
    await expect(
      new EmailReadAdapter(gateway({ search }).gateway).read(
        request({ answerContract: 'research', topicTerms: ['Cedar'], cursor: 'stale' })
      )
    ).rejects.toBeInstanceOf(ReadAdapterRequestError)
  })

  it('forwards requested sender and continuation and discloses executed search semantics', async () => {
    const search = vi.fn(async () => ({
      ...rankedResult(),
      retrieval: {
        ...rankedResult().retrieval,
        strategy: 'owner_mailbox_full_sparse_scan' as const,
      },
      coverage: {
        ...rankedResult().coverage,
        sparse_candidate_scan: {
          mode: 'owner_full_sparse_scan' as const,
          pages_examined: 3,
          candidates_found: 1_201,
          complete: true,
          non_advancing_page_detected: false,
        },
      },
      continuation: { supported: true, token: 'issued-by-gateway' },
    }))
    const adapter = new EmailReadAdapter(gateway({ search }).gateway)
    const participants = [{ email: 'casey@example.test', role: 'sender' as const }]
    const result = await adapter.read(
      request({
        answerContract: 'research',
        participants,
        topicTerms: ['Cedar', 'share'],
        count: undefined,
        cursor: 'issued-earlier',
      })
    )
    expect(search).toHaveBeenCalledWith(
      expect.objectContaining({
        participants,
        answerContract: 'research',
        resultLimit: 25,
        continuationToken: 'issued-earlier',
      })
    )
    expect(result.meta.continuation).toEqual({ supported: true, token: 'issued-by-gateway' })
    expect(result.meta.predicate_facts?.requested.participants).toEqual(participants)
    expect(result.meta.predicate_facts?.executed).toMatchObject({
      topic_operator: 'OR',
      indexed_fields: ['subject', 'snippet', 'body_text', 'from_addr'],
      returned_content: 'metadata_preview',
      order_scope: 'globally_ranked_owner_sparse_candidates',
      sender_filter_stage: 'after_owner_sparse_index_scan',
      sender_match_scope: 'resolved_address_set_only',
      sender_filter_excluded_count: null,
      sparse_candidate_scan: {
        mode: 'owner_full_sparse_scan',
        pages_examined: 3,
        candidates_found: 1_201,
        complete: true,
        non_advancing_page_detected: false,
      },
    })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })
})

/*
 * #1292: the email door reads the acting user's own mailboxes. The adapter is where the actor is
 * known, so it is where a missing one must stop the read and where every shape must receive it.
 */
describe('EmailReadAdapter: every shape runs as the acting user', () => {
  it('passes the acting user to all four shapes, and the ranked search as an owner scope', async () => {
    const seen: Record<string, unknown> = {}
    const { gateway: port } = gateway({
      senderRecency: async (input) => {
        seen.senderRecency = input.userId
        return senderRecencyResult()
      },
      participantThreadRecency: async (input) => {
        seen.participantThreadRecency = input.userId
        return threadRecencyResult()
      },
      messageDetail: async (input) => {
        seen.messageDetail = input.userId
        return messageDetailResult()
      },
      search: async (input) => {
        seen.search = input.mailboxScope
        return rankedResult()
      },
    })
    const adapter = new EmailReadAdapter(port)
    await adapter.read(request({ answerContract: 'fact' }))
    await adapter.read(request({ answerContract: 'verify' }))
    await adapter.read(
      request({ answerContract: 'fact', readMode: 'detail', recordRef: DETAIL_MESSAGE_REF })
    )
    await adapter.read(request({ answerContract: 'research', topicTerms: ['Angebot'] }))

    expect(seen).toEqual({
      senderRecency: USER,
      participantThreadRecency: USER,
      messageDetail: USER,
      search: { kind: 'owner', userId: USER },
    })
  })

  it.each([{ userId: undefined }, { userId: '' }, { userId: '   ' }, { userId: 'not-a-user-id' }])(
    'fails closed, typed, before any shape runs for userId=$userId',
    async ({ userId }) => {
      const { gateway: port, calls } = gateway()
      const adapter = new EmailReadAdapter(port)
      for (const shape of [
        request({ answerContract: 'fact', userId: userId as never }),
        request({ answerContract: 'verify', userId: userId as never }),
        request({
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: DETAIL_MESSAGE_REF,
          userId: userId as never,
        }),
        request({ answerContract: 'research', topicTerms: ['Angebot'], userId: userId as never }),
      ]) {
        await expect(adapter.read(shape)).rejects.toBeInstanceOf(EmailMailboxScopeError)
      }
      expect(calls).toEqual([])
    }
  )

  it('refuses a detail token minted for another user of the same tenant before reading', async () => {
    const { gateway: port, calls } = gateway()
    await expect(
      new EmailReadAdapter(port).read(
        request({
          answerContract: 'fact',
          readMode: 'detail',
          recordRef: DETAIL_MESSAGE_REF,
          participants: undefined,
          cursor: syntacticDetailCursor(
            TENANT,
            DETAIL_MESSAGE_REF,
            2_000,
            '22222222-2222-4222-8222-222222222222'
          ),
        })
      )
    ).rejects.toThrow(/acting user/)
    expect(calls).toEqual([])
  })
})

describe('email detail disclosure receipt propagation', () => {
  const REF = DETAIL_MESSAGE_REF
  it('retains the exact canonical receipt outside source text and preserves records/coverage', async () => {
    const detail = messageDetailResult()
    detail.disclosure_receipt = {message_ref: REF, source_revision: 'parent-v1', content_revision: 'text-v1', attachment_graph_revision: 'graph-v1'}
    const {gateway: port} = gateway({messageDetail: async () => detail})
    const result = await new EmailReadAdapter(port).read(request({answerContract: 'fact', readMode: 'detail', recordRef: REF, participants: undefined}))
    expect((result.meta as unknown as Record<string, unknown>).disclosure_receipt).toEqual(detail.disclosure_receipt)
    expect(result.records).toEqual([detail.message])
    expect(result.meta.query_shape).toBe('email.message_detail')
    expect(result.meta.coverage.predicate_exhausted).toBe(true)
  })
})

describe('selected stored conversation answerability', () => {
  function conversation(records = 7, selected = true) {
    return {
      executed_shape: selected ? 'email.thread_conversation' as const : 'email.thread_candidates' as const,
      records: Array.from({ length: records }, (_, index) => ({
        ref: `${selected ? 'email_message' : 'email_thread'}:${index}`,
        ...(selected ? { body_text: `Stored message ${index}`, body_source: 'body_clean_text' } : {}),
      })),
      selected_thread_ref: selected ? 'email_thread:01cbea39-c8b2-4291-ae60-b60d06803ca4' : null,
      readable: true,
      revision: 'c'.repeat(64),
      limitations: ['Only currently authorized stored messages; excluded and unsynchronized mail and attachments are outside this read.'],
      stage_timings: { pool_wait_ms: 0, resolution_ms: 0, query_ms: 1 },
    }
  }
  const threadInput = () => request({ answerContract: 'research', readMode: 'thread',
    participants: [], topicTerms: ['Muster & Partner Abschluss 2025'], count: 25 })

  it('accepts seven exhausted messages as complete source coverage while keeping research partial', async () => {
    const { gateway: canonicalGateway } = gateway({ threadConversation: async () => conversation() })
    const result = await new EmailReadAdapter(canonicalGateway).read(threadInput())
    expect(result.records).toHaveLength(7)
    expect(result.meta.coverage).toMatchObject({ status: 'complete', examined_count: 7,
      returned_count: 7, has_more: false, predicate_exhausted: true,
      complete_for_request: false, negative_claims_allowed: false })
    expect(result.meta.continuation).toEqual({ supported: true, token: null })
    expect(result.meta.answerability).toMatchObject({ answerability: 'USEFUL_PARTIAL',
      reason_code: 'interpretive_contract_partial_ceiling', directive: null })
    expect(result.meta.limitations.join(' ')).toContain('unsynchronized')
  })

  it('keeps an initial byte/count window and a terminal cursor tail partial', async () => {
    const { gateway: canonicalGateway } = gateway({ threadConversation: async () => conversation() })
    const adapter = new EmailReadAdapter(canonicalGateway)
    const input = { ...threadInput(), answerContract: 'list' as const, requestedCount: 3 }
    const first = await adapter.read(input)
    expect(first.records).toHaveLength(3)
    expect(first.meta.coverage).toMatchObject({ status: 'partial', has_more: true,
      predicate_exhausted: false, complete_for_request: false, negative_claims_allowed: false })
    const second = await adapter.read({ ...input, cursor: first.meta.continuation.token! })
    const last = await adapter.read({ ...input, cursor: second.meta.continuation.token! })
    expect(last.records).toHaveLength(1)
    expect(last.meta.coverage).toMatchObject({ status: 'partial', has_more: false,
      predicate_exhausted: false, complete_for_request: false, negative_claims_allowed: false })
    expect(last.meta.continuation.token).toBeNull()
  })

  it('5.62 forwards participants as a complete-thread selection assertion and binds continuation to it', async () => {
    const read = vi.fn(async () => conversation())
    const { gateway: port } = gateway({ threadConversation: read })
    const adapter = new EmailReadAdapter(port)
    const input = { ...threadInput(), participants: [{ email: 'casey@example.invalid', role: 'any' as const }],
      answerContract: 'list' as const, requestedCount: 2 }
    const first = await adapter.read(input)
    expect(read).toHaveBeenCalledWith(expect.objectContaining({ participants: input.participants }))
    expect(first.meta.predicate_facts).toMatchObject({
      requested: { participants: input.participants },
      executed: { participants: input.participants, participant_scope: 'thread_selection_only' },
      unserved_fields: [] })
    expect(first.meta.coverage.negative_claims_allowed).toBe(false)
    await expect(adapter.read({ ...input, participants: [{ email: 'other@example.invalid', role: 'any' }],
      cursor: first.meta.continuation.token! })).rejects.toBeInstanceOf(ReadCursorStaleError)
  })
  it('does not license conversation answers from ambiguous thread candidates', async () => {
    const { gateway: canonicalGateway } = gateway({ threadConversation: async () => conversation(2, false) })
    const result = await new EmailReadAdapter(canonicalGateway).read(threadInput())
    expect(result.records).toHaveLength(2)
    expect(result.meta.answerability).toMatchObject({ answerability: 'INSUFFICIENT',
      executed_shape: 'email.thread_candidates', reason_code: 'unknown_executed_shape' })
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  })
})


describe('ranked email byte-page scoring clock', () => {
  const initialTime = Date.parse('2026-10-18T06:00:00Z')
  const rankedInput = () => request({ answerContract: 'research', topicTerms: ['newsletter'], count: 25 })

  function fixture() {
    const calls: Array<number | undefined> = []
    let changed = false, reordered = false, denied = false
    const port = gateway({ search: async (input) => {
      calls.push(input.scoringTimeMs)
      if (denied) throw new EmailMailboxScopeError('Mailbox ownership was withdrawn.')
      const score = scoreEmailRetrievalCandidate({ sparseScore: 0.5, noiseLevel: 'low',
        noisePolicy: 'default', timestampMs: initialTime - 86_400_000, mailboxRoleMatches: null,
        replyState: 'not_available', scoringTimeMs: input.scoringTimeMs })
      const candidates = Array.from({ length: 6 }, (_, index) => ({
        ref: `email_message:${index}`, title: `${changed ? 'Changed' : 'Original'} metadata ${index} ` + 'x'.repeat(12_000), score,
      })) as unknown as EmailRetrievalGatewayResult['candidates']
      return { ...rankedResult(), candidates: reordered ? candidates.reverse() : candidates,
        coverage: { ...rankedResult().coverage, returned_count: candidates.length, candidate_pool_examined: candidates.length } }
    } }).gateway
    return { adapter: new EmailReadAdapter(port), calls, change: () => { changed = true },
      reorder: () => { reordered = true }, deny: () => { denied = true } }
  }

  function reseal(token: string, scoringTimeMs: unknown, omit = false) {
    const body = JSON.parse(Buffer.from(token.split('.')[1], 'base64url').toString('utf8'))
    const { scoringTimeMs: _clock, ...position } = body.p
    return sealReadCursor({ scope: { tenantId: TENANT, actorId: USER }, adapter: 'email',
      shape: 'email.byte_page', binding: body.b,
      position: omit ? position : { ...position, scoringTimeMs } })
  }

  it('reassembles every ranked record with exact scores after the clock advances', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(initialTime)
    try {
      const current = fixture(), input = rankedInput()
      const first = await current.adapter.read(input)
      expect(first.meta.coverage.has_more).toBe(true)
      expect(first.meta.continuation.token).toBeTruthy()
      now.mockReturnValue(initialTime + 60_000)
      const second = await current.adapter.read({ ...input, cursor: first.meta.continuation.token! })
      expect([...first.records, ...second.records].map(record => record.ref)).toEqual(
        Array.from({ length: 6 }, (_, index) => `email_message:${index}`))
      expect(second.records[0].score).toEqual(first.records[0].score)
      expect(second.meta.coverage.has_more).toBe(false)
      expect(current.calls).toEqual([initialTime, initialTime])
    } finally { now.mockRestore() }
  })

  it('preserves existing signed byte cursors without a scoring clock', async () => {
    const now = vi.spyOn(Date, 'now').mockReturnValue(initialTime)
    try {
      const current = fixture(), input = rankedInput()
      const first = await current.adapter.read(input)
      const legacy = reseal(first.meta.continuation.token!, undefined, true)
      const second = await current.adapter.read({ ...input, cursor: legacy })
      expect(second.records).not.toHaveLength(0)
      expect(current.calls).toEqual([initialTime, undefined])
      now.mockReturnValue(initialTime + 60_000)
      await expect(current.adapter.read({ ...input, cursor: legacy })).rejects.toMatchObject({
        code: 'stale_cursor', reason: 'revision_changed' })
    } finally { now.mockRestore() }
  })

  it.each(['change', 'reorder', 'deny'] as const)('still rechecks canonical sources and %s', async boundary => {
    const current = fixture(), input = rankedInput()
    const first = await current.adapter.read(input)
    current[boundary]()
    const continued = current.adapter.read({ ...input, cursor: first.meta.continuation.token! })
    if (boundary === 'deny') await expect(continued).rejects.toBeInstanceOf(EmailMailboxScopeError)
    else await expect(continued).rejects.toMatchObject({ code: 'stale_cursor', reason: 'revision_changed' })
    expect(current.calls).toHaveLength(2)
  })

  it('refuses malformed clocks, forged signatures and changed selectors before reading', async () => {
    const current = fixture(), input = rankedInput()
    const first = await current.adapter.read(input), token = first.meta.continuation.token!
    await expect(current.adapter.read({ ...input, cursor: reseal(token, -1) })).rejects.toMatchObject({
      code: 'stale_cursor', reason: 'malformed' })
    const [version, body, signature] = token.split('.')
    const forged = `${version}.${body}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
    await expect(current.adapter.read({ ...input, cursor: forged })).rejects.toMatchObject({ code: 'stale_cursor' })
    await expect(current.adapter.read({ ...input, cursor: token, userId: '22222222-2222-4222-8222-222222222222' })).rejects.toMatchObject({ code: 'stale_cursor' })
    await expect(current.adapter.read({ ...input, cursor: token, topicTerms: ['changed'] })).rejects.toMatchObject({ code: 'stale_cursor' })
    expect(current.calls).toHaveLength(1)
  })
})


describe('Question-only interpretive email reads', () => {
  it.each([false,true])('retains the authorized lexical count at the deadline (reference content=%s)', async withReference => {
    const questionRanking = vi.fn(async (_input: any) => ({ records: [], readable: true,
      resolution: null, fallback: true, revision: 'a'.repeat(64), stage_timings: {}, limitations: [] }))
    const { gateway: port } = gateway({ questionRanking })
    const adapter = new EmailReadAdapter(port)
    const input = request({ answerContract: 'research', participants: [],
      question: 'Which delivery failures arrived?', topicTerms: ['undeliverable'] })
    const empty = await adapter.read(input)
    questionRanking.mockImplementation(async input => {
      if(withReference)input.onSourceCandidates({records:[{ref:DETAIL_MESSAGE_REF}],readable:true,
        resolution:null,fallback:false,revision:'a'.repeat(64),stage_timings:{},limitations:[]})
      input.onExaminedCandidates(186)
      return new Promise(() => {})
    })
    vi.useFakeTimers()
    try {
      const pending = runReadAdapterWithDeadline({ timeoutMs: 15_000, emptyResult: empty,
        read: signal => adapter.read({ ...input, signal }) })
      await vi.advanceTimersByTimeAsync(15_000)
      const result = await pending
      expect(result.records).toEqual(withReference?[{ref:DETAIL_MESSAGE_REF}]:[])
      expect(result.meta.coverage).toMatchObject({ status: 'partial', examined_count: 186,
        returned_count: withReference?1:0, complete_for_request: false, negative_claims_allowed: false,
        predicate_exhausted: false })
      expect(result.meta.answerability.directive).toContain('mindestens 186')
      expect(result.meta.answerability.directive).toContain('unbekannt')
      expect(result.meta.limitations.join(' ')).toContain('not the number of relevant messages')
      expect(result.meta.continuation.token).toBeNull()
    } finally { vi.useRealTimers() }
  })

  it.each(['research', 'explain', 'relationship'] as const)(
    'executes %s with a question and no topic terms', async answerContract => {
      const questionRanking = vi.fn(async () => ({ records: [], readable: true,
        resolution: null, fallback: true, revision: 'a'.repeat(64), stage_timings: {}, limitations: [] }))
      const { gateway: port, calls } = gateway({ questionRanking })
      const result = await new EmailReadAdapter(port).read(request({ answerContract,
        question: 'Which marketing tool does this person use?', topicTerms: undefined }))
      expect(questionRanking).toHaveBeenCalledWith(expect.objectContaining({
        tenantId: TENANT, userId: USER, question: 'Which marketing tool does this person use?',
        queryTerms: undefined, participants: [{ name: 'Erika Muster' }],
      }))
      expect(calls).toEqual([])
      expect(result.meta.answerability.executed_shape).toBe('email.ranked_search')
      expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    }
  )

  it.each([undefined, '', '   '])('rejects empty question %s without topic terms', async question => {
    const questionRanking = vi.fn()
    const { gateway: port, calls } = gateway({ questionRanking })
    await expect(new EmailReadAdapter(port).read(request({ answerContract: 'research', question,
      topicTerms: undefined }))).rejects.toThrow(/topic_terms or a nonempty question is required/)
    expect(questionRanking).not.toHaveBeenCalled()
    expect(calls).toEqual([])
  })
})


describe('EmailReadAdapter attachment source truth', () => {
  it('preserves authorized parent declaration through list and detail without inventing local files', async () => {
    const source = { source_declared_attachment_presence: 'present' as const,
      attachment_acquisition_status: 'unknown' as const }
    const detail = messageDetailResult()
    Object.assign(detail.message!, source)
    const { gateway: port } = gateway({ messageDetail: async () => detail,
      readAttachmentMetadata: async ({ recordRefs }) => recordRefs.map(ref => ({ ref, ...source,
        has_attachments: false, attachment_count: 0, attachments: [], attachments_has_more: false })) })
    const adapter = new EmailReadAdapter(port)
    const list = await adapter.read(request({ answerContract: 'list' }))
    expect(list.records[0]).toMatchObject({ ...source, has_attachments: false, attachment_count: 0, attachments: [] })
    expect(list.meta.limitations.join(' ')).toContain('not a fresh provider check')
    const full = await adapter.read(request({ answerContract: 'fact', readMode: 'detail',
      participants: undefined, recordRef: DETAIL_MESSAGE_REF }))
    expect(full.records[0]).toMatchObject({ ...source, attachments: [] })
  })

  it('describes attachment-filter exhaustion as local readable rows even when the provider-positive parent is excluded', async () => {
    const { gateway: port } = gateway({ readAttachmentMetadata: async ({ recordRefs }) => recordRefs.map(ref => ({
      ref, has_attachments: false, attachment_count: 0, attachments: [], attachments_has_more: false,
      source_declared_attachment_presence: 'present', attachment_acquisition_status: 'unknown',
    })) })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list', hasAttachments: true }))
    expect(result.records).toEqual([])
    expect(result.meta.limitations.join(' ')).toContain('currently readable stored attachment rows')
    expect(result.meta.limitations.join(' ')).toContain('cannot establish provider-side attachment absence')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(JSON.stringify(result)).not.toContain('source_declared_attachment_presence')
  })

  it('withholds attachment source declarations when parent reauthorization returns no record', async () => {
    const { gateway: port } = gateway({ readAttachmentMetadata: async () => [],
      messageDetail: async () => messageDetailResult(false) })
    const adapter = new EmailReadAdapter(port)
    const listed = await adapter.read(request({ answerContract: 'list' }))
    expect(listed.records).toEqual([])
    const detail = await adapter.read(request({ readMode: 'detail', participants: undefined, recordRef: DETAIL_MESSAGE_REF }))
    expect(detail.records).toEqual([])
    expect(JSON.stringify([listed, detail])).not.toContain('source_declared_attachment_presence')
    expect(detail.meta.coverage.negative_claims_allowed).toBe(false)
  })
})


describe('5.46 omitted participant role', () => {
  function participantPage() {
    return { ...senderRecencyResult(), executed_shape: 'email.participant_recency' as const }
  }

  it.each(['fact', 'list'] as const)('executes %s with any role and preserves every selector', async answerContract => {
    const participantRecency = vi.fn(async () => participantPage())
    const { gateway: port, calls } = gateway({ participantRecency })
    const input = request({ answerContract, participants: [{ name: 'Erika Muster' }],
      direction: 'inbound', dateRange: { from: '2026-10-01T00:00:00Z' },
      orderBy: 'oldest_first', count: 7, hasAttachments: false,
      replyStates: ['no_reply_detected'], noise: { exclude_auto_generated: true } })
    const result = await new EmailReadAdapter(port).read(input)
    expect(calls).toEqual([])
    expect(participantRecency).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, userId: USER, participants: input.participants, direction: input.direction,
      dateRange: input.dateRange, orderBy: 'oldest_first', count: 7, hasAttachments: false,
      replyStates: input.replyStates, excludeAutoGenerated: true, cursor: null,
    }))
    expect(result.meta.query_shape).toBe('email.participant_recency')
    expect(result.meta.email_query_dimension_comparison).toMatchObject({
      classification: 'same_question', substitutions: [], changed_dimensions: [],
      requested: { participant_role: 'any' }, candidate: { participant_role: 'any' },
    })
    expect(result.records[0]?.effective_at).toBe(LATEST)
    expect(result.meta.limitations.join(' ')).not.toContain('covered only messages sent BY')
  })

  it('keeps explicit roles paired with their selectors alongside an omitted role', async () => {
    const participantRecency = vi.fn(async () => participantPage())
    const { gateway: port } = gateway({ participantRecency })
    const participants = [{ name: 'Erika Muster' }, { email: 'other@example.test', role: 'recipient' as const }]
    await new EmailReadAdapter(port).read(request({ answerContract: 'list', participants }))
    expect(participantRecency).toHaveBeenCalledWith(expect.objectContaining({ participants }))
  })

  it('pages the same participant predicate and rechecks lost mailbox authority', async () => {
    let denied = false
    const participantRecency = vi.fn(async () => ({ ...participantPage(),
      mailbox_scope: scopedMailbox({ outcome: denied ? 'no_active_mailbox' : 'scoped' }),
      coverage: { ...participantPage().coverage, has_more: true, matched_total: 2,
        predicate_exhausted: false, negative_claims_allowed: false,
        continuation: { supported: true, cursor: { effective_at: LATEST,
          id: 'fd6e6b73-3249-4686-be24-b5d165e3322b' } } } }))
    const { gateway: port } = gateway({ participantRecency })
    const adapter = new EmailReadAdapter(port)
    const first = await adapter.read(request())
    const cursor = first.meta.continuation.token!
    await adapter.read(request({ cursor }))
    expect(participantRecency).toHaveBeenLastCalledWith(expect.objectContaining({
      cursor: { effective_at: LATEST, id: 'fd6e6b73-3249-4686-be24-b5d165e3322b' },
    }))
    denied = true
    await expect(adapter.read(request({ cursor }))).rejects.toBeInstanceOf(ReadCursorStaleError)
  })

  it('preserves sender and exact recipient paths while accepting explicit any', async () => {
    const participantRecency = vi.fn(async () => participantPage())
    const contactSentRecency = vi.fn(async () => ({ ...senderRecencyResult(),
      executed_shape: 'email.contact_sent_recency' as const }))
    const { gateway: port, calls } = gateway({ participantRecency, contactSentRecency })
    const adapter = new EmailReadAdapter(port)
    const sender = await adapter.read(request({ participants: [{ name: 'Erika Muster', role: 'sender' }] }))
    expect(sender.records).toMatchObject(senderRecencyResult().messages)
    expect(calls).toEqual(['senderRecency'])
    await adapter.read(request({ answerContract: 'list', direction: 'outbound',
      participants: [{ email: 'erika@example.test', role: 'recipient' }] }))
    expect(contactSentRecency).toHaveBeenCalledWith(expect.objectContaining({ recipientAddresses: ['erika@example.test'] }))
    await adapter.read(request({ participants: [{ name: 'Erika Muster', role: 'any' }] }))
    expect(participantRecency).toHaveBeenCalledWith(expect.objectContaining({
      participants: [{ name: 'Erika Muster', role: 'any' }],
    }))
  })

  it('fails closed if the participant gateway is unavailable', async () => {
    const { gateway: port, calls } = gateway()
    await expect(new EmailReadAdapter(port).read(request())).rejects.toThrow('Participant recency is unavailable')
    expect(calls).toEqual([])
  })
})


describe('5.46 round 22 canonical participant selectors', () => {
  it.each([
    { name: 'Erika Muster' },
    { name: 'Erika Muster', role: 'any' as const },
    { name: 'Erika Muster', role: 'recipient' as const },
    { person_ref: 'person:217d8c59-af35-4e42-945c-3f8fbfe2bb40', role: 'recipient' as const },
  ])('passes canonical schema defaults and selector %j to the existing identity reader', async selector => {
    const parsed = workspaceReadSingleSchema.parse({ domain: 'email', answer_contract: 'list',
      read_mode: 'list', direction: 'outbound', participants: [selector], count: 25,
      status_message: 'Ich lese die Mails mit dem gewählten Teilnehmer.' })
    if (parsed.domain !== 'email') throw new Error('Expected email schema branch')
    const participantRecency = vi.fn(async () => ({ ...senderRecencyResult(),
      executed_shape: 'email.participant_recency' as const }))
    const { gateway: port, calls } = gateway({ participantRecency })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: parsed.answer_contract,
      participants: parsed.participants, direction: parsed.direction, count: parsed.count! }))
    expect(participantRecency).toHaveBeenCalledWith(expect.objectContaining({
      tenantId: TENANT, userId: USER, participants: parsed.participants, direction: 'outbound', count: 25,
    }))
    expect(result.meta.query_shape).toBe('email.participant_recency')
    expect(result.meta.email_query_dimension_comparison?.classification).toBe('same_question')
    expect(calls).toEqual([])
  })

  it.each(['ambiguous', 'unresolved'] as const)('keeps %s recipient identity non-authoritative', async outcome => {
    const { gateway: port, calls } = gateway({ participantRecency: async () => ({
      ...senderRecencyResult({}, outcome, 2), executed_shape: 'email.participant_recency' as const,
    }) })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list',
      participants: [{ name: 'Erika', role: 'recipient' }], direction: 'outbound' }))
    expect(result.records).toEqual([])
    expect(result.meta.answerability.answerability).toBe('INSUFFICIENT')
    expect(result.meta.coverage.negative_claims_allowed).toBe(false)
    expect(calls).toEqual([])
  })

  it('exposes count and cursor with a read-on obligation for an incomplete list', async () => {
    const { gateway: port } = gateway({ senderRecency: async () => senderRecencyResult({
      has_more: true, matched_total: 172, predicate_exhausted: false, negative_claims_allowed: false,
      continuation: { supported: true, cursor: { effective_at: LATEST, id: 'fd6e6b73-3249-4686-be24-b5d165e3322b' } },
    }) })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list',
      participants: [{ name: 'Erika', role: 'sender' }] }))
    expect(result.meta.coverage).toMatchObject({ returned_count: 1, examined_count: 172, has_more: true })
    expect(result.meta.continuation).toMatchObject({ supported: true, token: expect.any(String) })
    expect(result.meta.answerability.directive).toContain('answer is incomplete unless you read on')
    expect(result.meta.answerability.directive).toContain('1 of 172')
    expect(result.meta.answerability.directive).toContain('email_cursor=continuation.token')
    expect(result.meta.limitations[0]).toBe(result.meta.answerability.directive)
  })

  it('does not require more population pages for an authoritative latest-message fact', async () => {
    const { gateway: port } = gateway({ senderRecency: async () => senderRecencyResult({
      has_more: true, matched_total: 172, predicate_exhausted: false, negative_claims_allowed: false,
    }) })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'fact',
      participants: [{ name: 'Erika', role: 'sender' }] }))
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
    expect(result.meta.answerability.directive).toBeNull()
  })
})

describe('5.46 step3 server-side participant completion', () => {
  const ids = ['11111111-1111-4111-8111-111111111111',
    '22222222-2222-4222-8222-222222222222', '33333333-3333-4333-8333-333333333333']

  function pages(subjectSize = 0) {
    let hangLast = false, denyNext = false
    const read = vi.fn(async (input: Parameters<EmailCanonicalReadGateway['senderRecency']>[0]) => {
      const index = input.cursor ? ids.indexOf(input.cursor.id) + 1 : 0
      if (input.cursor && denyNext) return { ...senderRecencyResult({}, 'unresolved'), mailbox_scope: withdrawnMailbox() }
      if (hangLast && index === 2) return new Promise<EmailSenderRecencyResult>(() => {})
      const at = new Date(Date.parse(LATEST) - index * 60_000).toISOString()
      const result = senderRecencyResult({ requested_count: 1, matched_total: 3,
        has_more: index < 2, predicate_exhausted: index === 2, negative_claims_allowed: index === 2,
        continuation: { supported: true, cursor: index < 2 ? { effective_at: at, id: ids[index]! } : null } })
      result.messages = [{ ...result.messages[0]!, ref: `email_message:${ids[index]}`,
        message_id: ids[index]!, effective_at: at, subject: `${index} ` + 'x'.repeat(subjectSize) }]
      return result
    })
    const { gateway: port } = gateway({ senderRecency: read })
    const input = request({ answerContract: 'list', participants: [{ name: 'Erika', role: 'sender' }], count: 1 })
    return { adapter: new EmailReadAdapter(port), input, read,
      hang: () => { hangLast = true }, resume: () => { hangLast = false }, deny: () => { denyNext = true } }
  }

  it('collects the same native participant predicate in one call and preserves recency order', async () => {
    const current = pages()
    const signal = new AbortController().signal
    const result = await current.adapter.read({ ...current.input, signal })
    expect(result.records.map(record => record.ref)).toEqual(ids.map(id => `email_message:${id}`))
    expect(current.read).toHaveBeenCalledTimes(3)
    for (const [input] of current.read.mock.calls) expect(input).toMatchObject({
      tenantId: TENANT, userId: USER, participants: current.input.participants, signal,
    })
    // Asked for enough mails to fill the delivery, not for one after the other.
    expect(current.read.mock.calls.map(([input]) => input.count)).toEqual([25, 25, 25])
    expect(result.meta.coverage).toMatchObject({ returned_count: 3, examined_count: 3,
      has_more: false, predicate_exhausted: true, complete_for_request: true })
    expect(result.meta.continuation.token).toBeNull()
  })

  it('keeps all accumulated native rows reachable through the existing byte cursor', async () => {
    const current = pages(45_000)
    const input = { ...current.input, signal: new AbortController().signal }
    let result = await current.adapter.read(input)
    // Once the existing delivery window is full, further prefetch cannot deliver a row.
    expect(current.read).toHaveBeenCalledTimes(2)
    const body = JSON.parse(Buffer.from(result.meta.continuation.token!.split('.')[1], 'base64url').toString('utf8'))
    expect(body.p.nativePages).toBe(2)
    const records = [...result.records]
    while (result.meta.continuation.token) {
      result = await current.adapter.read({ ...input, signal: undefined, cursor: result.meta.continuation.token })
      records.push(...result.records)
    }
    expect(records.map(record => record.ref)).toEqual(ids.map(id => `email_message:${id}`))
    expect(new Set(records.map(record => record.ref)).size).toBe(3)
    expect(records.map(record => record.subject)).toEqual(ids.map((_, index) => `${index} ` + 'x'.repeat(45_000)))
  })

  it('retains a completed prefix at the existing deadline without losing its native tail', async () => {
    const current = pages()
    const empty = await current.adapter.read(current.input)
    current.hang()
    vi.useFakeTimers()
    let result: Awaited<ReturnType<EmailReadAdapter['read']>>
    try {
      const pending = runReadAdapterWithDeadline({ timeoutMs: 15_000, emptyResult: empty,
        read: signal => current.adapter.read({ ...current.input, signal }) })
      await vi.advanceTimersByTimeAsync(15_000)
      result = await pending
      expect(result.meta.read_outcome?.status).toBe('deadline')
      expect(result.meta.coverage.complete_for_request).toBe(false)
      expect(result.records.map(record => record.ref)).toEqual(ids.slice(0,2).map(id => `email_message:${id}`))
      expect(result.meta.continuation.token).toBeTruthy()
    } finally { vi.useRealTimers() }
    current.resume()
    const records = [...result!.records]
    while (result!.meta.continuation.token) {
      result = await current.adapter.read({ ...current.input, signal: new AbortController().signal,
        cursor: result!.meta.continuation.token })
      records.push(...result.records)
    }
    expect(records.map(record => record.ref)).toEqual(ids.map(id => `email_message:${id}`))
  })

  it('propagates revoked mailbox authority during the continued read', async () => {
    const current = pages()
    current.deny()
    await expect(current.adapter.read({ ...current.input, signal: new AbortController().signal }))
      .rejects.toMatchObject({ reason: 'source_unavailable', field: 'email_cursor' })
  })

  it('retains the first person page and discloses the remaining matches when the next revision changes', async () => {
    const current = pages()
    current.read.mockImplementationOnce(async () => senderRecencyResult({
      requested_count: 1, matched_total: 3, has_more: true, predicate_exhausted: false,
      negative_claims_allowed: false,
      continuation: { supported: true, cursor: { effective_at: LATEST, id: ids[0]! } },
    })).mockImplementationOnce(async () => { throw new ReadCursorStaleError('email_cursor', 'revision_changed', 'Source changed') })
    const result = await current.adapter.read({ ...current.input, signal: new AbortController().signal })
    expect(current.read).toHaveBeenCalledTimes(2)
    expect(result.records.map(record => record.ref)).toEqual(['email_message:fd6e6b73-3249-4686-be24-b5d165e3322b'])
    expect(result.meta.coverage.has_more).toBe(true)
    expect(result.meta.limitations).toContain('The next source page could not be read because the source changed while reading; more matching records exist.')
  })

  it('does not traverse a population for an authoritative latest-message fact', async () => {
    const current = pages()
    const result = await current.adapter.read({ ...current.input, answerContract: 'fact',
      signal: new AbortController().signal })
    expect(current.read).toHaveBeenCalledOnce()
    expect(result.meta.answerability.answerability).toBe('AUTHORITATIVE')
  })
})

describe('5.46 step5 complete compact person assessment',()=>{
 function compact(threads=2):EmailParticipantOpenThreadsResult {
  return {executed_shape:'email.participant_open_threads' as const,status:'success' as const,
   threads:Array.from({length:threads},(_,i)=>({ref:`email_message:${i}`,
    thread_ref:`email_thread:${i}`,subject:i===0?'HP-WMV':'subject '+i,effective_at:LATEST,
    from:{name:'Sender',email:'sender@example.invalid'},direction:'inbound' as const,snippet:'A short question',
    assessment:'not_assessed' as const,rank_group:4 as const})),
   unit:`${threads} threads from 323 examined messages`,reply_state:'no_reply_detected' as const,
   resolution:resolution('unambiguous'),mailbox_scope:scopedMailbox({inactive_mailbox_count:1}),stage_timings:{pool_wait_ms:0,resolution_ms:1,query_ms:2},
   limitations:['One provider mailbox is unavailable.'],coverage:{examined_count:323,source_total:323,source_total_basis:'exact' as const,
    without_reply_count:threads,stored_population_complete:true,has_more:false,predicate_exhausted:false,negative_claims_allowed:false,
    continuation:{supported:true,cursor:null}}}
 }
 const overview=()=>request({answerContract:'list',participants:[{name:'Erika',role:'any'}],question:'Was ist bei Erika offen?',count:25})
 it('returns the finished stored assessment without a 25-message page or provider-wide absence claim',async()=>{
  const read=vi.fn(async()=>compact());const {gateway:port,calls}=gateway({participantOpenThreads:read})
  const result=await new EmailReadAdapter(port,async()=> 'no_reply_threads').read(overview())
  expect(read).toHaveBeenCalledOnce();expect(calls).toEqual([])
  expect(result.records).toHaveLength(2);expect(result.records[0]).toMatchObject({subject:'HP-WMV',rank_group:4,values:[
   'email_thread:0',LATEST,0,0,0,'A short question',0,
   null,null,null,null,null,null,null,null]})
  expect(result.records[0]).not.toHaveProperty('effective_at_local')
  expect(result.meta.predicate_facts?.executed).toMatchObject({source_examined:323,source_total:323,
   stored_population_complete:true,without_reply_threads:2,provider_absence_proven:false})
  expect(result.meta.coverage.negative_claims_allowed).toBe(false)
  expect(result.meta.predicate_facts?.executed).toMatchObject({unit:'2 threads from 323 examined messages',reply_state:'no_reply_detected'})
  expect(result.meta.predicate_facts?.executed).toMatchObject({reply_state_filter:['no_reply_detected']})
  expect(result.meta.predicate_facts?.executed).toMatchObject({record_columns:[
   'thread_ref','effective_at','from_name','from_email','direction','snippet','assessment',
   'open_is_open','open_kind','open_has_deadline','open_urgent','open_needs_decision','open_reason','open_model','open_assessed_at']})
  expect(result.meta.predicate_facts?.executed).toMatchObject({record_dictionaries:{
   from_name:['Sender'],from_email:['sender@example.invalid'],direction:['inbound'],assessment:['not_assessed'],
   open_kind:[],open_reason:[],open_model:[]}})
  expect(result.meta.predicate_facts?.executed).toMatchObject({rank_group_legend:{
   0:'decision, urgent, or needs-decision',1:'deadline question/request or current 9.13 due date',2:'invitation with a future event or no recognizable event date within 30 days of the invitation message',
   3:'other explicitly open',4:'unknown or not assessed as open',5:'explicitly assessed as not open',
   6:'past invitation; not open, last group, never lead the answer'}})
  expect(result.meta.limitations[0]).toBe('Answer units: 2 threads from 323 examined messages. Explicitly state both numbers: threads without an observed reply and examined messages. Do not call threads mails.')
  expect(result.meta.limitations[1]).toBe('Answer from this list first: confirmed open threads newest first, then unknown threads, then not-open threads; rank_group describes assessment categories.')
  expect(result.meta.limitations).toContain('The snippet is a 120-character excerpt; each representative ref can be expanded with the existing email detail read for full source content.')
  expect(result.meta.limitations.join(' ')).toContain('323 of 323')
 })
 it('keeps 91 richly described thread representatives within the 64 KiB result budget',async()=>{
  const source=compact(91)
  source.threads=source.threads.map((thread,index)=>{const messageId=`00000000-0000-4000-8000-${String(index+1).padStart(12,'0')}`
   return {...thread,ref:`email_message:${messageId}`,thread_ref:`email_thread:${messageId}`,subject:`Question ${index+1} about next steps`,
   from:{name:'Sender Name',email:`sender${index}@example.invalid`},snippet:Array.from('Could you please confirm the monthly amount and let me know by the end of this week? '.repeat(2)).slice(0,120).join(''),
   assessment:'not_assessed' as const,rank_group:1,
   open_judgment:{is_open:true,kind:'question',has_deadline:true,urgent:false,needs_decision:false,
    reason:'question_without_observed_reply',model:'claude-3-5-haiku-20241022',assessed_at:'2026-11-05T12:00:00.000Z'}}})
  const {gateway:port}=gateway({participantOpenThreads:async()=>source})
  const result=await new EmailReadAdapter(port,async()=> 'no_reply_threads').read({...overview(),resultFits:()=>true})
  const projected={status:result.meta.coverage.complete_for_request&&
   result.meta.answerability.answerability==='AUTHORITATIVE'?'success':'partial',records:result.records,
   source_refs:result.meta.source_refs,limitations:result.meta.limitations,
   complete_for_request:result.meta.coverage.complete_for_request,returned_count:result.meta.coverage.returned_count,
   examined_count:result.meta.coverage.examined_count,
   omitted_count:Math.max(0,result.meta.coverage.examined_count-result.meta.coverage.returned_count),
   has_more:result.meta.coverage.has_more,negative_claims_allowed:result.meta.coverage.negative_claims_allowed,
   effective_query_terms:[],dropped_query_terms:[],order_by:result.meta.query_shape,
   candidate_pool_limit:result.meta.coverage.returned_count,provider_sort_expression:result.meta.query_shape,
   source_mode:'live',read_adapter_meta:result.meta}
  const bytes=Buffer.byteLength(JSON.stringify({result:{...projected,local_time_zone:'Europe/Vienna'},
   tool_broker_session_id:'123e4567-e89b-42d3-a456-426614174000'}),'utf8')
  expect(result.records).toHaveLength(91)
  expect(result.meta.coverage.has_more).toBe(false)
  expect(bytes).toBeLessThanOrEqual(65_536)
  const columns=result.meta.predicate_facts?.executed?.record_columns as string[]
  const dictionaries=result.meta.predicate_facts?.executed?.record_dictionaries as Record<string,unknown[]>
  const row=result.records[0]!
  const value=(column:string)=>row.values[columns.indexOf(column)]
  expect(dictionaries.from_name[value('from_name') as number]).toBe('Sender Name')
  expect(dictionaries.from_email[value('from_email') as number]).toBe('sender0@example.invalid')
  expect(dictionaries.open_kind[value('open_kind') as number]).toBe('question')
  expect(dictionaries.open_reason[value('open_reason') as number]).toBe('question_without_observed_reply')
  expect(dictionaries.open_model[value('open_model') as number]).toBe('claude-3-5-haiku-20241022')
  expect(dictionaries.assessment[value('assessment') as number]).toBe('not_assessed')
  expect(value('open_assessed_at')).toBe('2026-11-05T12:00:00.000Z')
  expect(value('snippet')).toHaveLength(120)
  expect(row.rank_group).toBe(1)
  expect(columns).not.toContain('rank_group')
 })
 it('preserves a current 9.13 assessment including its due date in the compact dictionary',async()=>{
  const source=compact();source.threads[0]={...source.threads[0]!,assessment:{important:false,urgent:false,
   needs_decision:true,reason:'question',due_at:'2026-11-12T09:00:00.000Z'},rank_group:1}
  const {gateway:port}=gateway({participantOpenThreads:async()=>source})
  const result=await new EmailReadAdapter(port,async()=> 'no_reply_threads').read(overview())
  const columns=result.meta.predicate_facts?.executed?.record_columns as string[]
  const dictionaries=result.meta.predicate_facts?.executed?.record_dictionaries as Record<string,unknown[]>
  const assessmentIndex=result.records[0]?.values?.[columns.indexOf('assessment')] as number
  expect(dictionaries.assessment[assessmentIndex]).toEqual({important:false,urgent:false,needs_decision:true,
   reason:'question',due_at:'2026-11-12T09:00:00.000Z'})
 })
 it('rejects a compact native cursor when its original question is explicitly changed',async()=>{
  const source=compact();source.coverage={...source.coverage,stored_population_complete:false,has_more:true,
   continuation:{supported:true,cursor:{effective_at:LATEST,id:'11111111-1111-4111-8111-111111111111'}}}
  const read=vi.fn(async()=>source);const {gateway:port}=gateway({participantOpenThreads:read})
  const adapter=new EmailReadAdapter(port,async()=> 'no_reply_threads');const first=await adapter.read(overview())
  expect(first.meta.continuation.token).toBeTruthy()
  await expect(adapter.read({...overview(),question:'Welche Mails sind schon beantwortet?',cursor:first.meta.continuation.token!}))
   .rejects.toMatchObject({reason:'query_mismatch'})
  expect(read).toHaveBeenCalledOnce()
 })
 it.each(['messages','unknown'] as const)('preserves the ordinary sender list for %s purpose',async purpose=>{
  const compactRead=vi.fn(async()=>compact());const {gateway:port,calls}=gateway({participantOpenThreads:compactRead})
  const result=await new EmailReadAdapter(port,async()=>purpose).read({...overview(),participants:[{name:'Erika',role:'sender'}]})
  expect(compactRead).not.toHaveBeenCalled();expect(calls).toEqual(['senderRecency'])
  if(purpose==='unknown')expect(result.meta.limitations.join(' ')).toContain('not a completed unanswered-thread assessment')
 })
 it('pins the compact projection through byte continuation without rejudging or losing threads',async()=>{
  const source=compact(20);source.threads.forEach(t=>t.subject+='x'.repeat(600))
  const judge=vi.fn(async()=> 'no_reply_threads' as const);const {gateway:port}=gateway({participantOpenThreads:async()=>source})
  const adapter=new EmailReadAdapter(port,judge);const input={...overview(),resultFits:(r:unknown)=>Buffer.byteLength(JSON.stringify(r))<=9000}
  let result=await adapter.read(input);const records=[...result.records];let windows=1
  expect(result.meta.continuation.token).toBeTruthy()
  while(result.meta.continuation.token){expect(windows++).toBeLessThan(30)
   result=await adapter.read({...input,cursor:result.meta.continuation.token});records.push(...result.records)}
  expect(judge).toHaveBeenCalledOnce();expect(records.map(r=>r.ref)).toEqual(source.threads.map(r=>r.ref))
  expect(new Set(records.map(r=>r.ref)).size).toBe(20)
 })
})


it.each(['messages','unknown'] as const)('5.46 step5 preserves an existing raw byte cursor instead of reinterpreting its question (%s)',async purpose=>{
 const raw=senderRecencyResult({requested_count:20,matched_total:20,has_more:false,predicate_exhausted:true})
 raw.messages=Array.from({length:20},(_,i)=>({...raw.messages[0]!,ref:`email_message:raw-${i}`,message_id:`raw-${i}`,subject:'x'.repeat(600)}))
 const {gateway:port}=gateway({senderRecency:async()=>raw,participantOpenThreads:vi.fn()})
 const input=request({answerContract:'list',participants:[{name:'Erika',role:'sender'}],question:'Was ist bei Erika offen?',
  resultFits:r=>Buffer.byteLength(JSON.stringify(r))<=10000})
 const first=await new EmailReadAdapter(port,async()=> purpose).read(input)
 expect(first.meta.continuation.token).toBeTruthy()
 const judge=vi.fn(async()=> 'no_reply_threads' as const)
 const second=await new EmailReadAdapter(port,judge).read({...input,cursor:first.meta.continuation.token!})
 expect(judge).not.toHaveBeenCalled();expect(second.meta.query_shape).toBe('email.sender_recency')
 expect(second.records[0]!.ref).not.toBe(first.records[0]!.ref)
 // An unclear question is said on every page. Said only on the first, it made the next page count as changed.
 for(const page of [first,second])expect(page.meta.limitations.some(note=>note.startsWith('The question projection could not be assessed'))).toBe(purpose==='unknown')
})

describe('5.46 list text-search coverage', () => {
  it('advances authenticated native pages without slicing twice and rejects an old population revision', async () => {
    const all = [1, 2, 3].map(index => ({ ref: `email_message:77777777-0000-4000-8000-${String(index).padStart(12, '0')}`,
      subject: 'TEST 5.46 product', relevance: { word_match: true } }))
    let revision = 'a'.repeat(64)
    const questionRanking = vi.fn(async (input: { page?: { offset: number; size: number } }) => {
      const page = input.page!
      return { records: all.slice(page.offset, page.offset + page.size), readable: true,
        resolution: null, fallback: false, revision, stage_timings: {}, limitations: [],
        text_search: { examined_count: 42, matched_count: 3, page_offset: page.offset, import_window: [] } }
    })
    const { gateway: port } = gateway({ questionRanking })
    const adapter = new EmailReadAdapter(port)
    const input = request({ answerContract: 'list', readMode: 'list', participants: [], topicTerms: ['product'], count: 2 })
    const first = await adapter.read(input)
    expect(first.records.map(record => record.ref)).toEqual(all.slice(0, 2).map(record => record.ref))
    expect(first.meta.coverage).toMatchObject({ has_more: true, returned_count: 2 })
    const cursor = first.meta.continuation.token!
    expect(cursor).toBeTruthy()
    const second = await adapter.read({ ...input, cursor })
    expect(second.records.map(record => record.ref)).toEqual([all[2].ref])
    expect(second.meta.coverage).toMatchObject({ has_more: false, returned_count: 1 })
    expect(second.meta.continuation.token).toBeNull()
    expect(questionRanking.mock.calls.map(([value]) => value.page)).toEqual([{ offset: 0, size: 2 }, { offset: 2, size: 2 }])
    revision = 'b'.repeat(64)
    await expect(adapter.read({ ...input, cursor })).rejects.toMatchObject({ code: 'stale_cursor', reason: 'revision_changed' })
  })

  describe('F203: the mailbox changes between page 1 and page 2', () => {
    const mail = (index: number, size = 0) => ({ ref: `email_message:77777777-0000-4000-8000-${String(index).padStart(12, '0')}`,
      subject: 'x'.repeat(size) || 'TEST F203', relevance: { word_match: true } })
    const refs = (result: { records: Array<Record<string, unknown>> }) => result.records.map(record => Number(String(record.ref).slice(-12)))
    /** The gateway of the real search: same order rule, same count, a revision over the whole population. */
    function search(size = 0) {
      const state = { mails: [1, 2, 3, 4].map(index => mail(index, size)), imported: 42 }
      const questionRanking = vi.fn(async ({ page }: { page?: { offset: number; size: number; resume?: { revision?: string; delivered: ReadonlySet<string> } } }) => {
        const revision = createHash('sha256').update(JSON.stringify(state.mails)).digest('hex')
        const resumed = page!.resume && page!.resume.revision !== revision ? resumeMailOrder(state.mails, row => row, page!.resume.delivered, revision) : undefined
        const offset = resumed?.shown ?? page!.offset
        return { records: (resumed?.items ?? state.mails).slice(offset, offset + page!.size), readable: true, resolution: null, fallback: false, revision,
          ...(resumed ? { resumed } : {}), stage_timings: {}, limitations: [`${state.mails.length} of ${state.imported}`],
          text_search: { examined_count: state.imported, matched_count: state.mails.length, page_offset: offset, import_window: [] } }
      })
      const adapter = new EmailReadAdapter(gateway({ questionRanking }).gateway)
      return { state, adapter, questionRanking }
    }
    const input = request({ answerContract: 'list', readMode: 'list', participants: [], topicTerms: ['product'], count: 2 })
    const delivered = (...pages: Array<{ records: Array<Record<string, unknown>> }>) => new Set(pages.flatMap(page => page.records.map(deliveredMailKey)))

    it('gives the mails not shown yet, the new one first, and counts on', async () => {
      const { state, adapter } = search()
      const first = await adapter.read(input)
      expect(refs(first)).toEqual([1, 2])
      state.mails.unshift(mail(9))
      const second = await adapter.read({ ...input, cursor: first.meta.continuation.token!, deliveredMail: delivered(first) })
      expect(refs(second)).toEqual([9, 3])
      expect(second.meta.coverage).toMatchObject({ shown_before: 2, returned_count: 2, examined_count: 3, has_more: true })
      expect(second.meta.limitations.join(' ')).toContain('1 matching mail ranks before mails already shown')
      const third = await adapter.read({ ...input, cursor: second.meta.continuation.token!, deliveredMail: delivered(first, second) })
      expect(refs(third)).toEqual([4])
      expect(third.meta.coverage).toMatchObject({ shown_before: 4, examined_count: 1, has_more: false, negative_claims_allowed: false })
      expect(third.meta.limitations.join(' ')).not.toContain('since the earlier page')
      // Without the server's own record the position of the changed order leads nowhere.
      await expect(adapter.read({ ...input, cursor: second.meta.continuation.token! })).rejects.toMatchObject({ reason: 'revision_changed' })
    })

    it('reads a mail that is cut in parts on a later page to its end, and only while it is the same mail', async () => {
      const wide = { ...input, count: 4 }
      for (const arrived of [false, true]) {
        const { state, adapter } = search()
        state.mails = [mail(1), mail(2), mail(3, 150_000), mail(4)]
        const first = await adapter.read(wide)
        expect(refs(first)).toEqual([1, 2])
        if (arrived) state.mails.push(mail(9))
        const deliveredMail = delivered(first), parts: string[] = []
        let cursor = first.meta.continuation.token!, end = 0, total = 1
        while (end < total) {
          const page = await adapter.read({ ...wide, cursor, deliveredMail })
          const part = page.records[0]!.content_fragment as { offset: number; end: number; total: number; text: string }
          expect(part.offset).toBe(end)
          parts.push(part.text)
          ;({ end, total } = part)
          if (end < total) cursor = page.meta.continuation.token!
        }
        expect(parts.length).toBeGreaterThan(1)
        expect(refs(JSON.parse(parts.join('')))).toEqual(arrived ? [3, 4, 9] : [3, 4])
        state.mails[2] = mail(3, 150_001)
        await expect(adapter.read({ ...wide, cursor, deliveredMail })).rejects.toMatchObject({ reason: 'revision_changed' })
      }
    })

    it('ends with an empty last page when the rest is gone, and says what disappeared', async () => {
      const { state, adapter } = search()
      const first = await adapter.read(input)
      state.mails = [mail(1)]
      const second = await adapter.read({ ...input, cursor: first.meta.continuation.token!, deliveredMail: delivered(first) })
      expect(second.records).toEqual([])
      expect(second.meta.coverage).toMatchObject({ shown_before: 1, has_more: false })
      expect(second.meta.limitations.join(' ')).toContain('1 mail shown earlier no longer matches or can no longer be read.')
    })

    it('continues a page that was cut for its size although only the count of imported mails changed', async () => {
      const { state, adapter, questionRanking } = search(24_000)
      const wide = { ...input, count: 4 }
      const first = await adapter.read(wide)
      expect(refs(first)).toEqual([1, 2])
      state.imported++
      await expect(adapter.read({ ...wide, cursor: first.meta.continuation.token! })).rejects.toMatchObject({ reason: 'revision_changed' })
      questionRanking.mockClear()
      const second = await adapter.read({ ...wide, cursor: first.meta.continuation.token!, deliveredMail: delivered(first) })
      expect(refs(second)).toEqual([3, 4])
      expect(second.meta.coverage).toMatchObject({ shown_before: 2, has_more: false })
      expect(questionRanking).toHaveBeenCalledTimes(1)
    })
  })

  it.each([true, false])('keeps imported absence separate from an unreadable mailbox (readable=%s)', async readable => {
    const textSearch = { examined_count: 42, matched_count: 0, import_window: [{ source_account_id: 'owner-mailbox',
      provider: 'imap', from: '2026-04-26T00:00:00.000Z', to: '2026-11-07T00:00:00.000Z', count: 42 }] }
    const questionRanking = vi.fn(async () => ({ records: [], readable, resolution: null,
      fallback: !readable, revision: 'a'.repeat(64), stage_timings: {}, limitations: [],
      ...(readable ? { text_search: textSearch } : {}),
    }))
    const { gateway: port, calls } = gateway({ questionRanking })
    const result = await new EmailReadAdapter(port).read(request({ answerContract: 'list',
      readMode: 'list', participants: [], topicTerms: ['missing-product'] }))
    expect(questionRanking).toHaveBeenCalledOnce()
    expect(questionRanking).toHaveBeenCalledWith(expect.objectContaining({ tenantId: TENANT,
      userId: USER, queryTerms: ['missing-product'] }))
    expect(calls).toEqual([])
    expect(result.records).toEqual([])
    expect(result.meta.coverage).toMatchObject({ complete_for_request: readable,
      predicate_exhausted: readable, negative_claims_allowed: false, has_more: false,
      examined_count: readable ? 42 : 0 })
    expect(result.meta.answerability).toMatchObject({
      executed_shape: readable ? 'email.text_search' : 'email.ranked_search',
      answerability: readable ? 'AUTHORITATIVE' : 'INSUFFICIENT',
    })
    if (readable) expect(result.meta.predicate_facts?.executed?.text_search).toEqual(textSearch)
  })
})
