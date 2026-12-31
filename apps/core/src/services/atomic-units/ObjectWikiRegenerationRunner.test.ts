import { describe, expect, it, vi } from 'vitest'

import type { ObjectWikiPage } from '@sara/contracts'

import { ObjectWikiPersistenceError } from '../semantic-memory/wiki/ObjectWikiProjectionPersistence'
import { ObjectWikiGenerationPreservedError } from '../semantic-memory/wiki/ObjectWikiGenerationRun'
import { ObjectWikiSourceWithdrawnError } from '../semantic-memory/wiki/ObjectWikiProjectionGenerator'
import { ObjectWikiRegenerationRunner } from './ObjectWikiRegenerationRunner'
import {
  OBJECT_WIKI_REGENERATION_JOB_SCHEMA,
  OBJECT_WIKI_REGENERATION_JOB_VERSION,
  OBJECT_WIKI_REGENERATION_LANE,
  OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
  type ObjectWikiRegenerationJobMetadata,
} from '../semantic-memory/wiki/ObjectWikiRegenerationQueue'

const TENANT_ID = '11111111-1111-4111-8111-111111111111'
const OBJECT_REF_ID = '22222222-2222-4222-8222-222222222222'
const OBJECT_ID = '33333333-3333-4333-8333-333333333333'
const USER_ID = '44444444-4444-4444-8444-444444444444'
const PREPARED_JOB_ID = '55555555-5555-4555-8555-555555555555'
const WORKER_ID = 'heartbeat-worker-1'

const REQUESTED_FINGERPRINT = 'a'.repeat(64)
const MOVED_FINGERPRINT = 'b'.repeat(64)

const CLAIM = {
  tenantId: TENANT_ID,
  preparedJobId: PREPARED_JOB_ID,
  workerId: WORKER_ID,
  leaseGeneration: 3,
}

function metadata(
  overrides: Partial<ObjectWikiRegenerationJobMetadata> = {}
): ObjectWikiRegenerationJobMetadata {
  return {
    schema: OBJECT_WIKI_REGENERATION_JOB_SCHEMA,
    object_ref_id: OBJECT_REF_ID,
    object_type: 'contact',
    object_id: OBJECT_ID,
    language: 'de',
    requested_by_user_id: USER_ID,
    requested_fingerprint: REQUESTED_FINGERPRINT,
    origin: 'read',
    enqueued_at: '2026-09-05T10:00:00.000Z',
    ...overrides,
  }
}

/**
 * Kysely double shaped like the claimed-row read: every builder method returns the builder and the
 * terminal call answers one row. It records nothing about SQL - the lease fence is asserted through
 * the ledger calls, not through the query text.
 */
function db(row: Record<string, unknown>) {
  const builder: Record<string, unknown> = {}
  builder.select = vi.fn(() => builder)
  builder.where = vi.fn(() => builder)
  builder.executeTakeFirstOrThrow = vi.fn(async () => row)
  return { selectFrom: vi.fn(() => builder) } as never
}

function jobRow(payload: unknown, overrides: Record<string, unknown> = {}) {
  return {
    lane: OBJECT_WIKI_REGENERATION_LANE,
    job_version: OBJECT_WIKI_REGENERATION_JOB_VERSION,
    // The constant the queue writes, not a literal of this file's own: a fixture that spells the
    // column itself is how the two sides shipped disagreeing.
    source_job_table: OBJECT_WIKI_REGENERATION_SOURCE_JOB_TABLE,
    source_job_id: `${OBJECT_REF_ID}:de`,
    metrics_json: { object_wiki_regeneration: payload },
    ...overrides,
  }
}

function page(generation: Partial<ObjectWikiPage['generation']> = {}): ObjectWikiPage {
  return {
    generation: {
      state: 'current',
      in_progress: false,
      reason: null,
      generated_at: '2026-09-05T10:05:00.000Z',
      fingerprint: REQUESTED_FINGERPRINT,
      prompt_version: 'object-wiki.v1',
      renderer_version: 'object-wiki-renderer.v1',
      model: { provider: 'anthropic', name: 'claude-sonnet' },
      llm_items_accepted: 12,
      llm_items_dropped: {},
      deterministic_items: 3,
      regeneration: {
        status: 'none',
        units_newer_than_page: 0,
        queued_at: null,
        started_at: null,
        last_error_at: null,
        last_error_reason: null,
      },
      ...generation,
    },
  } as unknown as ObjectWikiPage
}

