import { readProjectionLineagePage } from '../../db/repositories/atomicUnitProjectionLineage'
import { createObjectWikiSourceAccess } from '../semantic-memory/wiki/ObjectWikiReaderSources'
import { atomicSubjectHasUnits, atomicSubjectLastObservedAt } from '../../db/repositories/atomicUnitSubjectSelectors'
import { TenantAccessService } from '../TenantAccessService'
import type { ObjectWikiObjectType, ObjectWikiPage } from '@sara/contracts'
import OpenAI from 'openai'
import { sql, type Kysely } from 'kysely'

import { getProviderModelCapability } from '../../ai-runtime/capabilities/modelRegistry'
import { renderSharedSaraVoicePrefix } from '../../ai-employees/canonical/sharedVoice'
import { renderOwnerSystemPromptPrefix } from '../../ai-employees/canonical/sources/chat/prompt'
import { AI_WORKLOAD_CATALOG, PersistentAIWorkloadResolver } from '../../ai-runtime/workloads'
import { findAIBudgetExceededError, unwrapAIBudgetExceededError } from '../../ai-runtime/usage/budget'
import { ProviderAttemptAccounting } from '../../ai-runtime/usage/ProviderAttemptAccounting'
import { getDatabase, type Database } from '../../config/database'
import { connectorContactAiVisibilityPredicate } from '../../connectors/ConnectorSourceAuthorization'
import { KyselyAtomicContextRepository } from './AtomicContextService'
import {
  SemanticSourceAdmissionService,
  type SemanticSourceAdmissionReadResult,
} from '../semantic-memory/admission/SemanticSourceAdmissionService'
import { createKyselySemanticSourceAdmissionReadRepository } from '../semantic-memory/admission/KyselySemanticSourceAdmissionReadRepository'
import { createProtectedProviderFetch } from '../TenantProviderTransport'
import { KyselyObjectWikiRevisionHistoryStore } from '../semantic-memory/wiki/KyselyObjectWikiRevisionHistoryStore'
import { KyselyObjectWikiRevisionPersistence } from '../semantic-memory/wiki/KyselyObjectWikiRevisionPersistence'
import { SemanticWikiRevisionPayloadAdapter } from '../semantic-memory/security/SemanticWikiRevisionPayloadAdapter'
import { ObjectWikiItemActionService } from '../semantic-memory/wiki/ObjectWikiItemActionService'
import {
  OBJECT_WIKI_WORKLOAD_KEY,
  type ObjectWikiSubject,
  type ObjectWikiCachedSourceAdmission,
  type ObjectWikiSourceAdmissionCertification,
  type ObjectWikiSourceAdmissionManifest,
} from '../semantic-memory/wiki/ObjectWikiProjectionContracts'
import {
  ObjectWikiProjectionGenerator,
  ObjectWikiSourceWithdrawnError,
  type ObjectWikiModelCompletion,
  type ObjectWikiModelPort,
} from '../semantic-memory/wiki/ObjectWikiProjectionGenerator'
import {
  OBJECT_WIKI_SEMANTIC_REVIEW_RULES,
  ObjectWikiSemanticReviewer,
} from '../semantic-memory/wiki/ObjectWikiSemanticReview'
import {
  KyselyWikiEvidenceSourceStore,
  WikiEvidencePeekReader,
} from '../semantic-memory/wiki/evidence-peek/WikiEvidencePeekReader'
import { KyselyObjectWikiRegenerationQueue } from './KyselyObjectWikiRegenerationQueue'
import { KyselyObjectWikiStalenessProbe } from './KyselyObjectWikiStalenessProbe'
import { resolveObjectWikiGenerationParams } from './objectWikiGenerationParams'
import { ObjectWikiRegenerationRunner } from './ObjectWikiRegenerationRunner'
import { KyselyObjectWikiProjectionPersistence } from '../semantic-memory/wiki/ObjectWikiProjectionPersistence'
import {
  NO_PARTICIPANT_THREADS,
  ObjectWikiProjectionService,
  type ObjectWikiParticipantThreadResolver,
  type ObjectWikiParticipantThreads,
  type ObjectWikiReadInput,
  type ObjectWikiSubjectAddressResolver,
  type ObjectWikiSubjectResolver,
} from '../semantic-memory/wiki/ObjectWikiProjectionService'
import { KyselyObjectWikiSourceCitationResolver } from '../semantic-memory/wiki/ObjectWikiSourceCitationResolver'
import type { ObjectWikiVirtualUnitProvider } from '../semantic-memory/wiki/ObjectWikiVirtualUnits'
import { ATOMIC_LABEL_REGISTRY_VERSION } from './AtomicLabelRegistry'
import {
  INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY,
  InitiativeWikiVirtualUnitProvider,
  KyselyInitiativeCanonicalSnapshotReader,
} from './InitiativeWikiVirtualUnitProvider'
import { createAtomicUnitGovernedActionCoordinator } from './AtomicUnitGovernedActionFactory'
import { readAtomicUnitGovernedFence } from './AtomicUnitGovernedSemanticAdapter'
import { AtomicUnitProjectionPayloadAdapter } from './AtomicUnitProjectionPayloadAdapter'
import type { AtomicUnitProjectionDatabase } from './AtomicUnitProjectionSelectionStore'
import { KyselyAtomicUnitProjectionPersistence } from './AtomicUnitProjectionStore'
import { PreparedWorkLedgerService } from '../prepared-work/PreparedWorkLedgerService'
import { getAtomicUnitProductionRuntime } from './AtomicUnitProductionRuntime'
import { getPromptService } from '../PromptService'

/**
 * Composition root of the object wiki. Everything the `semantic-memory` modules may not import
 * (the AI runtime, the provider transport, the production Atomic Unit runtime) is wired here and
 * injected as ports; the wiki service itself stays inside the F0 architecture fence.
 */
/**
 * Calibrated live 2026-09-02 with the output budget (an internal task pattern): the
 * owner's 32-unit page completed in 163.9s once the reasoning-starved 4,096-token cap was lifted,
 * so the previous 45s literal would have killed every large page on the clock instead.
 * Re-calibrated 2026-09-05 with the 64,000 budget: the measured burn rate is
 * ~131 output tokens/s (32,000 in 244.5s), so a full-budget completion needs ~490s; 600s is
 * ~1.2x that worst case.
 *
 * The number lives in the workload catalog because the provider dispatcher reads it there and
 * ends the call on its own clock; a second literal here had no effect on that clock.
 */
