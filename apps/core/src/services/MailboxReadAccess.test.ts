import { afterAll, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest'
import { Client } from 'pg'
import {
  Kysely,
  sql,
  PostgresAdapter,
  PostgresIntrospector,
  PostgresQueryCompiler,
  type CompiledQuery,
  type DatabaseConnection,
  type Driver,
} from 'kysely'
import type { Database } from '../config/database'
import { ownIdentityService } from './OwnIdentityService'
import { MAILBOX_READ_GRANTS_SETTING_KEY } from './MailboxReadAccess'
import {
  emailMessageKindSql,
  emailMessageProviderStateSql,
  mailboxReadPredicate,
  resolveMailboxReadScope,
  resolveMailboxOwnerScope,
} from './MailIdentityService'
import {
  type PreparedObjectMailboxAccess,
  mailAttachmentAssetAccessPredicate,
  mailAttachmentAssetGrantRequiredFlag,
  resolvePreparedObjectMailboxAccess,
} from './prepared-metadata/PreparedObjectReadService'
import { EmailRetrievalGatewayService } from './retrieval/EmailRetrievalGatewayService'
import { WorkspaceDocumentReadGateway } from './read-adapters/WorkspaceDocumentReadGateway'
import {
  assetAccessFilter,
  resolveAssetAccess,
} from '../ai-employees/canonical/tools/executor/sourceDetailTools'
import { AssetService } from './AssetService'
import { IntegrationAccountService } from './IntegrationAccountService'
import { OutboundDraftService } from './outbound/drafts/OutboundDraftService'
import { TenantSettingsService } from './TenantSettingsService'
import { EmailReadAdapter, type EmailWorkspaceReadInput } from './read-adapters/EmailReadAdapter'

const TENANT = '00000000-0000-4000-8000-000000000001'
const OTHER_TENANT = '00000000-0000-4000-8000-000000000002'
const OWNER = '10000000-0000-4000-8000-000000000001'
const READER = '10000000-0000-4000-8000-000000000002'
const THIRD = '10000000-0000-4000-8000-000000000003'
const OUTSIDER = '10000000-0000-4000-8000-000000000004'
const ACCOUNT = '20000000-0000-4000-8000-000000000001'
const MESSAGE = '30000000-0000-4000-8000-000000000001'
const ATTACHMENT = '40000000-0000-4000-8000-000000000001'
const ASSET = '50000000-0000-4000-8000-000000000001'
const VERSION = '60000000-0000-4000-8000-000000000001'

// These relations exist ONLY as VALUES/JSON CTEs inside a SELECT. No setup, inserts, migrations,
// temp tables, live application reads, provider calls, or database changes are made by this test.
const COLUMNS = {
  integration_account:
    'id uuid, tenant_id uuid, user_id uuid, status text, provider text, account_email text, enabled_products jsonb, capabilities jsonb, deleted_at timestamptz, last_heartbeat_error jsonb, account_label text, heartbeat_sync_enabled boolean',
  integration_secret: 'integration_account_id uuid, secret_kind text',
  sync_run: 'tenant_id uuid, user_id uuid, integration_account_id uuid, product text, status text, finished_at timestamptz, error jsonb',
  user_profiles: 'id uuid, user_id uuid, tenant_id uuid, is_active boolean, email text',
  user_settings: 'tenant_id uuid, user_id uuid, key text, value jsonb',
  tenant_settings: 'tenant_id uuid, key text, value jsonb',
  email_message:
    'id uuid, tenant_id uuid, user_id uuid, source_account_id uuid, body_clean_text text, body_text text, updated_at timestamptz, source_provider text, source_object_id text, deleted_at timestamptz, thread_id uuid, subject text, from_email_norm text, from_name text, direction text, received_at timestamptz, sent_at timestamptz, ingested_at timestamptz, snippet text, quoted_text_removed boolean, has_attachments boolean, is_auto_generated boolean, search_vector tsvector, spam_state text, rspamd_score numeric, rspamd_required_score numeric, rspamd_action text, rspamd_scanned_at timestamptz, raw_headers jsonb, message_kind text, provider_state text, flags jsonb, raw jsonb, folder_role text, superseded_by_message_id uuid, body_html text, from_addr jsonb, to_addrs jsonb, to_emails_norm jsonb, cc_emails_norm jsonb, in_reply_to text, "references" text[], message_id_header text, internet_message_id text, provider_flags jsonb, ai_summary text, gate_state text, email_index_source_revision uuid, speaker_source_hash text, source_last_modified_at timestamptz',
  email_thread:
    'id uuid, tenant_id uuid, user_id uuid, source_account_id uuid, subject_norm text, last_message_at timestamptz, message_count integer, deleted_at timestamptz',
  thread_participant:
    'thread_id uuid, tenant_id uuid, email_norm text, role text, message_count integer',
  mailbox_identity_profile:
    'tenant_id uuid, source_account_id uuid, identity_email_norm text, identity_role text, is_owned_reply_identity boolean',
  email_attachment:
    'id uuid, tenant_id uuid, user_id uuid, source_account_id uuid, email_message_id uuid, asset_id uuid, asset_version_id uuid, filename text, mime_type text, size_bytes bigint, dam_ingest_status text, is_inline boolean, deleted_at timestamptz, updated_at timestamptz, superseded_by_attachment_id uuid',
  assets:
    'id uuid, tenant_id uuid, title text, description text, original_filename text, mime text, size_bytes bigint, status text, owner_id uuid, created_at timestamptz, updated_at timestamptz, current_version integer, work_capture_id uuid, work_capture_slot_id uuid, deleted_at timestamptz, no_ai_usage boolean, read_only boolean',
  asset_sources:
    'asset_id uuid, source_parent_type text, source_parent_id uuid, source_provider text, source_object_id text',
  asset_versions:
    'id uuid, asset_id uuid, version_number integer, updated_at timestamptz, mime text, deleted_at timestamptz, created_by text, metadata jsonb, status text, checksum text',
  asset_text:
    'asset_version_id uuid, text_plain text, content_hash text, updated_at timestamptz, text_source text, coverage_status text, extraction_version text, metadata_json jsonb, content_identity text',
  object_ref:
    'id uuid, tenant_id uuid, object_type text, object_id uuid, no_ai_usage boolean, deleted_at timestamptz, privacy_flags jsonb, source_hash text, visibility_scope text',
  // Detail reads enrich an admitted message with speaker, pipeline and sender facts.
  email_message_speaker_view:
    'id uuid, tenant_id uuid, user_id uuid, source_account_id uuid, email_message_id uuid, source_hash text, segments_version int, segments_hash text, source_kind text, view_text text, view_hash text, observed_at timestamptz',
  email_message_segment:
    'id uuid, tenant_id uuid, view_id uuid, "index" int, kind text, start_char int, end_char int, text_hash text, author_email text, author_name text, author_role text, contact_ref text, sent_at timestamptz, via jsonb, confidence text, orig_message_id uuid, source_start int, source_end int, quoted boolean, links jsonb, reply_to_segment int, edit jsonb',
  email_qualification:
    'id uuid, tenant_id uuid, email_id uuid, gate_decision text, mailbox_context_json jsonb, processed_at timestamptz, created_at timestamptz, priority_hint text, trust_score numeric, relevance_hint_score numeric, reason_codes_json jsonb, auth_summary_json jsonb',
  email_index_classification:
    'tenant_id uuid, user_id uuid, email_message_id uuid, source_revision uuid, stage_facts jsonb, admission text, admission_reason text, decided_stage text, kind text, deal_direction text, offer_label text, offer_confidence numeric, is_inquiry boolean, inquiry_confidence numeric, confidence numeric, last_error_code text',
  email_payment_fact:
    'tenant_id uuid, email_message_id uuid, user_id uuid, source_hash text, kind text, amount_minor bigint, currency text, due_at date, counterparty text, reference text, assessed_at timestamptz',
  email_message_assessment:
    'tenant_id uuid, email_message_id uuid, user_id uuid, source_hash text, status text, important boolean, urgent boolean, reason text, needs_decision boolean, due_at timestamptz',
  email_lane_d_result:
    'id uuid, tenant_id uuid, email_id uuid, importance_band text, importance_score numeric, urgency_band text, urgency_score numeric, relationship_signals_json jsonb, decision_status text, processed_at timestamptz, created_at timestamptz',
  email_semantic:
    'id uuid, tenant_id uuid, email_id uuid, semantic_relevance_score numeric, route_decision text, created_at timestamptz',
  prepared_email_brief:
    'tenant_id uuid, user_id uuid, email_message_id uuid, priority_score numeric',
  prepared_feed_item:
    'tenant_id uuid, user_id uuid, hat_id uuid, source_type text, source_id uuid, rank_score numeric, importance_score numeric, urgency_score numeric, trust_score numeric, reasons jsonb, suggested_actions jsonb, prepared_at timestamptz',
  atomic_unit_evidence:
    'tenant_id uuid, workspace_key uuid, unit_id uuid, evidence_object_ref_id uuid, visibility_scope text',
  atomic_unit_trash:
    'tenant_id uuid, workspace_key uuid, unit_id uuid, deleted_at timestamptz',
  email_classification_correction:
    'id uuid, tenant_id uuid, email_id uuid, user_id uuid, actor_user_id uuid, field text, action text, value text, previous_value text, created_at timestamptz',
  email_reply_judgment:
    'id uuid, tenant_id uuid, user_id uuid, email_id uuid, source_hash text, state text, reason text, source text, evidence jsonb, revoked_at timestamptz, created_at timestamptz',
  user_notification:
    'id uuid, tenant_id uuid, user_id uuid, type text, dedupe_key text, entity_type text, entity_id uuid, resolved_at timestamptz, dismissed_at timestamptz',
  email_sender_policy:
    'id uuid, tenant_id uuid, user_id uuid, sender_email_norm text, created_by uuid, is_active boolean, action text',
  email_sender_policy_suggestion:
    'id uuid, tenant_id uuid, user_id uuid, sender_email_norm text, reviewed_by uuid, status text, suggested_action text, reviewed_at timestamptz',
  prepared_item_user_state:
    'tenant_id uuid, user_id uuid, source_type text, source_id uuid, hat_id uuid, state text, updated_at timestamptz',
  feed_item_feedback:
    'id uuid, tenant_id uuid, user_id uuid, source_type text, source_id uuid, feedback_kind text, created_at timestamptz',
  feed_item_score_override:
    'tenant_id uuid, user_id uuid, source_type text, source_id uuid, hat_id uuid, updated_from_feedback_id uuid, updated_by_user_id uuid, updated_at timestamptz, rank_override numeric, importance_override numeric, urgency_override numeric, trust_override numeric',
  learning_event:
    'id uuid, tenant_id uuid, actor_user_id uuid, event_family text, event_type text, target_id uuid, target_type text, hat_id uuid, features_json jsonb, created_at timestamptz',
  feed_learning_profile:
    'id uuid, tenant_id uuid, created_by_user_id uuid, profile_type text, status text, source_event_count int, weights_json jsonb, activated_at timestamptz',
  artifact_output: 'asset_version_id uuid, role text',
  asset_entity_links: 'asset_id uuid, entity_id uuid, entity_type text',
  chat_upload_draft: 'tenant_id uuid, asset_id uuid, thread_id uuid',
  chat_messages: 'id uuid, thread_id uuid',
  chat_threads: 'id uuid, tenant_id uuid, visibility text, owner_user_id uuid, assigned_agent_id uuid',
  chat_message_attachments: 'tenant_id uuid, message_id uuid, type text, ref_id uuid',
  agent_session:
    'id uuid, tenant_id uuid, session_type text, source_entity_type text, source_entity_id uuid',
  agent_session_step:
    'run_id uuid, tool_key text, normalized_input_json jsonb, input_json jsonb, result_json jsonb, session_id uuid, tenant_id uuid, result_status text, created_at timestamptz, step_index integer',
} as const
type Fixture = Record<keyof typeof COLUMNS, Array<Record<string, unknown>>>

function fixture(value: unknown = { owners: { [OWNER]: [READER] } }): Fixture {
  const base = { tenant_id: TENANT, user_id: OWNER, source_account_id: ACCOUNT }
  return {
    integration_account: [
      {
        id: ACCOUNT,
        tenant_id: TENANT,
        user_id: OWNER,
        status: 'active',
        provider: 'google',
        account_email: 'owner@example.invalid',
        enabled_products: { mail: true },
        heartbeat_sync_enabled: false,
        capabilities: {},
      },
    ],
    // The health check tests only whether a matching credential kind is present.
    integration_secret: [{ integration_account_id: ACCOUNT, secret_kind: 'oauth2' }],
    sync_run: [],
    user_settings: [],
    user_profiles: [OWNER, READER, THIRD]
      .map((user_id, index) => ({
        id: `70000000-0000-4000-8000-00000000000${index + 1}`,
        user_id,
        tenant_id: TENANT,
      }))
      .concat([{ id: OUTSIDER, user_id: OUTSIDER, tenant_id: OTHER_TENANT }]),
    tenant_settings:
      value === undefined
        ? []
        : [{ tenant_id: TENANT, key: MAILBOX_READ_GRANTS_SETTING_KEY, value }],
    email_message: [
      {
        id: MESSAGE,
        ...base,
        body_clean_text: 'Private source text.',
        updated_at: '2026-10-13T00:00:00Z',
        source_provider: 'google',
        source_object_id: 'synthetic-message',
        message_kind: 'received',
        direction: 'inbound',
        provider_state: 'active',
        flags: {},
        raw: {},
        body_html: '',
        deleted_at: null,
      },
    ],
    email_thread: [{ id: MESSAGE, ...base }],
    thread_participant: [],
    mailbox_identity_profile: [],
    email_attachment: [{ id: ATTACHMENT, ...base, email_message_id: MESSAGE, asset_id: ASSET }],
    assets: [
      {
        id: ASSET,
        tenant_id: TENANT,
        title: 'Private PDF',
        description: '',
        original_filename: 'mail.pdf',
        mime: 'application/pdf',
        size_bytes: 100,
        status: 'ready',
        owner_id: OWNER,
        created_at: '2026-10-13T00:00:00Z',
        updated_at: '2026-10-13T00:00:00Z',
        current_version: 1,
        work_capture_id: null,
        deleted_at: null,
        no_ai_usage: false,
      },
    ],
    asset_sources: [],
    asset_versions: [
      {
        id: VERSION,
        asset_id: ASSET,
        version_number: 1,
        updated_at: '2026-10-13T00:00:00Z',
        mime: 'application/pdf',
        deleted_at: null,
        created_by: null,
      },
    ],
    asset_text: [
      {
        asset_version_id: VERSION,
        text_plain: 'Attachment text.',
        content_hash: 'synthetic-hash',
        updated_at: '2026-10-13T00:00:00Z',
        text_source: 'pdf',
        coverage_status: 'complete',
        extraction_version: 'test',
      },
    ],
    object_ref: [],
    email_message_speaker_view: [],
    email_message_segment: [],
    email_qualification: [],
    email_index_classification: [],
    email_payment_fact: [],
    email_message_assessment: [],
    email_lane_d_result: [],
    email_semantic: [],
    prepared_email_brief: [],
    prepared_feed_item: [],
    atomic_unit_evidence: [],
    atomic_unit_trash: [],
    email_classification_correction: [],
    email_reply_judgment: [],
    user_notification: [],
    email_sender_policy: [],
    email_sender_policy_suggestion: [],
    prepared_item_user_state: [],
    feed_item_feedback: [],
    feed_item_score_override: [],
    learning_event: [],
    feed_learning_profile: [],
    artifact_output: [],
    asset_entity_links: [],
    chat_upload_draft: [],
    chat_messages: [],
    chat_threads: [{ id: MESSAGE, tenant_id: TENANT, visibility: 'private' }],
    chat_message_attachments: [],
    agent_session: [],
    agent_session_step: [],
  }
}

const isolatedUrl = process.env.SARA_MAILBOX_GRANT_SQL_TEST_URL
if (!isolatedUrl) {
  console.warn(
    'MAILBOX GRANT SQL DENY POLES NOT RUN: SARA_MAILBOX_GRANT_SQL_TEST_URL is missing; an ordinary green unit run is not grant/third-user/revoked/write-deny/other-tenant SQL proof.'
  )
  it.skip('SQL grant/third-user/revoked/write-deny/other-tenant poles SKIPPED: provide SARA_MAILBOX_GRANT_SQL_TEST_URL for the existing isolated 127.0.0.1:25432/sara_test_base (no setup)', () => {})
}
describe.skipIf(!isolatedUrl)(
  'mailbox read grant — actual PostgreSQL, read-only CTE fixtures',
  () => {
    let client: Client
    beforeAll(async () => {
      const url = new URL(isolatedUrl!)
      if (
        url.hostname !== '127.0.0.1' ||
        url.port !== '25432' ||
        url.pathname !== '/sara_test_base'
      ) {
        throw new Error(
          'This proof requires the existing isolated test instance; no live database is accepted.'
        )
      }
      client = new Client({
        connectionString: isolatedUrl,
        options: '-c default_transaction_read_only=on',
      })
      await client.connect()
      const identity = await client.query(
        "SELECT current_database() AS db, current_setting('transaction_read_only') AS readonly, identity FROM public.sara_test_server_identity WHERE singleton"
      )
      expect(identity.rows).toEqual([
        { db: 'sara_test_base', readonly: 'on', identity: 'sara-local-postgres-test-v1' },
      ])
    })
    afterAll(async () => {
      await client?.end()
    })

    function fixtureDb(
      state: Fixture,
      options: {
        beforeQuery?: (query: CompiledQuery) => void
        sparseCandidates?: Array<{ message_id: string; sparse_score: number }>
      } = {}
    ) {
      const statements: CompiledQuery[] = []
      const connection: DatabaseConnection = {
        async executeQuery<R>(query: CompiledQuery) {
          statements.push(query)
          options.beforeQuery?.(query)
          // Existing gateway transaction timeout settings are not relevant to fixture data.
          if (query.sql.includes('set_config(')) return { rows: [] as R[] }
          if (query.sql.includes('public.sara_email_sparse_candidate_page_lookup(')) {
            if (!options.sparseCandidates)
              throw new Error(
                'Sparse function must be explicitly stubbed; CTE fixtures cannot enter a stored function.'
              )
            // Only the stored candidate-function result is stubbed; scope resolution and row
            // hydration still execute their actual SQL against read-only PostgreSQL CTE fixtures.
            return { rows: options.sparseCandidates as R[] }
          }
          // Remove leading annotations of these reads only. Scan the full original for mutations.
          let statement = query.sql.replace(
            /^(?:\s*\/\* (?:named_plan:(?:chat_mailbox_scope_v1|email_attachment_detail_v1|speaker_view_current_v1)|proactive_mail_assessment_page|b_sender_signals_v2|repo:email_message\.b_sender_signals) \*\/)+(?:\s*--[^\r\n]*\r?\n)*/u,
            ''
          )
          if (
            !/^\s*(?:SELECT|WITH)\b/i.test(statement) ||
            /\b(?:INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|TRUNCATE)\b/i.test(query.sql)
          ) {
            throw new Error('The read-only grant proof cannot execute mutations.')
          }
          // The identity-only database has no legacy provider functions or provider enum.
          // Every fixture mail already has both materialized fields. Keep the actual CASE
          // conditions (including deletion checks), omitting only their unreachable ELSE.
          if (statement.includes('public.email_message_effective_')) {
            if (state.email_message.some(row =>
              typeof row.message_kind !== 'string' || !['received', 'sent', 'draft', 'sara_draft'].includes(row.message_kind)
              || typeof row.provider_state !== 'string' || !['active', 'draft', 'deleted'].includes(row.provider_state)
            ))
              throw new Error('Legacy message metadata is outside this materialized mail fixture.')
            const aliases = new Set(Array.from(
              statement.matchAll(/public\.email_message_effective_kind_v1\(\s*"(\w+)"\."message_kind"/gu),
              match => match[1]
            ))
            for (const alias of aliases) {
              for (const expression of [emailMessageProviderStateSql(alias), emailMessageKindSql(alias)]) {
                const compiled = expression.compile(db)
                const legacy = compiled.sql.indexOf('ELSE public.email_message_effective_')
                if (legacy >= 0 && !compiled.parameters.length) {
                  statement = statement.replaceAll(compiled.sql, compiled.sql.slice(0, legacy) + 'END')
                }
              }
            }
          }
          const parameters = [...query.parameters]
          const ctes = Object.entries(COLUMNS).map(([table, columns]) => {
            statement = statement
              .replace(new RegExp(`public\\.${table}\\b`, 'g'), `"fixture_${table}"`)
              .replaceAll(`"${table}"`, `"fixture_${table}"`)
              .replace(new RegExp(`\\b(FROM|JOIN)\\s+${table}\\b`, 'gi'), `$1 "fixture_${table}"`)
            parameters.push(JSON.stringify(state[table as keyof Fixture]))
            return `"fixture_${table}" AS (SELECT * FROM jsonb_to_recordset($${parameters.length}::jsonb) AS r(${columns}))`
          })
          if (statement.includes('public.can_read_work_capture_attachment_v1')) {
            if (state.assets.some((asset) => asset.work_capture_id !== null)) {
              throw new Error('Work capture grants are outside these mail-only fixtures.')
            }
            // The existing capture-policy OR arm cannot affect these ordinary mail assets
            // (work_capture_id IS NULL). This isolated base predates that unrelated function.
            // No function/schema is installed; its unreachable arm is FALSE in this proof.
            statement = statement.replace(
              /public\.can_read_work_capture_attachment_v1\([^()]*\)/g,
              'FALSE'
            )
          }
          if (/\bpublic\./i.test(statement))
            throw new Error('Unmapped real table in grant fixture proof.')
          const fixtureStatement = /^\s*WITH\s/i.test(statement)
            ? statement.replace(/^\s*WITH\s/i, `WITH ${ctes.join(', ')}, `)
            : `WITH ${ctes.join(', ')} ${statement}`
          const result = await client.query(fixtureStatement, parameters)
          return { rows: result.rows as R[] }
        },
        // eslint-disable-next-line require-yield
        async *streamQuery() {
          throw new Error('No streaming in this proof.')
        },
      }
      const driver: Driver = {
        async init() {},
        async acquireConnection() {
          return connection
        },
        async beginTransaction() {},
        async commitTransaction() {},
        async rollbackTransaction() {},
        async releaseConnection() {},
        async destroy() {},
      }
      const db = new Kysely<Database>({
        dialect: {
          createAdapter: () => new PostgresAdapter(),
          createDriver: () => driver,
          createIntrospector: (instance) => new PostgresIntrospector(instance),
          createQueryCompiler: () => new PostgresQueryCompiler(),
        },
      })
      return { db, statements }
    }

    async function attachmentRows(db: Kysely<Database>, actor: string) {
      const access = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: actor,
      })
      return (
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(
            mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, access)
          )
          .execute()
      ).map((row) => row.id)
    }

    function canonicalMailFixture(): Fixture {
      const state = fixture()
      Object.assign(state.email_message[0], {
        thread_id: MESSAGE,
        subject: 'Synthetic topic',
        from_email_norm: 'sender@example.invalid',
        direction: 'inbound',
        received_at: '2026-10-12T06:33:31Z',
        ingested_at: '2026-10-12T06:33:32Z',
        has_attachments: false,
        is_auto_generated: false,
        search_vector: "'synthetic':1 'topic':2",
        spam_state: 'ham',
        raw_headers: {},
      })
      Object.assign(state.email_thread[0], {
        subject_norm: 'Synthetic topic',
        last_message_at: '2026-10-12T06:33:31Z',
        message_count: 1,
      })
      state.thread_participant = [
        {
          tenant_id: TENANT,
          thread_id: MESSAGE,
          email_norm: 'sender@example.invalid',
          role: 'from',
          message_count: 1,
        },
      ]
      Object.assign(state.email_attachment[0], {
        asset_version_id: VERSION,
        filename: 'one.pdf',
        mime_type: 'application/pdf',
        size_bytes: 100,
        dam_ingest_status: 'ready',
        is_inline: false,
      })
      state.asset_versions[0].status = 'ready'
      const secondAsset = '50000000-0000-4000-8000-000000000002'
      const secondVersion = '60000000-0000-4000-8000-000000000002'
      state.assets.push({ ...state.assets[0], id: secondAsset })
      state.asset_versions.push({
        ...state.asset_versions[0],
        id: secondVersion,
        asset_id: secondAsset,
      })
      state.asset_text.push({ ...state.asset_text[0], asset_version_id: secondVersion })
      state.email_attachment.push({
        ...state.email_attachment[0],
        id: '40000000-0000-4000-8000-000000000002',
        asset_id: secondAsset,
        asset_version_id: secondVersion,
        filename: 'two.pdf',
      })
      return state
    }

    function mailReadInput(userId: string, tenantId = TENANT): EmailWorkspaceReadInput {
      return {
        domain: 'email',
        tenantId,
        userId,
        question: 'Read the synthetic sender mail.',
        answerContract: 'fact',
        participants: [{ email: 'sender@example.invalid', role: 'sender' }],
        direction: 'inbound',
        dateRange: { from: '2026-10-12T00:00:00Z', to: '2026-10-12T23:59:59Z' },
        count: 10,
        orderBy: 'newest_first',
      }
    }

    function canonicalGateway(db: Kysely<Database>) {
      // The speaker display normally reads the workspace's own addresses through a
      // global service. Keep that lookup on the viewer's synthetic accounts as well.
      const addresses = vi.spyOn(ownIdentityService, 'getAddressRoles').mockImplementation(
        async (tenantId, userId) => {
          const accounts = await db.selectFrom('integration_account').select('account_email')
            .where('tenant_id', '=', tenantId).where('user_id', '=', userId)
            .where('deleted_at', 'is', null).execute()
          return new Map(accounts.flatMap(row => row.account_email ? [[row.account_email, 'own'] as const] : []))
        }
      )
      onTestFinished(() => addresses.mockRestore())
      return new EmailRetrievalGatewayService(
        db,
        {
          getCoverageSnapshot: async () => ({
            schema: 'sara.email-intelligence.coverage.v1' as const,
            available: true,
            measurement_status: 'measured' as const,
            message_count: 1,
            rspamd_scanned_count: 0,
            gate_completed_count: 0,
            semantic_completed_count: 0,
            prepared_signal_count: 0,
            configured_mailbox_count: 1,
            active_owned_reply_identity_count: 0,
            unavailable_reason: null,
          }),
        },
        async () => 'synthetic-mail-read-cursor-secret'
      )
    }

    it('canonical email adapter reads identical sender/date/direction data for owner and grantee with zero own accounts', async () => {
      const state = canonicalMailFixture()
      expect(state.integration_account.filter((row) => row.user_id === READER)).toEqual([])
      const { db, statements } = fixtureDb(state)
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      const owner = await adapter.read(mailReadInput(OWNER))
      const grantee = await adapter.read(mailReadInput(READER))
      expect(owner.records).toHaveLength(1)
      expect(grantee.records).toEqual(owner.records)
      expect(grantee.meta.query_shape).toBe('email.sender_recency')
      const sourceQuery = statements
        .filter((q) => q.sql.includes('SELECT em.id, em.thread_id'))
        .at(-1)!
      expect(sourceQuery.sql).toContain('mailbox_read_setting')
      expect(sourceQuery.sql).toContain('readable_mailbox.user_id = "em"."user_id"')
      expect(sourceQuery.parameters).toContain(READER)
      expect(sourceQuery.parameters).toContain('inbound')
      expect(
        sourceQuery.parameters.filter((p) => p instanceof Date).map((p) => p.toISOString())
      ).toEqual(['2026-10-12T00:00:00.000Z', '2026-10-12T23:59:59.000Z'])
      expect(
        (await adapter.read({ ...mailReadInput(READER), direction: 'outbound' })).records
      ).toEqual([])
      expect(
        (
          await adapter.read({
            ...mailReadInput(READER),
            dateRange: { from: '2026-10-13T00:00:00Z' },
          })
        ).records
      ).toEqual([])
    })

    it('canonical email adapter detail returns both PDF asset links despite has_attachments=false', async () => {
      const { db } = fixtureDb(canonicalMailFixture())
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      const detail = (userId: string): EmailWorkspaceReadInput => ({
        domain: 'email',
        tenantId: TENANT,
        userId,
        question: 'Read this synthetic message.',
        answerContract: 'fact',
        count: 10,
        readMode: 'detail',
        recordRef: `email_message:${MESSAGE}`,
      })
      const owner = await adapter.read(detail(OWNER))
      const grantee = await adapter.read(detail(READER))
      expect(grantee.records).toEqual(owner.records)
      expect(grantee.records).toHaveLength(1)
      expect(grantee.records[0].attachments).toEqual([
        expect.objectContaining({
          filename: 'one.pdf',
          asset_ref: `asset:${ASSET}`,
          has_extracted_text: true,
        }),
        expect.objectContaining({
          filename: 'two.pdf',
          asset_ref: 'asset:50000000-0000-4000-8000-000000000002',
          has_extracted_text: true,
        }),
      ])
    })

    it('canonical email adapter denies third, revoked and other-tenant source reads without opening message children', async () => {
      const state = canonicalMailFixture()
      const { db, statements } = fixtureDb(state)
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      const deny = async (userId: string, tenantId = TENANT) => {
        const start = statements.length
        expect((await adapter.read(mailReadInput(userId, tenantId))).records).toEqual([])
        expect(
          (
            await adapter.read({
              domain: 'email',
              tenantId,
              userId,
              question: 'Read synthetic detail.',
              answerContract: 'fact',
              count: 10,
              readMode: 'detail',
              recordRef: `email_message:${MESSAGE}`,
            })
          ).records
        ).toEqual([])
        expect(
          statements
            .slice(start)
            .some(
              (q) =>
                q.sql.includes('FROM public.email_message em') ||
                q.sql.includes('FROM public.email_attachment ea')
            )
        ).toBe(false)
      }
      await deny(THIRD)
      await deny(READER, OTHER_TENANT)
      expect((await adapter.read(mailReadInput(READER))).records).toHaveLength(1)
      state.tenant_settings = []
      await deny(READER)
      expect((await adapter.read(mailReadInput(OWNER))).records).toHaveLength(1)
    })

    it('canonical email source SELECT rechecks a grant revoked after account enumeration', async () => {
      const state = canonicalMailFixture()
      const { db } = fixtureDb(state, {
        beforeQuery: (q) => {
          if (q.sql.includes('SELECT em.id, em.thread_id')) state.tenant_settings = []
        },
      })
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      expect((await adapter.read(mailReadInput(READER))).records).toEqual([])
    })

    it('canonical participant-thread adapter uses the same granted account scope', async () => {
      const { db } = fixtureDb(canonicalMailFixture())
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      const input = {
        ...mailReadInput(READER),
        answerContract: 'verify' as const,
        direction: undefined,
        dateRange: undefined,
      }
      const grantee = await adapter.read(input)
      const owner = await adapter.read({ ...input, userId: OWNER })
      expect(grantee.records).toHaveLength(1)
      expect(grantee.records).toEqual(owner.records)
    })

    it('canonical ranked adapter sends granted account ids to the existing candidate function before real SQL hydration', async () => {
      const state = canonicalMailFixture()
      const { db, statements } = fixtureDb(state, {
        sparseCandidates: [{ message_id: MESSAGE, sparse_score: 1 }],
      })
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      const input = {
        ...mailReadInput(READER),
        answerContract: 'research' as const,
        participants: [],
        topicTerms: ['synthetic topic'],
      }
      expect((await adapter.read(input)).records).toHaveLength(1)
      const candidates = statements.find((q) =>
        q.sql.includes('public.sara_email_sparse_candidate_page_lookup(')
      )!
      expect(candidates.parameters).toContain(ACCOUNT)
      expect(candidates.parameters).not.toContain(READER)
      expect(candidates.parameters).toContain('inbound')
      expect(
        candidates.parameters.filter((p) => p instanceof Date).map((p) => p.toISOString())
      ).toEqual(['2026-10-12T00:00:00.000Z', '2026-10-12T23:59:59.000Z'])
      const prior = statements.length
      expect((await adapter.read({ ...input, userId: THIRD })).records).toEqual([])
      expect(
        statements
          .slice(prior)
          .some((q) => q.sql.includes('sara_email_sparse_candidate_page_lookup('))
      ).toBe(false)
      state.tenant_settings = []
      expect((await adapter.read(input)).records).toEqual([])
    })

    it('canonical ranked hydration refuses a grant revoked after candidate account capture', async () => {
      const state = canonicalMailFixture()
      const { db } = fixtureDb(state, {
        sparseCandidates: [{ message_id: MESSAGE, sparse_score: 1 }],
        beforeQuery: (q) => {
          if (q.sql.includes('public.sara_email_sparse_candidate_page_lookup('))
            state.tenant_settings = []
        },
      })
      const adapter = new EmailReadAdapter(canonicalGateway(db))
      expect(
        (
          await adapter.read({
            ...mailReadInput(READER),
            answerContract: 'research',
            participants: [],
            topicTerms: ['synthetic topic'],
          })
        ).records
      ).toEqual([])
    })

    it('defaults to owner-only and rejects a missing actor', async () => {
      const state = fixture()
      state.tenant_settings = []
      const { db } = fixtureDb(state)
      expect(await attachmentRows(db, OWNER)).toEqual([ASSET])
      expect(await attachmentRows(db, READER)).toEqual([])
      expect(await attachmentRows(db, THIRD)).toEqual([])
      expect(
        await resolvePreparedObjectMailboxAccess(db, { use: 'reading', tenantId: TENANT, userId: null })
      ).toMatchObject({ hasActiveMailbox: false, mailboxOwnerUserId: null })
    })

    it('allows the grantee to read owner mail, threads, attachments, and the attachment asset', async () => {
      const { db } = fixtureDb(fixture())
      const scope = await resolveMailboxReadScope(db, { tenantId: TENANT, userId: READER })
      expect(scope.sourceAccountIds).toEqual([ACCOUNT])
      for (const table of ['email_message', 'email_thread', 'email_attachment'] as const) {
        const rows = (
          await sql<{
            id: string
          }>`SELECT s.id FROM ${sql.table(table)} s WHERE ${mailboxReadPredicate(scope, 's')}`.execute(
            db
          )
        ).rows
        expect(rows).toHaveLength(1)
      }
      expect(await attachmentRows(db, READER)).toEqual([ASSET])
      expect(await attachmentRows(db, THIRD)).toEqual([])
      expect(
        (await resolveMailboxReadScope(db, { tenantId: TENANT, userId: THIRD })).readable
      ).toBe(false)
    })

    it.each(['email_message', 'email_attachment'])(
      'honors %s asset provenance when the direct attachment link is absent',
      async (parentType) => {
        const state = fixture()
        state.email_attachment[0].asset_id = null
        state.asset_sources = [
          {
            asset_id: ASSET,
            source_parent_type: parentType,
            source_parent_id: parentType === 'email_message' ? MESSAGE : ATTACHMENT,
          },
        ]
        const { db } = fixtureDb(state)
        expect(await attachmentRows(db, READER)).toEqual([ASSET])
        expect(await attachmentRows(db, THIRD)).toEqual([])
      }
    )

    it('revokes on the next statement even when the prepared access or read scope is retained', async () => {
      const state = fixture()
      const { db } = fixtureDb(state)
      const access = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: READER,
      })
      const scope = await resolveMailboxReadScope(db, { tenantId: TENANT, userId: READER })
      const gateway = new EmailRetrievalGatewayService(db)
      expect(
        await gateway.readMessageEvidenceBacking({
          tenantId: TENANT,
          userId: READER,
          messageRef: `email_message:${MESSAGE}`,
        })
      ).not.toBeNull()
      state.tenant_settings[0].value = { owners: { [OWNER]: [] } }
      expect(
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(
            mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, access)
          )
          .execute()
      ).toEqual([])
      expect(
        await db
          .selectFrom('email_message as em')
          .select('em.id')
          .where(mailboxReadPredicate(scope, 'em'))
          .execute()
      ).toEqual([])
      expect(
        await gateway.readMessageEvidenceBacking({
          tenantId: TENANT,
          userId: READER,
          messageRef: `email_message:${MESSAGE}`,
        })
      ).toBeNull()
      expect(
        (await resolvePreparedObjectMailboxAccess(db, { use: 'reading', tenantId: TENANT, userId: READER }))
          .hasActiveMailbox
      ).toBe(false)
      expect(await attachmentRows(db, OWNER)).toEqual([ASSET])
    })

    it('rejects cross-tenant grantees, foreign settings, and a source whose owner mismatches its mailbox', async () => {
      const state = fixture({ owners: { [OWNER]: [OUTSIDER, READER] } })
      const { db } = fixtureDb(state)
      expect(await attachmentRows(db, OUTSIDER)).toEqual([])
      state.tenant_settings[0].tenant_id = OTHER_TENANT
      expect(await attachmentRows(db, READER)).toEqual([])
      state.tenant_settings[0].tenant_id = TENANT
      state.email_message[0].user_id = THIRD
      expect(await attachmentRows(db, READER)).toEqual([])
      state.email_message[0].user_id = OWNER
      expect(
        (await resolveMailboxReadScope(db, { tenantId: OTHER_TENANT, userId: READER })).readable
      ).toBe(false)
    })

    it.each(['paused', 'error', 'revoked'])(
      'keeps the owner reading stored mail of a %s mailbox, never the grantee or another member',
      async (status) => {
        const state = fixture()
        state.integration_account[0].status = status
        const { db } = fixtureDb(state)
        expect(await attachmentRows(db, OWNER)).toEqual([ASSET])
        expect((await resolveMailboxReadScope(db, { tenantId: TENANT, userId: OWNER })).readable).toBe(true)
        expect((await resolveMailboxOwnerScope(db, { tenantId: TENANT, userId: OWNER })).readable).toBe(true)
        for (const other of [READER, THIRD]) {
          expect(await attachmentRows(db, other)).toEqual([])
          expect((await resolveMailboxReadScope(db, { tenantId: TENANT, userId: other })).readable).toBe(false)
        }
      }
    )

    it.each([
      ['removed mail (mail_archive)', { capabilities: { mail_archive: {} } }],
      ['a deleted account', { deleted_at: '2026-12-01T00:00:00Z' }],
    ])('does not read %s, also for its owner', async (_name, account) => {
      const state = fixture()
      Object.assign(state.integration_account[0], { status: 'revoked' }, account)
      const { db } = fixtureDb(state)
      expect(await attachmentRows(db, OWNER)).toEqual([])
      expect((await resolveMailboxReadScope(db, { tenantId: TENANT, userId: OWNER })).readable).toBe(false)
    })

    it.each([
      null,
      {},
      { owners: {} },
      { owners: { [OWNER]: READER } },
      { owners: { [OWNER]: { [READER]: true } } },
      { owners: { [OWNER]: [[READER]] } },
    ])('fails closed for malformed or empty settings %j', async (value) => {
      const { db } = fixtureDb(fixture(value))
      expect(await attachmentRows(db, READER)).toEqual([])
      expect(await attachmentRows(db, OWNER)).toEqual([ASSET])
    })

    it('uses the grant in workspace document detail and presentation source acceptance', async () => {
      const { db } = fixtureDb(fixture())
      const document = await new WorkspaceDocumentReadGateway(db).detail({
        tenantId: TENANT,
        userId: READER,
        recordRef: `asset:${ASSET}`,
      } as never)
      expect(JSON.stringify(document)).toContain('Attachment text.')
      await expect(
        new WorkspaceDocumentReadGateway(db).detail({
          tenantId: TENANT,
          userId: THIRD,
          recordRef: `asset:${ASSET}`,
        } as never)
      ).rejects.toMatchObject({ code: 'not_found' })
      const { createAudioPresentationDeps } = await import('./audio-presentation/audioPresentationRuntime')
      const deps = createAudioPresentationDeps(db)
      expect(
        await deps.describeSourceAsset!({ tenantId: TENANT, userId: READER, assetId: ASSET })
      ).toMatchObject({ name: 'Private PDF' })
      await expect(
        deps.describeSourceAsset!({ tenantId: TENANT, userId: THIRD, assetId: ASSET })
      ).rejects.toMatchObject({ code: 'ASSET_NOT_FOUND' })
      const access = await resolveAssetAccess({ db, input: { tenantId: TENANT, userId: READER } })
      expect(
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(assetAccessFilter('a', access))
          .execute()
      ).toHaveLength(1)
    })

    it('resolves conversation files for a private granted read, withholds them from shared chats, and honors revocation', async () => {
      // Removed with the old chat context (aca2495e27). Loaded here, so only this case tells it.
      const { loadConversationFiles } = await import('../ai-employees/canonical/sources/chat/context')
      const state = fixture()
      const { db } = fixtureDb(state)
      const input = {
        db,
        tenantId: TENANT,
        threadId: MESSAGE,
        userId: READER,
        disabledRunIds: new Set<string>(),
        messages: [
          {
            id: MESSAGE,
            role: 'user',
            used_snippets: [{ type: 'chat_uploads', uploaded_assets: [{ asset_id: ASSET }] }],
          },
        ] as never,
      }
      expect(await loadConversationFiles(input)).toMatchObject({
        status: 'available',
        files: [{ asset_id: ASSET }],
      })
      state.chat_threads[0].visibility = 'tenant'
      expect(await loadConversationFiles(input)).toMatchObject({ status: 'available', files: [] })
      const shared = await resolveAssetAccess({
        db,
        input: { tenantId: TENANT, userId: READER, runtime: { chatThreadId: MESSAGE } },
      })
      expect(shared.hasActiveMailbox).toBe(false)
      expect(
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(assetAccessFilter('a', shared))
          .execute()
      ).toEqual([])
      state.chat_threads[0].visibility = 'private'
      state.tenant_settings[0].value = { owners: { [OWNER]: [] } }
      expect(await loadConversationFiles(input)).toMatchObject({ status: 'available', files: [] })
    })

    it('marks token authority inside the source statement only for a grant-dependent read', async () => {
      const { db } = fixtureDb(fixture())
      for (const [actor, required] of [
        [READER, true],
        [OWNER, false],
      ] as const) {
        const access = await resolvePreparedObjectMailboxAccess(db, {
          use: 'reading',
          tenantId: TENANT,
          userId: actor,
        })
        const rows = await db
          .selectFrom('assets as a')
          .select(
            mailAttachmentAssetGrantRequiredFlag(
              { tenantId: 'a.tenant_id', assetId: 'a.id' },
              access
            ).as('grant_required')
          )
          .where(
            mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, access)
          )
          .execute()
        expect(rows).toEqual([{ grant_required: required }])
      }
    })

    it('keeps mutation access owner-only before work even when the grantee owns another mailbox', async () => {
      const state = fixture()
      state.integration_account.push({
        ...state.integration_account[0],
        id: VERSION,
        user_id: READER,
      })
      const { db } = fixtureDb(state)
      const access = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: READER,
        allowReadGrants: false,
      })
      expect(access.hasActiveMailbox).toBe(true)
      expect(
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(
            mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, access)
          )
          .execute()
      ).toEqual([])
      const owner = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: OWNER,
        allowReadGrants: false,
      })
      expect(
        await db
          .selectFrom('assets as a')
          .select('a.id')
          .where(
            mailAttachmentAssetAccessPredicate({ tenantId: 'a.tenant_id', assetId: 'a.id' }, owner)
          )
          .execute()
      ).toHaveLength(1)
    })

    it('keeps writableAssetId owner-only even when a granted read access object is supplied', async () => {
      const { db } = fixtureDb(fixture())
      const access = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: READER,
      })
      expect(access.hasActiveMailbox).toBe(true)
      const service = new AssetService(db) as unknown as {
        writableAssetId(
          tenantId: string,
          assetId: string,
          access: PreparedObjectMailboxAccess
        ): { execute(): Promise<unknown[]> }
      }
      expect(await service.writableAssetId(TENANT, ASSET, access).execute()).toEqual([])
      const owner = await resolvePreparedObjectMailboxAccess(db, {
        use: 'reading',
        tenantId: TENANT,
        userId: OWNER,
      })
      expect(await service.writableAssetId(TENANT, ASSET, owner).execute()).toHaveLength(1)
    })

    it.each([
      'updateAsset',
      'createVersionUpload',
      'softDeleteAsset',
      'softDeleteVersion',
    ] as const)(
      'refuses %s at owner-only preflight without storage or a mutation query',
      async (method) => {
        const { db, statements } = fixtureDb(fixture())
        const access = await resolvePreparedObjectMailboxAccess(db, {
          use: 'reading',
          tenantId: TENANT,
          userId: READER,
          allowReadGrants: false,
        })
        const service = new AssetService(db)
        const input = {
          tenant_id: TENANT,
          actor_id: READER,
          asset_id: ASSET,
          mailbox_access: access,
          title: 'overwrite',
          filename: 'replacement.pdf',
          mime: 'application/pdf',
          size: 100,
          version_number: 1,
        }
        await expect(service[method](input)).rejects.toMatchObject({ code: 'NOT_FOUND' })
        expect(
          statements.some((query) => /^(?:insert|update|delete)\b/i.test(query.sql.trim()))
        ).toBe(false)
      }
    )

    it('keeps owner scope, outbound sender selection, and integration ownership closed to a grantee', async () => {
      const { db } = fixtureDb(fixture())
      expect(
        (await resolveMailboxOwnerScope(db, { tenantId: TENANT, userId: READER })).readable
      ).toBe(false)
      const drafts = new OutboundDraftService() as unknown as {
        sender(
          db: Kysely<Database>,
          actor: { tenantId: string; userId: string },
          id: string
        ): Promise<unknown>
      }
      await expect(
        drafts.sender(db, { tenantId: TENANT, userId: READER }, ACCOUNT)
      ).rejects.toMatchObject({ code: 'SENDER_NOT_PERMITTED' })
      expect(await drafts.sender(db, { tenantId: TENANT, userId: OWNER }, ACCOUNT)).toMatchObject({
        id: ACCOUNT,
      })
      const integrations = new IntegrationAccountService()
      Object.assign(integrations, { db })
      expect(await integrations.getActiveAccount(TENANT, READER, 'google', ACCOUNT)).toBeNull()
    })
  }
)

it('does not expose a generic setting mutation that could self-grant another owner mailbox', async () => {
  const db = {
    transaction() {
      throw new Error('No database statement is allowed for this key.')
    },
  } as never
  const service = new TenantSettingsService(db)
  await expect(
    service.upsertSetting({
      tenantId: TENANT,
      key: MAILBOX_READ_GRANTS_SETTING_KEY,
      value: { owners: { [OWNER]: [READER] } },
      actorId: READER,
    })
  ).rejects.toMatchObject({ code: 'SETTING_NOT_REGISTERED' })
})