function ledger() {
  return {
    complete: vi.fn().mockResolvedValue(true),
    fail: vi.fn().mockResolvedValue('failed'),
    extendLease: vi.fn().mockResolvedValue(new Date('2026-09-05T10:20:00.000Z')),
  }
}

function queue() {
  return {
    enqueue: vi.fn().mockResolvedValue({
      status: 'queued',
      queued_at: '2026-09-05T10:06:00.000Z',
      started_at: null,
      last_error_at: null,
      last_error_reason: null,
    }),
    peek: vi.fn(),
  }
}

describe('ObjectWikiRegenerationRunner', () => {
  it('uses the stable prepared job id as the manual assessment revision', async () => {
    const wiki = { regenerate: vi.fn().mockResolvedValue(page()) }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata({ origin: 'manual', requested_fingerprint: null }))),
      ledger: ledger(),
      wiki,
      queue: queue(),
    })

    await runner.executeClaimed(CLAIM)

    expect(wiki.regenerate).toHaveBeenCalledWith(
      expect.objectContaining({ tenantId: TENANT_ID, objectId: OBJECT_ID, language: 'de' }),
      { assessmentRevision: PREPARED_JOB_ID, assessmentGeneration: CLAIM.leaseGeneration }
    )
  })

  it('completes a current page under the claim fence and records what it produced', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(page()) }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: que,
    })

    const result = await runner.executeClaimed(CLAIM)

    // The AI-usage actor is the user the enqueuing read recorded, never the worker.
    expect(wiki.regenerate).toHaveBeenCalledWith(
      {
        tenantId: TENANT_ID,
        userId: USER_ID,
        objectType: 'contact',
        objectId: OBJECT_ID,
        language: 'de',
      },
      { assessmentRevision: PREPARED_JOB_ID, assessmentGeneration: CLAIM.leaseGeneration }
    )
    expect(led.complete).toHaveBeenCalledWith(
      expect.objectContaining({
        ...CLAIM,
        metrics: expect.objectContaining({
          outcome: 'regenerated',
          produced_fingerprint: REQUESTED_FINGERPRINT,
          model: { provider: 'anthropic', name: 'claude-sonnet' },
          followup_requested: false,
        }),
      })
    )
    expect(led.fail).not.toHaveBeenCalled()
    expect(que.enqueue).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      preparedJobId: PREPARED_JOB_ID,
      lane: OBJECT_WIKI_REGENERATION_LANE,
      completed: true,
      nextPreparedJobId: null,
    })
    expect(result.metrics.elapsed_ms).toBeTypeOf('number')
  })

  it('fails a deterministic fallback and carries the generator reason into the error', async () => {
    const led = ledger()
    const wiki = {
      regenerate: vi
        .fn()
        .mockResolvedValue(page({ state: 'deterministic', reason: 'GENERATION_REJECTED' })),
    }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: que,
    })

    const result = await runner.executeClaimed(CLAIM)

    // Failing, not completing: a completed job would leave the page stale with nothing saying so.
    expect(led.complete).not.toHaveBeenCalled()
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        ...CLAIM,
        error: {
          code: 'OBJECT_WIKI_REGENERATION_GENERATION_REJECTED',
          message: expect.stringContaining('GENERATION_REJECTED'),
        },
      })
    )
    expect(que.enqueue).not.toHaveBeenCalled()
    expect(result).toMatchObject({
      completed: false,
      metrics: expect.objectContaining({
        outcome: 'not_current',
        state: 'deterministic',
        reason: 'GENERATION_REJECTED',
      }),
    })
  })

  it('re-enqueues exactly one follow-up when the units moved under the generation', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(page({ fingerprint: MOVED_FINGERPRINT })) }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: que,
    })

    const result = await runner.executeClaimed(CLAIM)

    expect(que.enqueue).toHaveBeenCalledTimes(1)
    // Strictly after `complete`: the queue refuses a second row while one is active, so a follow-up
    // enqueued while this job still counted as `running` would be coalesced into this very job.
    expect(led.complete.mock.invocationCallOrder[0]).toBeLessThan(
      que.enqueue.mock.invocationCallOrder[0]
    )
    expect(que.enqueue).toHaveBeenCalledWith({
      tenantId: TENANT_ID,
      objectRefId: OBJECT_REF_ID,
      objectType: 'contact',
      objectId: OBJECT_ID,
      language: 'de',
      userId: USER_ID,
      fingerprint: MOVED_FINGERPRINT,
      origin: 'followup',
    })
    expect(result.metrics).toMatchObject({ followup_requested: true, followup_enqueued: true })
    expect(led.complete).toHaveBeenCalledTimes(1)
  })

  it('never re-enqueues from a follow-up job, however far the fingerprint moved', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(page({ fingerprint: MOVED_FINGERPRINT })) }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata({ origin: 'followup' }))),
      ledger: led,
      wiki,
      queue: que,
    })

    const result = await runner.executeClaimed(CLAIM)

    // "Re-enqueues once" is a guard, not a retry loop: the second generation is where it stops.
    expect(que.enqueue).not.toHaveBeenCalled()
    expect(result.metrics).toMatchObject({ followup_requested: false, followup_enqueued: false })
    expect(led.complete).toHaveBeenCalledTimes(1)
  })

  it('never re-enqueues for a job that carried no fingerprint to compare against', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(page({ fingerprint: MOVED_FINGERPRINT })) }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata({ origin: 'item_action', requested_fingerprint: null }))),
      ledger: led,
      wiki,
      queue: que,
    })

    await runner.executeClaimed(CLAIM)

    // A null request fingerprint means "the caller had none", not "the units were at X".
    expect(que.enqueue).not.toHaveBeenCalled()
  })

  it('refuses a payload whose schema discriminator is wrong and fails the job', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn() }
    const que = queue()
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow({ ...metadata(), schema: 'sara.object-wiki-regeneration-job.v2' })),
      ledger: led,
      wiki,
      queue: que,
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow(
      'OBJECT_WIKI_REGENERATION_JOB_METADATA_INVALID'
    )
    // No provider call on an unreadable payload, and the row does not sit `running` until the lease
    // expires - it fails now, so the page reports the failure.
    expect(wiki.regenerate).not.toHaveBeenCalled()
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({ code: 'OBJECT_WIKI_REGENERATION_EXECUTION_FAILED' }),
      })
    )
    expect(led.complete).not.toHaveBeenCalled()
  })

  it('refuses a job whose source table is not the one the queue writes', async () => {
    // The negative half of the seam: a row under this lane that names a foreign source is not a
    // wiki job, and it fails BEFORE the provider call with the same reason the classifier settles
    // permanently (`unsupported`, attempt 1 of 3) - the row must never buy three generations.
    const led = ledger()
    const wiki = { regenerate: vi.fn() }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata(), { source_job_table: 'email_message' })),
      ledger: led,
      wiki,
      queue: queue(),
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow(
      'UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB'
    )
    expect(wiki.regenerate).not.toHaveBeenCalled()
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        error: expect.objectContaining({
          code: 'OBJECT_WIKI_REGENERATION_EXECUTION_FAILED',
          message: 'UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB',
        }),
      })
    )
    expect(led.complete).not.toHaveBeenCalled()
  })

  it('refuses a job version this runner does not implement', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn() }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata(), { job_version: 'object-wiki-regeneration.v2' })),
      ledger: led,
      wiki,
      queue: queue(),
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow(
      'UNSUPPORTED_OBJECT_WIKI_REGENERATION_JOB'
    )
    expect(wiki.regenerate).not.toHaveBeenCalled()
  })

  it('settles a rejected replacement with its exact feedback and without completing the job', async () => {
    const led = ledger()
    const feedback = { reason: 'NARRATIVE_GROUP_BUDGET_EXCEEDED',
      detail: 'Contact detailed items selected 61 distinct assertion groups; maximum is 60.' }
    const failure = new ObjectWikiGenerationPreservedError(feedback, true)
    const wiki = { regenerate: vi.fn().mockRejectedValue(failure) }
    const runner = new ObjectWikiRegenerationRunner({ db: db(jobRow(metadata())),
      ledger: led, wiki, queue: queue() })
    await expect(runner.executeClaimed(CLAIM)).rejects.toBe(failure)
    expect(led.fail).toHaveBeenCalledWith(expect.objectContaining({
      ...CLAIM, retryAt: null,
      error: { code: failure.code, message: failure.message, validator_feedback: feedback },
    }))
    expect(led.complete).not.toHaveBeenCalled()
  })

  it('does not repeat a page whose source was withdrawn while the model was failing', async () => {
    const led = ledger(), failure = new ObjectWikiSourceWithdrawnError()
    const runner = new ObjectWikiRegenerationRunner({ db: db(jobRow(metadata())), ledger: led,
      wiki: { regenerate: vi.fn().mockRejectedValue(failure) }, queue: queue() })
    await expect(runner.executeClaimed(CLAIM)).rejects.toBe(failure)
    expect(led.fail).toHaveBeenCalledWith(expect.objectContaining({ retryAt: null,
      error: { code: 'OBJECT_WIKI_REGENERATION_SOURCE_WITHDRAWN', message: failure.message } }))
  })

  it('settles a page that is too large to store permanently, with the size on the failure', async () => {
    // Measured 2026-09-06: the provider call succeeded (44 s, output validated)
    // and `object_projection_bounds_check` rejected the commit. Retrying buys the same rejection
    // three more times, and until the ladder runs out the page reports `queued` - a rewrite that
    // is coming - instead of `failed`. `retryAt: null` is what makes the page tell the truth.
    const led = ledger()
    const wiki = {
      regenerate: vi.fn().mockRejectedValue(
        new ObjectWikiPersistenceError('WIKI_PROJECTION_TOO_LARGE', {
          bytes: 271_432,
          bound: 262_144,
        })
      ),
    }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: queue(),
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow('WIKI_PROJECTION_TOO_LARGE')
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        ...CLAIM,
        retryAt: null,
        error: {
          code: 'OBJECT_WIKI_REGENERATION_WIKI_PROJECTION_TOO_LARGE',
          message: 'WIKI_PROJECTION_TOO_LARGE: 271432 B exceeds the 262144 B bound',
          bytes: 271_432,
          bound: 262_144,
        },
      })
    )
    expect(led.complete).not.toHaveBeenCalled()
  })

  it('fails the job when the generation throws, and lets the error reach the executor', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockRejectedValue(new Error('PROVIDER_5XX')) }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: queue(),
    })

    await expect(runner.executeClaimed(CLAIM)).rejects.toThrow('PROVIDER_5XX')
    expect(led.fail).toHaveBeenCalledWith(
      expect.objectContaining({
        ...CLAIM,
        error: {
          code: 'OBJECT_WIKI_REGENERATION_EXECUTION_FAILED',
          message: 'PROVIDER_5XX',
        },
      })
    )
  })

  it('renews the claim lease before the generation, which outlives the heartbeat lease', async () => {
    const led = ledger()
    const wiki = { regenerate: vi.fn().mockResolvedValue(page()) }
    const runner = new ObjectWikiRegenerationRunner({
      db: db(jobRow(metadata())),
      ledger: led,
      wiki,
      queue: queue(),
    })

    await runner.executeClaimed(CLAIM)

    // A 103-162 s generation under a 120 s default lease would otherwise lose its fence mid-run and
    // have `complete` rejected while a second worker started the same page again.
    expect(led.extendLease).toHaveBeenCalledWith(
      expect.objectContaining({ ...CLAIM, leaseSeconds: expect.any(Number) })
    )
  })
})