const WIKI_MODEL_TIMEOUT_MS =
  AI_WORKLOAD_CATALOG[OBJECT_WIKI_WORKLOAD_KEY].completion_timeout_ms ?? undefined

export function createObjectWikiModelPort(db: Kysely<Database>): ObjectWikiModelPort {
  const resolver = new PersistentAIWorkloadResolver(db)
  return {
    async complete(input): Promise<ObjectWikiModelCompletion> {
      let runtime: Awaited<ReturnType<PersistentAIWorkloadResolver['resolve']>>['execution']
      let generationParams: Record<string, unknown>
      try {
        runtime = (
          await resolver.resolve({
            workload: OBJECT_WIKI_WORKLOAD_KEY,
            userId: input.userId,
            tenantId: input.tenantId,
            // The dedicated profile shown in settings governs execution in every rollout mode.
            legacyRuntimeKey: OBJECT_WIKI_WORKLOAD_KEY,
            maxTokens: input.maxTokens,
          })
        ).execution
        generationParams = await resolveObjectWikiGenerationParams({
          tenantId: input.tenantId,
          userId: input.userId,
          provider: runtime.provider_name,
          model: runtime.model,
          credentialId: runtime.credentialId,
        })
      } catch (error) {
        return {
          status: 'unavailable',
          reason: 'WORKLOAD_DISABLED',
          detail: error instanceof Error ? error.message.slice(0, 240) : 'workload unresolved',
          provider: null,
          model: null,
        }
      }
      const capability = getProviderModelCapability({
        provider: runtime.provider_name,
        model: runtime.model,
      })
      const client = new OpenAI({
        apiKey: runtime.apiKey,
        baseURL: runtime.baseURL ?? undefined,
        timeout: WIKI_MODEL_TIMEOUT_MS,
        maxRetries: 0,
        fetch: createProtectedProviderFetch({
          tenantId: input.tenantId,
          timeoutMs: WIKI_MODEL_TIMEOUT_MS,
          recheckSource: input.recheckSource,
          accounting: {
            actorUserId: input.userId,
            servicePrincipal: 'object-wiki-projection',
            workload: OBJECT_WIKI_WORKLOAD_KEY,
            runtimeKey: OBJECT_WIKI_WORKLOAD_KEY,
            lane: 'object-wiki',
            provider: runtime.provider_name,
            model: runtime.model,
            credentialId: runtime.credentialId,
          },
          // Bound explicitly rather than left to the transport's lazy
          // `accountingBoundary ??= new ProviderAttemptAccounting(getDatabase())`. Two reasons:
          // the ledger then writes through the same `db` this composition root was handed instead
          // of a second global handle, and the accounting boundary is visible at the call site --
          // which is what `SET006_UNACCOUNTED_MODEL_CALL` reads. This is the one new LLM call path
          // the object wiki adds, so its provider attempts are accounted in the open.
          accountingBoundary: new ProviderAttemptAccounting(db),
        }),
      })
      try {
        const response = await unwrapAIBudgetExceededError(
          client.chat.completions.create({
            model: runtime.model,
            max_tokens: input.maxTokens,
            // The prompt and server validator still require JSON; only a declared provider
            // capability permits the optional JSON wire control (Token Plan varies by model).
            ...(capability?.supportsResponseFormatJson || capability?.supportsStructuredOutput
              ? { response_format: { type: 'json_object' as const } }
              : {}),
            ...generationParams,
            messages: [
              { role: 'system', content: input.system },
              { role: 'user', content: input.user },
            ],
          })
        )
        const choice = response.choices[0]
        /*
         * Checked BEFORE the content, because a completion the provider stopped at the output cap
         * is not a page: it is either empty (the whole budget went to reasoning -- 5 of 25
         * attempts) or cut mid-object. Parseable-but-cut is the dangerous half:
         * the generator would parse it and the service would settle the result as the subject's
         * 'current' wiki page, silently missing everything the model had not written yet.
         */
        if (choice?.finish_reason === 'length') {
          return {
            status: 'unavailable',
            reason: 'MODEL_OUTPUT_TRUNCATED',
            detail: `completion stopped at the ${input.maxTokens}-token output cap`,
            provider: runtime.provider_name,
            model: runtime.model,
          }
        }
        const content = choice?.message?.content
        if (!content) {
          return {
            status: 'unavailable',
            reason: 'MODEL_FAILED',
            detail: 'empty completion',
            provider: runtime.provider_name,
            model: runtime.model,
          }
        }
        return {
          status: 'ok',
          content,
          provider: runtime.provider_name,
          model: runtime.model,
        }
      } catch (error) {
        if (error instanceof ObjectWikiSourceWithdrawnError) throw error
        return {
          status: 'unavailable',
          // Kept apart from MODEL_FAILED: the regeneration job then waits for the next budget
          // period instead of spending one of its three attempts on a refusal (finding F38).
          reason: findAIBudgetExceededError(error) ? 'AI_BUDGET_EXHAUSTED' : 'MODEL_FAILED',
          detail: error instanceof Error ? error.message.slice(0, 240) : 'model call failed',
          provider: runtime.provider_name,
          model: runtime.model,
        }
      }
    },
  }
}

/**
 * Registers the `object_ref` row of a live company that has none (findings register F12).
 *
 * A port, so the resolver names what it needs and the composition root decides who does it: in
 * production that is `PreparedObjectRegistrationService.registerCompanyById`, the call
 * `CompanyService` makes on create, update, restore and Setup commit. Nothing here is a second
 * registration path.
 */
export type ObjectWikiCompanyRefRegistrar = (input: {
  readonly tenantId: string
  readonly companyId: string
}) => Promise<void>

/** `{object_type, object_id}` to the tenant's `object_ref` row plus a display name; RLS applies. */
export class KyselyObjectWikiSubjectResolver implements ObjectWikiSubjectResolver {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly registerCompanyRef?: ObjectWikiCompanyRefRegistrar
  ) {}

  async resolve(input: {
    readonly tenantId: string
    readonly userId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<ObjectWikiSubject | null> {
    // The existing user object is private to its actor, including cached pages and worker
    // regeneration. Check before any object-ref or projection lookup, even for tenant admins.
    if (input.objectType === 'user' && input.objectId !== input.userId) return null
    if (input.objectType === 'company') {
      // The live row first, before the object layer is asked or written: a company in the Trash
      // (`deleted_at`, owner rule) has no page, and an id that
      // names no company of this tenant must never reach the registrar below.
      const live = await sql<{ id: string }>`
        SELECT id::text AS id FROM public.company
        WHERE tenant_id = ${input.tenantId}::uuid
          AND id = ${input.objectId}::uuid
          AND deleted_at IS NULL
      `.execute(this.db)
      if (!live.rows[0]) return null
    }
    let objectRefId = await this.objectRefId(input)
    if (!objectRefId && input.objectType === 'company' && this.registerCompanyRef) {
      // First read of a company the object layer never registered (measured on Demo 2026-10-08:
      // 17 of 30 live companies, none of them in the owner tenant — all created before the
      // registration call existed or by a seed). Idempotent: the registration is an upsert on
      // (tenant, object_type, object_id), and the next read finds the row and never comes here.
      // A registration that fails leaves the ref absent, and the read answers "no readable
      // subject" exactly as it did before — never a page for an unregistered object.
      await this.registerCompanyRef({ tenantId: input.tenantId, companyId: input.objectId })
      objectRefId = await this.objectRefId(input)
    }
    if (!objectRefId) return null
    if (input.objectType === 'contact') {
      // Contact pages can outlive the generic source data they were copied from. Recheck the live
      // provenance before cached-page admission, subject-address lookup, or any regeneration.
      const sourcePolicy = await sql<{ source_visible: boolean }>`
        SELECT ${connectorContactAiVisibilityPredicate({
          tenantIdColumn: 'contact_source.tenant_id',
          contactIdColumn: 'contact_source.id',
        })} AS source_visible
        FROM public.contact AS contact_source
        WHERE contact_source.tenant_id = ${input.tenantId}::uuid
          AND contact_source.id = ${input.objectId}::uuid
          AND contact_source.deleted_at IS NULL
      `.execute(this.db)
      if (sourcePolicy.rows[0]?.source_visible !== true) return null
    } else {
      // Match AtomicContextService's live object_ref source-policy fence before any display name,
      // cached projection, virtual source, or regeneration decision can observe the initiative or
      // the company. A company's CONTACTS are fenced one by one where they are read: the thread
      // fan-in below applies the contact source policy to every member.
      const admitted = await new KyselyAtomicContextRepository(this.db).resolveReadableSubject({
        tenantId: input.tenantId,
        userId: input.userId,
        objectRefId,
      })
      if (
        !admitted ||
        admitted.ref.objectType !== input.objectType ||
        admitted.ref.objectId !== input.objectId
      ) {
        return null
      }
    }
    const displayName = await this.displayName(input)
    return {
      object_type: input.objectType,
      object_id: input.objectId,
      object_ref_id: objectRefId,
      display_name: displayName ?? input.objectId.slice(0, 8),
    }
  }

  private async objectRefId(input: {
    readonly tenantId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<string | null> {
    const ref = await sql<{ id: string }>`
      SELECT id::text AS id FROM public.object_ref
      WHERE tenant_id = ${input.tenantId}::uuid
        AND object_type = ${input.objectType}
        AND object_id = ${input.objectId}::uuid
        AND deleted_at IS NULL
      ORDER BY created_at DESC
      LIMIT 1
    `.execute(this.db)
    return ref.rows[0]?.id ?? null
  }

  private async displayName(input: {
    readonly tenantId: string
    readonly objectType: ObjectWikiObjectType
    readonly objectId: string
  }): Promise<string | null> {
    try {
      if (input.objectType === 'user') return 'Du'
      if (input.objectType === 'contact') {
        // `contact` and `initiative`, singular: the plural names never existed in this database
        // (verified against information_schema 2026-09-02, an internal task task C). The lookup
        // degrades to the id prefix by design, so the defect hid behind the catch below.
        const result = await sql<{ first_name: string | null; last_name: string | null }>`
          SELECT first_name, last_name FROM public.contact
          WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.objectId}::uuid
        `.execute(this.db)
        const row = result.rows[0]
        return row ? [row.first_name, row.last_name].filter(Boolean).join(' ') || null : null
      }
      // `company.name` and `initiative.name`: both tables carry `tenant_id`, `id` and a
      // `name text` column (database/schema-v1/schema.sql). A fixed pair of table names, never
      // a value taken from the request.
      const table =
        input.objectType === 'company' ? sql.raw('public.company') : sql.raw('public.initiative')
      const result = await sql<{ name: string | null }>`
        SELECT name FROM ${table}
        WHERE tenant_id = ${input.tenantId}::uuid AND id = ${input.objectId}::uuid
      `.execute(this.db)
      return result.rows[0]?.name ?? null
    } catch {
      return null
    }
  }
}

/**
 * Threads a contact participates in whose atomic units the contact's page must include (owner
 * decision). `thread_participant` is the canonical
 * email-thread participation table (`thread_id -> email_thread`, `contact_id -> person`, RLS
 * through the parent thread's tenant), so the email half is resolved here. Chat threads have NO
 * canonical contact participation — their participants are tenant users (`chat_threads.
 * owner_user_id`), and the `context_type='person'` aboutness field is unset on every unit-bearing
 * thread (measured 2026-09-02) — so no chat linkage is invented; a chat unit reaches a contact
 * page only when its subject IS the contact. Unit-bearing threads are returned as `refs`, newest
 * knowledge first.
 *
 * Everything else the subject takes part in is returned as `excluded` rather than dropped (ledger
 * issue 0952). The `EXISTS` preselect below used to be a WHERE clause, so a thread carrying no
 * atomic unit left the candidate set before any accounting saw it, and the page's completeness
 * verdict was computed over the survivors: measured 2026-09-08 in the owner tenant, a contact sat
 * in 194 threads, 163 of them with an `object_ref` and exactly ONE of those unit-bearing, and her
 * page reported `coverage.complete: true`. The 162 without units are the email-extraction fence
 * seen from the page; the 31 without an `object_ref` row are threads the
 * object layer cannot address. Neither is repaired here — both are disclosed, which is the part
 * that was missing.
 *
 * The tenant fence moved with the join: it used to sit on `object_ref` alone, which is exactly why
 * an unresolved thread could not be counted without leaving the tenant. The subject's threads are
 * now scoped through `email_thread.tenant_id`, so a thread with no `object_ref` row is still a
 * thread of THIS tenant.
 *
 * The exclusion classes are ids, never counts: `participant_thread_without_units` carries the
 * `object_ref` id (the page could name it if there were anything to read), and
 * `participant_thread_unresolved` carries the `email_thread` id, which is the only id such a
 * thread has.
 *
 * The `LIMIT MAX_PARTICIPANT_THREADS + 1` this query used to carry made the page's own disclosure
 * false: the assembler reports the threads it did not read, and a resolver
 * that never returns more than one past the budget can only ever report one of them. Measured
 * 2026-09-05 in the owner tenant, a contact sat in 106 unit-bearing threads while her page said
 * one thread was omitted. The true count and the omitted `object_ref` ids both come from this row
 * set, so it is no longer clipped; the read budget is applied -- and disclosed by id -- in the
 * assembler, the only place that knows what it actually read.
 *
 * "Newest" is `max(atomic_unit.observed_at)` -- when the correspondence happened -- and NOT
 * `max(created_at)`, when the row was written. Ranking on write time makes this order a function
 * of extraction order instead of history: the 2026-09-05 backfill re-extracted one subject's 107
 * OLDEST emails and reset their insertion timestamps to that morning, so by `created_at` her rank
 * 1 carried her oldest content and the ranking was the backfill's processing order reversed.
 * Measured 2026-09-06: her 2026-07-29 thread ranks 70 of 106 by `created_at` and 3 by
 * `observed_at`. With `OBJECT_WIKI_MAX_PARTICIPANT_THREADS` at 150 this order no longer decides
 * her page -- she has 106 candidate threads, the most of any subject in the tenant -- but it is
 * the read budget's only ranking key, so it decides every page above 150 and must key on history.
 * `observed_at` is `NOT NULL` on `atomic_unit` (checked against `information_schema`, and no
 * candidate thread has a NULL maximum) and the EXISTS preselect guarantees the aggregate sees at
 * least one row, so a NULL maximum is unreachable; `NULLS LAST` is stated anyway because Postgres
 * ranks NULL FIRST under DESC, which would put an empty aggregate at rank 1.
 *
 * A COMPANY page asks the same question with a second predicate (plan item AU6.company-wiki,
 * added 2026-10-08 order): the threads its current contacts take part in. It is this
 * query, not a second one — `participantPredicate` below swaps `tp.contact_id = <contact>` for
 * `tp.contact_id IN (<the company's members>)` and every other line, including the classification
 * into readable / without units / unresolved and the newest-knowledge order, is shared. So the
 * company page inherits the census and the read budget disclosure (0855)
 * without restating them. Membership is `contact_company` with `is_current`, the link
 * `CompanyService` lists a company's contacts from.
 */
export class KyselyObjectWikiParticipantThreadResolver
  implements ObjectWikiParticipantThreadResolver, ObjectWikiSubjectAddressResolver
{
  constructor(private readonly db: Kysely<Database>) {}

  async resolveThreadRefs(input: {
    readonly tenantId: string
    readonly subject: ObjectWikiSubject
  }): Promise<ObjectWikiParticipantThreads> {
    const participant = participantPredicate(input)
    if (!participant) return NO_PARTICIPANT_THREADS
    // One row per participating thread, classified — a LEFT JOIN and a computed flag where there
    // used to be an inner join and a WHERE, so the rows that fall out are still counted.
    const result = await sql<{ id: string; has_units: boolean; resolved: boolean }>`
      SELECT
        coalesce(r.id::text, tp.thread_id::text) AS id,
        (r.id IS NOT NULL AND ${atomicSubjectHasUnits(sql.ref('r.tenant_id'), sql.ref('r.id'))}) AS has_units,
        (r.id IS NOT NULL) AS resolved
      FROM (
        SELECT DISTINCT tp.thread_id
        FROM public.thread_participant tp
        JOIN public.email_thread et
          ON et.id = tp.thread_id AND et.tenant_id = ${input.tenantId}::uuid
        WHERE ${participant}
        -- Separate indexed branches avoid a whole-participant scan for an OR/subquery filter.
        -- Only unbound rows inherit the already linked exact address, never another contact's row.
        ${input.subject.object_type === 'contact' ? sql`
          UNION
          SELECT unlinked.thread_id
          FROM (${contactParticipantAddressesQuery(input)}) address
          JOIN public.thread_participant unlinked
            ON unlinked.email_norm = address.address AND unlinked.contact_id IS NULL
          JOIN public.email_thread alias_thread
            ON alias_thread.id = unlinked.thread_id
           AND alias_thread.tenant_id = ${input.tenantId}::uuid
        ` : sql``}
      ) tp
      LEFT JOIN public.object_ref r
        ON r.object_id = tp.thread_id
       AND r.object_type = 'email_thread'
       AND r.tenant_id = ${input.tenantId}::uuid
       AND r.deleted_at IS NULL
      ORDER BY ${atomicSubjectLastObservedAt(sql.ref('r.tenant_id'), sql.ref('r.id'))} DESC NULLS LAST, id
    `.execute(this.db)

    const refs: string[] = []
    const withoutUnits: string[] = []
    const unresolved: string[] = []
    const seen = new Set<string>()
    for (const row of result.rows) {
      if (seen.has(row.id)) continue
      seen.add(row.id)
      if (!row.resolved) unresolved.push(row.id)
      else if (row.has_units) refs.push(row.id)
      else withoutUnits.push(row.id)
    }
    return {
      refs,
      excluded: [
        { reason: 'participant_thread_without_units' as const, ids: withoutUnits },
        { reason: 'participant_thread_unresolved' as const, ids: unresolved },
      ].filter((group) => group.ids.length > 0),
    }
  }

  /**
   * The addresses this contact posts from.
   *
   * `thread_participant` rather than `email_contact_link`: the link table is the documented way a
   * participant becomes a contact and it holds 21 rows in the whole tenant, none of them for the
   * 158 messages that produced units (measured 2026-09-08). `thread_participant` carries
   * `contact_id` AND `email_norm` on the same row, is the table this resolver already trusts for
   * participation, and is fenced the same way — through the parent thread's tenant. The lookup
   * therefore adds no new trust surface: a row this query can see is a row `resolveThreadRefs`
   * could already see.
   *
   * Read-time identity only. Nothing here is persisted onto the page.
   *
   * A company has none, deliberately. These addresses answer "is this statement about the page
   * subject?" for a `person.*` unit, and a company is not a person: handing in its contacts'
   * addresses would file "Anna is the CFO" as a fact about the company itself. With no addresses
   * every address-shaped marker stays `unresolved` (`wikiUnitAttribution`), which is the true
   * answer — this page cannot tell — and the statement stays where its label puts it.
   */
  async resolveSubjectAddresses(input: {
    readonly tenantId: string
    readonly subject: ObjectWikiSubject
  }): Promise<readonly string[]> {
    if (input.subject.object_type !== 'contact') return []
    const result = await contactParticipantAddressesQuery(input).execute(this.db)
    return result.rows.map((row) => row.address)
  }
}

/** Reuse the existing exact contact/address links; an unlinked thread grants no new identity. */
function contactParticipantAddressesQuery(input: {
  readonly tenantId: string
  readonly subject: ObjectWikiSubject
}) {
  return sql<{ address: string }>`
    SELECT DISTINCT lower(btrim(known.email_norm)) AS address
    FROM public.thread_participant known
    JOIN public.email_thread known_thread
      ON known_thread.id = known.thread_id AND known_thread.tenant_id = ${input.tenantId}::uuid
    WHERE known.contact_id = ${input.subject.object_id}::uuid
      AND known.email_norm IS NOT NULL AND btrim(known.email_norm) <> ''
  `
}

/**
 * Which `thread_participant` rows belong to the page subject — the only place the fan-in differs
 * between a contact and a company. `null` for a family with no participation model (initiative).
 *
 * The company branch reads membership and fences every member the way a contact page fences its
 * own subject (`KyselyObjectWikiSubjectResolver`): the contact row is live (`deleted_at IS NULL`)
 * and passes `connectorContactAiVisibilityPredicate`. A contact whose own page would answer "no
 * readable subject" therefore contributes no thread to its company's page either. Tenant scope is
 * stated on the membership row AND on the contact row, in addition to RLS.
 *
 * Columns, checked against database/schema-v1/schema.sql: `contact_company(tenant_id uuid,
 * company_id uuid, contact_id uuid, is_current boolean)`, `contact(id uuid, tenant_id uuid,
 * deleted_at timestamptz)`, `thread_participant(contact_id uuid)`.
 */
function participantPredicate(input: {
  readonly tenantId: string
  readonly subject: ObjectWikiSubject
}) {
  if (input.subject.object_type === 'contact') {
    return sql<boolean>`tp.contact_id = ${input.subject.object_id}::uuid`
  }
  if (input.subject.object_type !== 'company') return null
  return sql<boolean>`tp.contact_id IN (
    SELECT member.contact_id
    FROM public.contact_company AS member
    JOIN public.contact AS member_contact
      ON member_contact.id = member.contact_id
     AND member_contact.tenant_id = member.tenant_id
     AND member_contact.deleted_at IS NULL
    WHERE member.tenant_id = ${input.tenantId}::uuid
      AND member.company_id = ${input.subject.object_id}::uuid
      AND member.is_current = TRUE
      AND ${connectorContactAiVisibilityPredicate({
        tenantIdColumn: 'member_contact.tenant_id',
        contactIdColumn: 'member_contact.id',
      })}
  )`
}

/** Reuses semantic admission without decrypting source payloads or regenerating cached pages. */
export class KyselyObjectWikiCachedSourceAdmission implements ObjectWikiCachedSourceAdmission {
  constructor(
    private readonly db: Kysely<Database>,
    private readonly admission?: {
      read(input: {
        tenantId: string
        objectRefId: string
      }): Promise<SemanticSourceAdmissionReadResult | undefined>
    }
  ) {}

  async certifyProjection(input: {
    tenantId: string
    userId: string
    objectRefId: string
    projectionId: string
    scopeObjectRefIds?: readonly string[]
  }): Promise<ObjectWikiSourceAdmissionCertification> {
    const lineage = await collectRepositoryPages(after => readProjectionLineagePage(this.db, input, after))
    if (!lineage) {
      return { admitted: false, manifest: EMPTY_ADMISSION_MANIFEST }
    }
    return this.certifySources({
      ...input,
      sources: [
        { objectRefId: input.objectRefId, sourceVersion: null, sourceHash: null },
        ...lineage.rows.flatMap((source) =>
          source.source_ref_id
            ? [
                {
                  objectRefId: source.source_ref_id,
                  sourceVersion: source.source_version,
                  sourceHash: source.source_hash,
                },
              ]
            : []
        ),
      ],
    })
  }

  certifySourceRefs(input: {
    tenantId: string
    userId: string
    sourceObjectRefIds: readonly string[]
    scopeObjectRefIds?: readonly string[]
  }): Promise<ObjectWikiSourceAdmissionCertification> {
    return this.certifySources({
      ...input,
      objectRefId: input.sourceObjectRefIds[0] ?? '',
      sources: [...new Set(input.sourceObjectRefIds)].map((objectRefId) => ({
        objectRefId,
        sourceVersion: null,
        sourceHash: null,
      })),
      scopeObjectRefIds: input.scopeObjectRefIds,
    })
  }

  private async certifySources(input: {
    tenantId: string
    userId: string
    objectRefId: string
    sources: readonly {
      objectRefId: string
      sourceVersion: string | null
      sourceHash: string | null
    }[]
    scopeObjectRefIds?: readonly string[]
  }): Promise<ObjectWikiSourceAdmissionCertification> {
    if (input.sources.length === 0) return { admitted: false, manifest: EMPTY_ADMISSION_MANIFEST }
    const bindings = new Map<
      string,
      {
        sourceAccountId: string | null
        externalContainerIds: readonly string[]
        parentMessageId: string | null
        parentMessageObjectRefId: string | null
      }
    >()
    const byRef = new Map<string, (typeof input.sources)[number][]>()
    for (const source of input.sources) {
      const versions = byRef.get(source.objectRefId)
      if (versions) versions.push(source)
      else byRef.set(source.objectRefId, [source])
    }
    const objectRefIds = [...byRef.keys()]
    const repository = createKyselySemanticSourceAdmissionReadRepository(this.db, {
      tenantId: input.tenantId,
      objectRefIds,
    })
    const readEmailSource = repository.readEmailSource
    let rules: ReturnType<typeof repository.readCurrentRules> | undefined
    const observedRepository = {
      ...repository,
      readEmailSource: async (request: Parameters<typeof readEmailSource>[0]) => {
        const snapshot = await readEmailSource(request)
        if (snapshot) {
          bindings.set(request.objectRefId, {
            sourceAccountId: snapshot.sourceAccountId,
            externalContainerIds: snapshot.externalContainerIds,
            parentMessageId: snapshot.attachment?.parentMessageId ?? null,
            parentMessageObjectRefId: snapshot.attachment?.parentMessageObjectRefId ?? null,
          })
        }
        return snapshot
      },
      readCurrentRules: (request: { tenantId: string }) =>
        (rules ??= repository.readCurrentRules(request)),
    }
    const admission = this.admission ?? new SemanticSourceAdmissionService(observedRepository)
    const resolved: SemanticSourceAdmissionReadResult[] = []
    for (let start = 0; start < objectRefIds.length; start += 5) {
      const admitted = await Promise.all(
        objectRefIds.slice(start, start + 5).map(async (objectRefId) => {
          const decision = await admission.read({ tenantId: input.tenantId, objectRefId })
          if (!decision?.admitted) return false
          resolved.push(decision)
          // Authorization is shared for this ref. Every cited version and hash must match it.
          return byRef.get(objectRefId)!.every(source =>
            (source.sourceVersion === null || decision.object.sourceVersion === source.sourceVersion) &&
            (source.sourceHash === null || decision.object.sourceHash === source.sourceHash)
          )
        })
      )
      if (!admitted.every(Boolean)) {
        return { admitted: false, manifest: EMPTY_ADMISSION_MANIFEST }
      }
    }
    const scopeObjectRefIds = [...new Set(input.scopeObjectRefIds ?? [])]
    const scopeRows = scopeObjectRefIds.length
      ? await this.db
          .selectFrom('object_ref')
          .select(['id', 'object_id', 'object_type', 'deleted_at', 'no_ai_usage'])
          .where('tenant_id', '=', input.tenantId)
          .where('id', 'in', scopeObjectRefIds)
          .execute()
      : []
    if (
      scopeRows.length !== scopeObjectRefIds.length ||
      scopeRows.some((row) => row.deleted_at !== null || row.no_ai_usage)
    ) {
      return { admitted: false, manifest: EMPTY_ADMISSION_MANIFEST }
    }
    const threadIds = resolved
      .filter((decision) => decision.sourceFamily === 'email_thread')
      .map((decision) => decision.object.objectId)
    const relatedMessages = threadIds.length
      ? await this.db
          .selectFrom('email_message')
          .select('id')
          .where('tenant_id', '=', input.tenantId)
          .where('thread_id', 'in', threadIds)
          .execute()
      : []
    const manifest = admissionManifest(
      resolved,
      bindings,
      relatedMessages.map((message) => message.id),
      scopeRows
    )
    // Admission snapshots intentionally expose only currently eligible mail containers. The
    // certification dependency manifest must be wider: a linked deleted/non-mail container can
    // later become eligible and activate an exclude rule. Resolve every link for the exact
    // certified messages under the caller's ordinary tenant RLS, without eligibility filters.
    const linkedContainers = manifest.emailMessageIds.length
      ? await this.db
          .selectFrom('email_message_container as link')
          .innerJoin('email_message as message', 'message.id', 'link.email_message_id')
          .innerJoin('external_container as container', (join) =>
            join
              .onRef('container.id', '=', 'link.external_container_id')
              .onRef('container.tenant_id', '=', 'message.tenant_id')
              .onRef('container.source_account_id', '=', 'message.source_account_id')
          )
          .select('container.id')
          .where('message.tenant_id', '=', input.tenantId)
          .where('message.id', 'in', manifest.emailMessageIds)
          .execute()
      : []
    return {
      admitted: true,
      manifest: {
        ...manifest,
        externalContainerIds: sortedUnique([
          ...manifest.externalContainerIds,
          ...linkedContainers.map((container) => container.id),
        ]),
      },
    }
  }
}

const EMPTY_ADMISSION_MANIFEST: ObjectWikiSourceAdmissionManifest = {
  sourceObjectRefIds: [],
  sourceAccountIds: [],
  externalContainerIds: [],
  chatMessageIds: [],
  emailMessageIds: [],
  emailThreadIds: [],
  emailAttachmentIds: [],
}

function admissionManifest(
  decisions: readonly SemanticSourceAdmissionReadResult[],
  bindings: ReadonlyMap<
    string,
    {
      sourceAccountId: string | null
      externalContainerIds: readonly string[]
      parentMessageId: string | null
      parentMessageObjectRefId: string | null
    }
  >,
  relatedThreadMessageIds: readonly string[],
  scopeRows: readonly {
    readonly id: string
    readonly object_id: string
    readonly object_type: string
  }[]
): ObjectWikiSourceAdmissionManifest {
  const nativeIds = (family: SemanticSourceAdmissionReadResult['sourceFamily']) =>
    decisions
      .filter((decision) => decision.sourceFamily === family)
      .map((decision) => decision.object.objectId)
  return {
    sourceObjectRefIds: sortedUnique([
      ...decisions.map((decision) => decision.object.objectRefId),
      ...scopeRows.map((row) => row.id),
      ...[...bindings.values()].flatMap((binding) =>
        binding.parentMessageObjectRefId ? [binding.parentMessageObjectRefId] : []
      ),
    ]),
    sourceAccountIds: sortedUnique(
      [...bindings.values()].flatMap((binding) =>
        binding.sourceAccountId ? [binding.sourceAccountId] : []
      )
    ),
    externalContainerIds: sortedUnique(
      [...bindings.values()].flatMap((binding) => binding.externalContainerIds)
    ),
    chatMessageIds: sortedUnique(nativeIds('chat')),
    emailMessageIds: sortedUnique([
      ...nativeIds('email_message'),
      ...relatedThreadMessageIds,
      ...[...bindings.values()].flatMap((binding) =>
        binding.parentMessageId ? [binding.parentMessageId] : []
      ),
    ]),
    emailThreadIds: sortedUnique([
      ...nativeIds('email_thread'),
      ...scopeRows.filter((row) => row.object_type === 'email_thread').map((row) => row.object_id),
    ]),
    emailAttachmentIds: sortedUnique(nativeIds('email_attachment')),
  }
}

function sortedUnique(values: readonly string[]): string[] {
  return [...new Set(values)].sort()
}

/**
 * A stored page this runtime cannot decrypt is served as "no page yet", not as a 500.
 *
 * Measured on Demo 2026-10-08: `GET /api/knowledge/wiki/contact/:id` answered 500
 * (`WIKI_READ_FAILED`, logged cause `AUTH_JSON_KEY_UNAVAILABLE`) for the best-populated contact.
 * Her page -- like 27 contact heads and 4 initiative heads there -- was encrypted under key version
 * `legacy-env-v1`, and the runtime's general key ring now carries only its successor. The cipher
 * is right to refuse; the read is wrong to fail: the units the page was written from are still
 * readable, so the service can do what it does for a subject that never had a page -- render the
 * items deterministically from the units and enqueue a rewrite, which is then stored under the
 * active key and replaces the unreadable row as the head.
 *
 * Only `AUTH_JSON_KEY_UNAVAILABLE`. A page that fails authentication or shape checks is a
 * different fact (tampering, corruption) and still fails the read. `commit` is untouched: it
 * locks the head row itself and never decrypts the page it supersedes.
 */
export function undecryptablePageAsAbsent(
  persistence: KyselyObjectWikiProjectionPersistence,
  onUnreadable: (headKeyHash: string) => void = (headKeyHash) => {
    console.error(
      `[object-wiki] stored page not decryptable with this runtime's key ring ` +
        `(AUTH_JSON_KEY_UNAVAILABLE), serving from units: head_key_hash=${headKeyHash}`
    )
  }
): Pick<
  KyselyObjectWikiProjectionPersistence,
  | 'readCurrent'
  | 'readVersion'
  | 'readServable'
  | 'beginSourceAdmissionCertification'
  | 'certifyCurrent'
  | 'commit'
> {
  const absentWhenKeyMissing = async <T>(
    headKeyHash: string,
    read: () => Promise<T | null>
  ): Promise<T | null> => {
    try {
      return await read()
    } catch (error) {
      if ((error as { code?: unknown } | null)?.code !== 'AUTH_JSON_KEY_UNAVAILABLE') throw error
      onUnreadable(headKeyHash)
      return null
    }
  }
  return {
    readVersion: (input) => persistence.readVersion(input),
    readCurrent: (input) =>
      absentWhenKeyMissing(input.headKeyHash, () => persistence.readCurrent(input)),
    readServable: (input) =>
      absentWhenKeyMissing(input.headKeyHash, () => persistence.readServable(input)),
    beginSourceAdmissionCertification: (tenantId) =>
      persistence.beginSourceAdmissionCertification(tenantId),
    certifyCurrent: (input) => persistence.certifyCurrent(input),
    commit: (input) => persistence.commit(input),
  }
}

/**
 * The production `ObjectWikiCompanyRefRegistrar`: the registration `CompanyService` already runs
 * on every company write, called for a company that predates it.
 *
 * Imported on use rather than at module load. `PreparedObjectRegistrationService` constructs a
 * metadata service at import time, and this composition root is also loaded by the worker's
 * regeneration runner, which never registers anything: a job exists only for a subject a read has
 * already resolved. What the call does beyond the `object_ref` upsert is what it does for every
 * company write — it enqueues the deterministic and, when eligible, the agentic object-enrichment
 * job for that one object.
 */
function registerCompanyObjectRef(db: Kysely<Database>): ObjectWikiCompanyRefRegistrar {
  return async ({ tenantId, companyId }) => {
    const { PreparedObjectRegistrationService } =
      await import('../prepared-metadata/PreparedObjectRegistrationService')
    await new PreparedObjectRegistrationService(db).registerCompanyById(tenantId, companyId)
  }
}

export function createObjectWikiProjectionService(
  db: Kysely<Database> = getDatabase(),
  allowDemoWorkerObjectWikiRegeneration = false
): ObjectWikiProjectionService {
  const runtime = getAtomicUnitProductionRuntime(db)
  const model = createObjectWikiModelPort(db)
  const participantResolver = new KyselyObjectWikiParticipantThreadResolver(db)
  const projectionDb = db as unknown as Kysely<AtomicUnitProjectionDatabase>
  const store = new KyselyAtomicUnitProjectionPersistence(
    projectionDb,
    new AtomicUnitProjectionPayloadAdapter(),
    allowDemoWorkerObjectWikiRegeneration
  )
  return new ObjectWikiProjectionService({
    authorizeRestore: async (tenantId, userId) => {
      try {
        const context = await new TenantAccessService({ db }).resolveTenantContextFresh({ userId, requestedTenantId: tenantId })
        return context.tenantId === tenantId && (context.isPlatformAdmin || context.tenantRole === 'admin')
      } catch { return false }
    },
    cachedSourceAdmission: new KyselyObjectWikiCachedSourceAdmission(db),
    sourceAccess: createObjectWikiSourceAccess(db),
    contextRead: runtime.contextRead,
    rollout: runtime.rollout,
    persistence: undecryptablePageAsAbsent(new KyselyObjectWikiProjectionPersistence(store)),
    generator: new ObjectWikiProjectionGenerator(model),
    reviewer: new ObjectWikiSemanticReviewer(
      model,
      async ({ tenantId }) => {
        const prompt = await getPromptService().getActiveSystemPrompt(tenantId)
        const ownerPrefix = renderOwnerSystemPromptPrefix(
          prompt ? [{ ...prompt, scope: 'tenant_default' }] : []
        )
        return `${renderSharedSaraVoicePrefix(ownerPrefix)}${OBJECT_WIKI_SEMANTIC_REVIEW_RULES}`
      }
    ),
    evidence: new WikiEvidencePeekReader(new KyselyWikiEvidenceSourceStore(db)),
    persistReviewDiagnostics: async ({ tenantId, jobId, generation, diagnostics }) => {
      const saved = await sql`
        UPDATE public.prepared_job
        SET metrics_json = jsonb_set(coalesce(metrics_json, '{}'::jsonb),
          '{object_wiki_review_diagnostics}',
          coalesce(metrics_json->'object_wiki_review_diagnostics', '{}'::jsonb) ||
            jsonb_build_object(${String(generation)}::text, ${JSON.stringify(diagnostics)}::jsonb), true)
        WHERE tenant_id = ${tenantId}::uuid AND id = ${jobId}::uuid
          AND lane = 'prepared.object_wiki' AND status = 'running'
          AND lease_generation = ${generation}
        RETURNING id
      `.execute(db)
      if (saved.rows.length !== 1) throw new Error('OBJECT_WIKI_REVIEW_DIAGNOSTIC_FENCE_MOVED')
    },
    citations: new KyselyObjectWikiSourceCitationResolver(
      db as unknown as Kysely<Record<string, Record<string, unknown>>>
    ),
    subjects: new KyselyObjectWikiSubjectResolver(db, registerCompanyObjectRef(db)),
    participantThreads: participantResolver,
    // Same instance under both ports: one class, two questions about the same table (0949).
    subjectAddresses: participantResolver,
    // Initiative unit supply v1 (AU6.initiative-wiki): the provider keyed as the registry names it,
    // so `ObjectWikiVirtualUnits` finds it for an `enabled` registration and nothing else.
    virtualUnits: new Map<string, ObjectWikiVirtualUnitProvider>([
      [
        INITIATIVE_WIKI_VIRTUAL_UNIT_PROVIDER_KEY,
        new InitiativeWikiVirtualUnitProvider(new KyselyInitiativeCanonicalSnapshotReader(db)),
      ],
    ]),
    onVirtualUnitError: (error, providerKey) => {
      console.error(`[object-wiki] virtual-unit provider ${providerKey} failed`, error)
    },
    revisions: new KyselyObjectWikiRevisionPersistence(
      db as unknown as ConstructorParameters<typeof KyselyObjectWikiRevisionPersistence>[0]
    ),
    queue: new KyselyObjectWikiRegenerationQueue(db),
    staleness: new KyselyObjectWikiStalenessProbe(db),
    labelRegistryVersion: String(ATOMIC_LABEL_REGISTRY_VERSION),
  })
}

/**
 * Composition root of the wiki item actions. Everything the action service refuses to know about
 * -- Kysely, the AU7 coordinator, the payload key ring -- is bound here and handed in as ports.
 *
 * The write path stays INERT until `object_wiki_revision` grants `sara_app` SELECT/INSERT/UPDATE
 * (a forward migration this branch deliberately does not stage) and until one applied
 * `semantics.wiki.edit@1.0.0` rollout decision plus an AU7 governance decision exist for the
 * tenant. Composing it changes nothing on its own: without those, the route fails closed and says
 * which one is missing.
 */
export function createObjectWikiItemActionService(
  db: Kysely<Database> = getDatabase()
): ObjectWikiItemActionService {
  const runtime = getAtomicUnitProductionRuntime(db)
  const projectionDb = db as unknown as Kysely<AtomicUnitProjectionDatabase>
  const revisionDb = db as unknown as ConstructorParameters<
    typeof KyselyObjectWikiRevisionPersistence
  >[0]
  const payloadAdapter = new SemanticWikiRevisionPayloadAdapter()
  const revisions = new KyselyObjectWikiRevisionPersistence(revisionDb, payloadAdapter)
  const history = new KyselyObjectWikiRevisionHistoryStore(revisionDb, payloadAdapter)
  const coordinator = createAtomicUnitGovernedActionCoordinator(db)
  return new ObjectWikiItemActionService({
    sourceAccess: createObjectWikiSourceAccess(db),
    subjects: new KyselyObjectWikiSubjectResolver(db),
    rollout: runtime.rollout,
    projections: new KyselyObjectWikiProjectionPersistence(
      new KyselyAtomicUnitProjectionPersistence(
        projectionDb,
        new AtomicUnitProjectionPayloadAdapter()
      )
    ),
    fences: {
      readUnitFence: (input) => readAtomicUnitGovernedFence(db, input.tenantId, input.unitId),
    },
    governedActions: {
      execute: (input) => coordinator.execute({ ...input, targetKind: 'unit' }),
    },
    revisions: {
      persistInitial: (authority, request) => revisions.persistInitial(authority, request),
      settle: async (input) => {
        await history.settle(input)
      },
      listRevisions: (input) => history.listRevisions(input),
      findRevision: (input) => history.findRevision(input),
    },
    // Enqueue, never generate: an applied revision must not make the user wait for the rewrite it
    // caused (decided 2026-09-05).
    regeneration: getObjectWikiProjectionService(),
  })
}

let productionActionService: ObjectWikiItemActionService | null = null

export function getObjectWikiItemActionService(): ObjectWikiItemActionService {
  productionActionService ??= createObjectWikiItemActionService()
  return productionActionService
}

/**
 * Composition root of the regeneration worker job, here rather than in the heartbeat executor for
 * the reason this file exists at all: `semantic-memory` is a reviewed import boundary
 * (`SemanticMemoryF0Architecture.test.ts`), and the prepared-work lane is not one of its reviewed
 * consumers. The executor asks for a runner; only this module reaches across.
 *
 * Built per call, not memoised: it is constructed on dispatch of an object-wiki job precisely so a
 * lane that needs no wiki credential never builds the Atomic Unit payload adapter, which reaches
 * for the payload cipher key at construction and throws `AUTH_JSON_KEY_UNAVAILABLE` without it.
 */
export function createObjectWikiRegenerationRunner(
  db: Kysely<Database> = getDatabase()
): ObjectWikiRegenerationRunner {
  return new ObjectWikiRegenerationRunner({
    db,
    ledger: new PreparedWorkLedgerService(db),
    // The canonical composition, not a second one: a worker-local wiring of the same generator
    // would drift from the one the read path and the operator script use.
    wiki: createObjectWikiProjectionService(db, true),
    restore: (input, options) => db.transaction().setIsolationLevel('serializable').execute((trx) =>
      createObjectWikiProjectionService(trx, true).regenerate(input, options)),
    // The runner's own handle, for the single follow-up it may enqueue when the units moved under a
    // generation. The service holds a separate one for the read path.
    queue: new KyselyObjectWikiRegenerationQueue(db),
  })
}

let productionService: ObjectWikiProjectionService | null = null

export function getObjectWikiProjectionService(): ObjectWikiProjectionService {
  productionService ??= createObjectWikiProjectionService()
  return productionService
}

/**
 * Serve one production page while keeping its tenant-scoped SQL on one physical connection.
 *
 * Every query still enters the existing tenant context and the connection release hook still
 * clears that context. Pinning only removes pool reacquisition and repeated context setup between
 * the independent read phases. Keep regeneration on `createObjectWikiProjectionService`: it can
 * wait on a provider and must not hold a pool connection while it does so.
 */
export function readObjectWikiProjection(input: ObjectWikiReadInput): Promise<ObjectWikiPage> {
  return getDatabase()
    .connection()
    .execute((connection) => createObjectWikiProjectionService(connection).read(input))
}

async function collectRepositoryPages<Row>(read: (after: string | null) => Promise<{ rows: Row[]; next: string | null; admitted: boolean }>) {
  const rows: Row[] = []
  let after: string | null = null
  do {
    const page = await read(after)
    // The cursor proved another row existed. Losing it mid-read cannot certify a partial projection.
    if (!page.admitted || (after && page.rows.length === 0)) return null
    rows.push(...page.rows)
    after = page.next
  } while (after)
  return { rows }
}

/** A working-state read must never register a missing company or regenerate a wiki page. */
export async function resolveAdmittedWorkingSubject(
  db: Kysely<Database>,
  input: { tenantId: string; userId: string; objectType: 'company' | 'contact' | 'initiative'; objectId: string }
) {
  const subject = await new KyselyObjectWikiSubjectResolver(db).resolve(input)
  if (!subject) return null
  const certification = await new KyselyObjectWikiCachedSourceAdmission(db).certifySourceRefs({
    tenantId: input.tenantId, userId: input.userId, sourceObjectRefIds: [subject.object_ref_id],
  })
  return certification.admitted ? subject : null
}
