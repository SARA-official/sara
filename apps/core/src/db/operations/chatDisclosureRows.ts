// A proof belongs to one assembled input. The first read runs on its registered
// snapshot. Later reads use exactly the same lookup sets, under invoker RLS.
// No version of a row that was present can match its absence (including an
// RLS disappearance). A negative lookup is represented by the empty set.
import { sql, type Kysely, type RawBuilder } from 'kysely'
import type { Database } from '../../config/database'
import { instructionCounters, sameInstructionCounters } from '../../ai-runtime/RuntimeConfigurationRevision'
import { TENANT_WORKSPACE_KEY } from '../../services/atomic-units/AtomicUnitStoreDomain'
import { proactiveThreadVisibility } from '../../services/ProactivePrivacy'
import { parentMailIds } from '../../services/read-adapters/documentReadSelectors'
import { readKnowledge } from '../repositories/knowledgeRead'
import { withheldNoteIdsSql } from '../repositories/atomicUnitDerivedSourceVisibility'
import { nameableRows } from './chatRecordRights'
import { versionedOrigins } from './knowledgeOriginals'
import { withKeptPlan } from './keptPlan'
import { onConnectionWithPlan } from '../../config/tenant-context-pool'

export const DISCLOSURE_PLAN = 'chat_disclosure_rows_v1'
import { chatTurnOwnership, type ChatSourceKey } from './chatSource'
import { runEndNotice } from './runEndNotice'

/** A help article is part of the release. What the others rest on is named beside them. */
export const withoutRow = /^(?:(?:https?|product_help|chat_run_answer|chat_run|chat_turn|background_action):|own_background_work$)/

/** Kinds whose readers use nothing but rows that the statement below holds a version of. A kind that is not
 * listed here, or a listed record without any row there, is always asked by its own reader again. */
export const versionedKinds = /^(calendar|chat_message|chat_thread|email_message|email_attachment|email_thread|asset_version|task|company|note|person|contact|calendar_event|initiative|asset|board|task_board|record_type|custom_entity_record|hat|agent|user|user_profile|note_folder|outbound_draft|routine|automation_run|notification|b_result|dev_ledger_event):/

/** Rows a reader used besides the record itself, compared like a record of its own: the text of a note, the mail
 * or appointment behind a deletion by the sync, the outputs or the card of an artifact, and the step that read a page of the web. */
export const basis = { noteText: 'note_text', gone: 'gone_source', artifact: 'artifact_revision', card: 'artifact_card',
  page: 'read_page', background: 'background_binding' } as const

export type DisclosureVersions = {
  source: string | null
  messages: string
  /** The same without the current question, whose own rows can still be written while its turn runs. */
  earlier: string | null
  transcript: string | null
  /** The steps of the turns that ended without an answer. The conversation says what they had written. */
  writes: string | null
  steps: Record<string, string> | null
  records: Record<string, string> | null
  units: Record<string, string> | null
  current: boolean
}
type Result = Omit<DisclosureVersions, 'current'> & { counters: Parameters<typeof sameInstructionCounters>[2] | null }
export type DisclosureKeys = { steps: string[]; refs: string[]; pages: string[]; unbound: string[]; history: string[] }

/** What decides whether a mailbox may be read. Its row also moves with every sync. */
const mailAccount = (alias: string) => sql`json_build_array(${sql.ref(alias + '.id')}, ${sql.ref(alias + '.status')}, ${sql.ref(alias + '.user_id')},
  ${sql.ref(alias + '.deleted_at')} IS NULL, coalesce(${sql.ref(alias + '.capabilities')} ? 'mail_archive', false), ${sql.ref(alias + '.account_email')})`

/** Everything of an object reference that can decide about a right or about its source. Its row is also written again by
 * the memory pass and by the enrichment, which change nothing of this. No row has no stamp. */
const refStamp = (alias: string) => {
  const of = (column: string) => sql.ref(alias + '.' + column)
  return sql`CASE WHEN ${of('id')} IS NOT NULL THEN md5(json_build_array(${sql.join(['id', 'no_ai_usage', 'deleted_at', 'visibility_scope', 'owner_user_id', 'creator_user_id',
    'work_capture_owner_id', 'workspace_id', 'active_hat_id', 'source_account_id', 'source_kind', 'source_provider', 'source_external_id',
    'source_version', 'source_hash', 'entity_type_definition_id',
    'ai_context_enabled', 'chat_visibility', 'privacy_flags'].map(of))})::text) END`
}
/** A message, a turn or a run of a chat gets its reference only later, often while the next turn already runs. Its readers
 * ask whether a reference withholds it, so one that withholds nothing is the same as none. */
const closedRef = (alias: string, actor: RawBuilder<unknown>) => {
  const of = (column: string) => sql.ref(alias + '.' + column)
  return sql`CASE WHEN ${of('no_ai_usage')} OR ${of('deleted_at')} IS NOT NULL OR (${of('visibility_scope')}<>'tenant' AND ${of('owner_user_id')} IS DISTINCT FROM ${actor})
    OR ${of('owner_user_id')}<>${actor} OR ${of('visibility_scope')} IN ('restricted','audit_only')
    OR ${of('ai_context_enabled')} IS FALSE OR ${of('privacy_flags')}->>'ai_context_enabled'='false' OR coalesce(${of('chat_visibility')},'private')<>'private'
    OR coalesce(${of('privacy_flags')}->>'chat_visibility','private')<>'private' THEN ${refStamp(alias)} END`
}

/** An admitted knowledge original already passed its effective date. Check expiry
 * on the server, including fractional milliseconds. Notes also depend on implicit
 * earlier messages and on hidden siblings, even when no explicit edge points there. */
async function knowledgeVersions(db: Kysely<Database>, { tenantId, actorId }: ChatSourceKey, ids: string[]) {
  const { programLineageProjection } = await import('../../ai-employees/canonical/runtime/chatMemoryPassWire')
  // Only proofs without additional SDK grants can reach this branch. Reuse
  // the exact projection of the step, evidence block, reply and run binding.
  const programs = programLineageProjection(db, { tenantId, userId: actorId }, sql`
    SELECT DISTINCT program FROM objects WHERE object_type='chat_run' AND jsonb_typeof(program)='object'`)
  const tenant = sql`${tenantId}::uuid`, workspace = sql`${TENANT_WORKSPACE_KEY}::uuid`
  return sql`WITH mode AS MATERIALIZED (
    -- Same point/owner branches of the native RLS policies as an indexed
    -- knowledge page. This is the last statement of an owned snapshot or
    -- an implicit transaction. No setting survives its transaction.
    SELECT set_config('app.atomic_unit_visibility_mode','point',true) AS point,
      set_config('app.knowledge_edge_scope','today',true) AS edges,
      set_config('app.knowledge_candidate_ids',${ids}::uuid[]::text,true) AS roots
  ) SELECT facts.* FROM mode CROSS JOIN LATERAL (
  WITH units AS MATERIALIZED (
    SELECT u.id, u.xmin::text AS version, u.tenant_id, u.workspace_key, u.label_key, u.valid_from, u.valid_until,
      u.subject_object_ref_id, u.primary_scope_object_ref_id, u.observed_at
    ${readKnowledge('unit').from} u
    WHERE mode.point='point' AND u.tenant_id=${tenant} AND u.workspace_key=${workspace} AND u.id=ANY(${ids}::uuid[])
  ), sources AS MATERIALIZED (
    SELECT id, subject_object_ref_id AS ref, 'subject' AS version, NULL::jsonb AS program FROM units
    UNION ALL SELECT id, primary_scope_object_ref_id, 'scope', NULL FROM units
    UNION ALL SELECT x.unit_id, x.source_object_ref_id, 's'||x.id||':'||x.xmin, x.policy_snapshot_json->'chat_program'
      ${readKnowledge('source').from} x WHERE x.tenant_id=${tenant} AND x.workspace_key=${workspace} AND x.unit_id=ANY(${ids}::uuid[])
    UNION ALL SELECT x.unit_id, x.evidence_object_ref_id, 'e'||x.id||':'||x.xmin, x.policy_snapshot_json->'chat_program'
      ${readKnowledge('evidence').from} x WHERE x.tenant_id=${tenant} AND x.workspace_key=${workspace} AND x.unit_id=ANY(${ids}::uuid[])
  ), objects AS MATERIALIZED (
    SELECT s.*, ${refStamp('o')} AS stamp, o.object_type, o.object_id
    FROM sources s LEFT JOIN public.object_ref o ON o.tenant_id=${tenant} AND o.id=s.ref
  ), mail_objects AS MATERIALIZED (
    SELECT DISTINCT ref, object_type, object_id FROM objects WHERE object_type IN ('email_message','email_thread')
  ), mail AS (
    SELECT x.ref, json_build_array(m.xmin, t.xmin, ${mailAccount('account')},
      (SELECT string_agg(i.identity_email_norm, ',' ORDER BY i.identity_email_norm) FROM public.mailbox_identity_profile i
        WHERE i.tenant_id=${tenant} AND i.source_account_id=account.id AND i.is_owned_reply_identity),
      (SELECT string_agg(p.role||':'||p.email_norm, ',' ORDER BY p.role, p.email_norm) FROM public.thread_participant p WHERE p.thread_id=t.id),
      (SELECT string_agg(DISTINCT c.id||':'||(c.deleted_at IS NULL), ',') FROM public.email_message_container link
        JOIN public.external_container c ON c.tenant_id=${tenant} AND c.id=link.external_container_id
        WHERE link.email_message_id=m.id OR link.email_message_id=ANY(ARRAY(SELECT tm.id FROM public.email_message tm
          WHERE tm.tenant_id=${tenant} AND tm.thread_id=t.id))),
      (SELECT json_agg(cmd.xmin::text ORDER BY cmd.id) FROM public.email_action_command cmd WHERE cmd.tenant_id=${tenant}
        AND cmd.user_id=${sql`${actorId}::uuid`} AND cmd.message_id=m.id)
    )::text AS stamp
    FROM mail_objects x
    LEFT JOIN public.email_message m ON x.object_type='email_message' AND m.tenant_id=${tenant} AND m.id=x.object_id
    LEFT JOIN public.email_thread t ON x.object_type='email_thread' AND t.tenant_id=${tenant} AND t.id=x.object_id
    LEFT JOIN public.integration_account account ON account.tenant_id=${tenant} AND account.id=coalesce(m.source_account_id,t.source_account_id)
  ), hidden AS MATERIALIZED (
    SELECT tenant_id, workspace_key, unit_id FROM public.atomic_unit_sara_hidden_v1 WHERE tenant_id=${tenant} AND workspace_key=${workspace}
  ), notes AS (${withheldNoteIdsSql(sql`SELECT * FROM units WHERE label_key='sara.chat_note'`, {
    links: sql`SELECT id AS unit_id, ref AS ref_id FROM sources WHERE version NOT IN ('subject','scope')`, hidden: sql`SELECT * FROM hidden` })}),
  policies AS (
    SELECT string_agg(rule_key||':'||revision||':'||xmin::text, ',' ORDER BY rule_key, revision) AS versions
    FROM public.semantic_source_admission_rule WHERE tenant_id=${tenant} AND workspace_key=${workspace}
      AND owner_user_id IS NULL AND is_current
  ), lineage AS MATERIALIZED (
    SELECT concat_ws(':',item->>'thread_id',item->>'agent_session_id',item->>'reply_id') AS address, md5(string_agg(item::text,',' ORDER BY nr)) AS stamp
    FROM json_array_elements(CASE WHEN EXISTS (SELECT FROM objects WHERE object_type='chat_run' AND program IS NOT NULL) THEN ${programs} END)
      WITH ORDINALITY resolved(item, nr) GROUP BY 1
  ), versions(id, item) AS (
    -- Crossing one of these times changes no row.
    SELECT id, 'u'||version||(valid_until IS NULL OR valid_until>statement_timestamp())
      ||(valid_from IS NULL OR valid_from<=statement_timestamp()) FROM units
    UNION ALL SELECT o.id, 'mail'||mail.stamp FROM objects o JOIN mail ON mail.ref=o.ref
    UNION ALL SELECT id, 'denied' FROM notes
    UNION ALL SELECT unit_id, 'hidden' FROM hidden WHERE unit_id=ANY(${ids}::uuid[])
    UNION ALL SELECT current_unit_id, 'h'||id||':'||xmin ${readKnowledge('head').from}
      WHERE tenant_id=${tenant} AND workspace_key=${workspace} AND current_unit_id=ANY(${ids}::uuid[])
    ${sql.join((['assessment', 'transition', 'trash'] as const).map(kind => sql`
      UNION ALL SELECT unit_id, ${kind}::text||':'||${kind === 'trash' ? sql`unit_id` : sql`id`}||':'||xmin${kind === 'transition' ? sql`||(effective_at<=statement_timestamp())` : sql``}
        ${readKnowledge(kind).from}
        WHERE tenant_id=${tenant} AND workspace_key=${workspace} AND unit_id=ANY(${ids}::uuid[])`), sql` `)}
    -- The programs an entry rests on, each by the chat and the reply it belongs to, as their reader finds them. An entry does not depend on what else is asked with it.
    UNION ALL SELECT o.id, 'program'||coalesce(step->>'reply_id','')||':'||coalesce(l.stamp,'') FROM objects o
      CROSS JOIN LATERAL jsonb_array_elements(CASE WHEN jsonb_typeof(o.program->'steps')='array' THEN o.program->'steps' END) step
      LEFT JOIN lineage l ON l.address=lower(concat_ws(':',o.program->>'thread_id',o.program->>'session_id',step->>'reply_id')) WHERE o.object_type='chat_run'
    -- Claiming this turn changes the thread status between assembly and
    -- first send. Only its identity, visibility, archive and owner enter the
    -- native knowledge decision. The note prefix is checked independently.
    UNION ALL SELECT o.id, json_build_array(o.version,o.ref,o.stamp,m.xmin,r.xmin,t.xmin,
      h.id,h.owner_user_id,h.visibility,h.is_archived)::text
    FROM objects o
    LEFT JOIN public.chat_messages m ON o.object_type='chat_message' AND m.id=o.object_id
    LEFT JOIN public.agent_session_run r ON o.object_type='chat_run' AND r.tenant_id=${tenant} AND r.id=o.object_id
    LEFT JOIN public.chat_turn t ON t.tenant_id=${tenant} AND t.id=CASE WHEN o.object_type='chat_turn' THEN o.object_id ELSE r.chat_turn_id END
    LEFT JOIN public.chat_threads h ON h.tenant_id=${tenant}
      AND h.id=CASE WHEN o.object_type='chat_thread' THEN o.object_id ELSE coalesce(t.thread_id,m.thread_id) END
  )
  -- An entry with an origin that has no version here gets none itself, so its own reader is asked.
  SELECT json_object_agg('atomic_unit:'||id, hash) FILTER (WHERE id IN (SELECT id FROM units)
    AND id NOT IN (SELECT id FROM objects WHERE object_type <> ALL(${[...versionedOrigins]}::text[]))) AS stamps
  FROM (SELECT id, md5(string_agg(item, ',' ORDER BY item)||coalesce((SELECT versions FROM policies),'')) AS hash
    FROM versions GROUP BY id) grouped WHERE mode.point IS NOT NULL OFFSET 0) facts`
}

const pageFile = sql`CASE WHEN b.result_backing_asset_version_id IS NULL THEN '' ELSE coalesce((
  SELECT ':'||v.xmin||':'||a.xmin||(CASE WHEN pg_input_is_valid(v.metadata->>'expires_at','timestamptz')
    THEN (v.metadata->>'expires_at')::timestamptz>statement_timestamp() END)
  FROM public.asset_versions v JOIN public.assets a ON a.id=v.asset_id AND a.tenant_id=b.tenant_id
  WHERE v.id=CASE WHEN pg_input_is_valid(b.result_backing_asset_version_id,'uuid') THEN b.result_backing_asset_version_id::uuid END),'') END`

/** Planning costs many times what reading does, and a connection rarely has the plan of a chat already. So the statement
 * holds only the groups of kinds that the chat has. A group is always whole: that keeps the number of texts small, and
 * a connection that did plan one uses it for every chat with the same groups. The groups follow what is asked, not what is
 * still unread, so the comparison, the last read of a start and the checks of its turn share one text. No row has the
 * address `nowhere`. */
const nowhere = '00000000-0000-0000-0000-000000000000'
const always = ['chat_message', 'chat_thread', 'task', 'note', 'company', 'contact']
const groups = [
  ['atomic_unit'],
  ['email_message', 'email_thread'],
  ['asset', 'asset_version', 'email_attachment'],
  [basis.noteText],
  ['calendar_event', 'calendar', 'initiative', 'board', 'task_board', 'record_type', 'custom_entity_record', 'outbound_draft', 'hat', 'agent', 'user',
    'user_profile', 'note_folder', basis.page],
  [basis.gone],
  ['routine', 'automation_run', 'notification', 'b_result', 'artifact', basis.artifact, basis.card, basis.background],
]
const kindsOf = (refs: readonly string[]) => {
  const present = new Set(refs.map(ref => ref.slice(0, ref.indexOf(':'))))
  return [...always, ...groups.filter(group => group.some(kind => present.has(kind))).flat()].map(kind => kind + ':' + nowhere)
}

/** Rows that were read in this very snapshot already, by the references and steps they were asked for. */
export type DisclosureRead = { refs: ReadonlySet<string>; steps: ReadonlySet<string>; live: DisclosureVersions }

/** With `read` only the chat itself and what is new are read, and the rest is taken from there. The names of one record
 * share its rows, so a record is read again unless it was asked for by the very same names. */
export async function disclosureQuery(db: Kysely<Database>, key: ChatSourceKey, asked: DisclosureKeys, revision: string, read?: DisclosureRead) {
  const address = (ref: string) => ref.slice(ref.indexOf(':') + 1).toLowerCase()
  const now = new Set(asked.refs)
  const fresh = new Set(read && [...asked.refs.filter(ref => !read.refs.has(ref)), ...[...read.refs].filter(ref => !now.has(ref))].map(address))
  const wanted = read ? asked.refs.filter(ref => fresh.has(address(ref))) : asked.refs
  const steady = asked.steps.length || asked.refs.length
  const keys = steady ? { ...asked, steps: [...read ? asked.steps.filter(id => !read.steps.has(id)) : asked.steps, nowhere],
    refs: [...wanted, ...kindsOf(asked.refs)] } : asked
  const { tenantId, actorId } = key
  const tenant = sql`${tenantId}::uuid`, actor = sql`${actorId}::uuid`, thread = sql`${key.threadId}::uuid`
  const ids = (kind: string) => keys.refs.filter(ref => ref.startsWith(kind + ':')).map(ref => ref.slice(kind.length + 1))
  // The stamp of the chat covers every message, thread and file, whatever was read before.
  const all = (kind: string) => [...new Set([...ids(kind), ...asked.refs.filter(ref => ref.startsWith(kind + ':')).map(ref => ref.slice(kind.length + 1))])]
  const messages = all('chat_message'), threads = all('chat_thread'), units = ids('atomic_unit'), assets = ids('asset'), files = all('asset')
  const records = keys.refs.filter(ref => !/^(chat_thread|chat_message|atomic_unit):/.test(ref)), objects = records.filter(ref => !ref.startsWith('artifact:'))
  const attachments = ids('email_attachment'), mailThreads = ids('email_thread')
  // When there are thread or file grants, ask the gateway about all their
  // messages together. object_ref for every type stays in record_rows below.
  const shareMail = assets.length || mailThreads.length
  const named = shareMail ? records.filter(ref => !ref.startsWith('email_message:')) : records
  const rights = named.length ? await nameableRows(db, key, named) : undefined
  const mail = shareMail ? await mailAndFileVersions(db, key, assets, ids('email_message'), mailThreads) : undefined
  // A step is immutable only for as long as its row and the evidence of its
  // program are unchanged. Run/turn ownership is already in the chat stamp.
  const steps = keys.steps.length ? sql`(
    SELECT json_object_agg(step.id, json_build_array(step.xmin,proof.xmin,${closedRef('run_ref', actor)},${closedRef('turn_ref', actor)})::text)
    FROM public.agent_session_step step
    JOIN public.agent_session_run r ON r.tenant_id=step.tenant_id AND r.session_id=step.session_id AND r.id=step.run_id
    LEFT JOIN public.agent_session_context_block proof ON proof.id=step.id AND proof.tenant_id=step.tenant_id
      AND proof.session_id=step.session_id AND proof.block_type='chat_program_memory_evidence'
    LEFT JOIN public.object_ref run_ref ON run_ref.tenant_id=step.tenant_id AND run_ref.object_type='chat_run' AND run_ref.object_id=r.id
    LEFT JOIN public.object_ref turn_ref ON turn_ref.tenant_id=step.tenant_id AND turn_ref.object_type='chat_turn' AND turn_ref.object_id=r.chat_turn_id
    WHERE step.tenant_id=${tenant} AND step.session_id=${key.sessionId}::uuid AND step.id=ANY(${keys.steps}::uuid[])
  )` : sql`NULL::json`
  const visible = keys.steps.length ? (await import('../repositories/agentSession')).agentSessionVisibilityPredicate('s', actorId) : sql`true`
  const tasks = keys.steps.length ? ids('task') : []
  const statement = sql<Result>`/* named_plan:chat_disclosure_rows_v1 */
    WITH active AS MATERIALIZED (
      SELECT t.id, t.created_at, t.agent_loop_version, t.agent_session_id, t.thread_id, t.user_message_id
      FROM public.chat_turn t
      WHERE t.id=${key.turnId}::uuid AND t.tenant_id=${tenant} AND t.thread_id=${thread}
        AND t.agent_id=${key.agentId}::uuid AND t.agent_session_id=${key.sessionId}::uuid
        AND t.user_message_id=${key.messageId}::uuid AND t.requested_by_user_id=${actor}
        AND t.cancel_requested_at IS NULL AND ${chatTurnOwnership}
        AND public.app_current_user_id()=${actor} AND public.app_current_tenant_id()=${tenant}
        AND current_user='sara_app' AND pg_current_xact_id_if_assigned() IS NULL
    ), cut AS MATERIALIZED (
      -- The place of the turn in the chat. It stays when the turn has ended.
      SELECT t.created_at, t.id FROM public.chat_turn t WHERE t.id=${key.turnId}::uuid AND t.tenant_id=${tenant} AND t.thread_id=${thread}
    ), mentioned AS MATERIALIZED (
      SELECT m.id, m.thread_id, m.role, m.xmin::text AS version, m.message_params ? 'copied_from' AS copied FROM public.chat_messages m
      WHERE m.id=ANY(${messages}::uuid[])
    ), conversations AS MATERIALIZED (
      -- What an answer rests on was read up to its own turn. So of another chat only the turns up to the newest answer
      -- named from it count, and not what is said there today. An answer without a turn keeps all of them.
      SELECT ${thread} AS id, NULL::timestamptz AS until
      UNION ALL SELECT m.thread_id, CASE WHEN bool_and(own.id IS NOT NULL) THEN max(own.created_at) END
      FROM mentioned m LEFT JOIN public.chat_turn own ON own.final_message_id=m.id AND own.tenant_id=${tenant} AND own.thread_id=m.thread_id
      WHERE m.role='assistant' AND m.thread_id<>${thread} GROUP BY m.thread_id
    ), turns AS MATERIALIZED (
      -- Later turns do not participate in this boundary. Retain every already
      -- displayed row even if a timestamp or a turn binding was changed.
      SELECT t.id, t.user_message_id, t.final_message_id, t.agent_session_id, t.status,
        json_build_array(t.created_at,t.requested_by_user_id,t.agent_id,t.agent_session_id,t.user_message_id,
          t.final_message_id,t.status,t.terminal_reason,t.cancel_requested_at,t.completed_at)::text AS version
      FROM conversations c CROSS JOIN LATERAL (
        SELECT p.id,p.created_at,p.requested_by_user_id,p.agent_id,p.agent_session_id,p.user_message_id,
          p.final_message_id,p.status,p.terminal_reason,p.cancel_requested_at,p.completed_at FROM public.chat_turn p
        WHERE p.tenant_id=${tenant} AND p.thread_id=c.id AND p.id<>${key.turnId}::uuid
          AND (c.id<>${thread} AND (c.until IS NULL OR p.created_at<=c.until) OR (c.id=${thread} AND (p.created_at,p.id)<(SELECT created_at,id FROM cut))
            OR p.user_message_id=ANY(${keys.history}::uuid[]) OR p.final_message_id=ANY(${keys.history}::uuid[])) OFFSET 0
      ) t
    ), runs AS MATERIALIZED (
      SELECT r.id, r.xmin::text AS version FROM (SELECT DISTINCT agent_session_id FROM turns) s
      CROSS JOIN LATERAL (SELECT run.id, run.xmin, run.chat_turn_id FROM public.agent_session_run run
        WHERE run.tenant_id=${tenant} AND run.session_id=s.agent_session_id
          AND run.chat_turn_id=ANY(ARRAY(SELECT id FROM turns))
          AND (run.run_type IS DISTINCT FROM 'system' OR
            (run.scope_kind IS DISTINCT FROM 'chat_memory_pass' AND run.agent_loop_version IS DISTINCT FROM 'chat-memory-pass.s2f.v1')
            OR EXISTS (SELECT FROM public.chat_messages answer WHERE answer.id=ANY(${keys.history}::uuid[])
              AND answer.agent_session_run_id=run.id)) OFFSET 0) r
    ), thread_keys AS (
      SELECT ${thread} AS id UNION SELECT unnest(${threads}::uuid[]) UNION SELECT thread_id FROM mentioned
    ), chat_rows(kind, id, version) AS (
      SELECT 'm',id,version FROM mentioned
      -- One composite-index lookup over the whole key set, including negative
      -- lookups. The long chat used to start 5,294 separate index scans here.
      UNION ALL SELECT 'ref',o.object_id,${closedRef('o', actor)} FROM public.object_ref o
        WHERE o.tenant_id=${tenant} AND o.object_type='chat_message' AND o.object_id=ANY(ARRAY(
          SELECT id FROM mentioned UNION SELECT user_message_id FROM turns UNION SELECT final_message_id FROM turns WHERE final_message_id IS NOT NULL
          UNION SELECT unnest(${keys.unbound}::uuid[]) UNION SELECT ${key.messageId}::uuid
        ))
      UNION ALL SELECT 't',id,version FROM turns
      UNION ALL SELECT 'r',id,version FROM runs
      -- A page too large for its row lies in a file of its own, which also ends by its date.
      UNION ALL SELECT 'b',b.id,b.xmin||${pageFile} FROM public.tool_broker_run b WHERE b.tenant_id=${tenant}
        AND b.agent_session_run_id=ANY(ARRAY(SELECT id FROM runs)) AND b.capability_id='workspace.read'
      UNION ALL SELECT 'card',b.id,b.xmin||${pageFile} FROM public.tool_broker_run b WHERE b.tenant_id=${tenant} AND b.id=ANY(${keys.pages}::uuid[])
      -- Status lines also bump the transcript revision. Bind the actual messages
      -- and exchange boundaries separately, including removals and moves.
      UNION ALL SELECT 'history',m.id,m.xmin::text FROM public.chat_messages m
        WHERE m.id=ANY(ARRAY(SELECT unnest(${keys.history}::uuid[]) UNION SELECT user_message_id FROM turns
          UNION SELECT final_message_id FROM turns WHERE final_message_id IS NOT NULL))
      -- Everything said before the turn, also a message that joins the conversation later or has no turn of its own.
      UNION ALL SELECT 'said',m.id,m.xmin::text FROM public.chat_messages m WHERE m.thread_id=${thread} AND m.role IN ('user','assistant')
        AND m.semantic_type='plain' AND (m.created_at,m.id)<(SELECT q.created_at,q.id FROM public.chat_messages q WHERE q.id=${key.messageId}::uuid)
      UNION ALL SELECT 'thread',h.id,concat_ws(':',h.owner_user_id,h.visibility,h.is_archived,h.created_at,CASE WHEN h.id<>${thread} THEN h.transcript_revision END,${proactiveThreadVisibility('h', actorId)})
        FROM thread_keys k CROSS JOIN LATERAL (SELECT x.* FROM public.chat_threads x
          WHERE x.id=k.id AND x.tenant_id=${tenant} OFFSET 0) h
      UNION ALL SELECT 'scope',o.object_id,${closedRef('o', actor)} FROM thread_keys k CROSS JOIN LATERAL (SELECT r.* FROM public.object_ref r
        WHERE r.tenant_id=${tenant} AND r.object_type='chat_thread' AND r.object_id=k.id OFFSET 0) o
      UNION ALL SELECT 'session',s.id,coalesce(s.source_entity_id::text,'') FROM public.agent_session s WHERE s.tenant_id=${tenant}
        AND s.id IN (SELECT agent_session_id FROM turns)
      ${assets.length ? sql`UNION ALL SELECT 'file',f.id,f.xmin::text FROM public.chat_message_attachments f
        WHERE f.tenant_id=${tenant} AND f.type='asset' AND f.ref_id=ANY(${files}::uuid[])` : sql``}
    ), permissions AS (${rights ?? sql`SELECT NULL::text AS ref, false AS redacted, false AS blocked WHERE false`}),
    record_rows(ref, version) AS (
      SELECT ref, concat_ws(':',redacted,blocked) FROM permissions
      UNION ALL SELECT 'chat_message:'||id, CASE WHEN copied THEN 'copy' ELSE 'answer' END
        FROM mentioned WHERE copied OR role='assistant'
      ${tasks.length ? sql`UNION ALL SELECT 'task:'||t.id, 'task:'||t.xmin FROM public.task t
        WHERE t.tenant_id=${tenant} AND t.id=ANY(${tasks}::uuid[])` : sql``}
      ${attachments.length ? sql`UNION ALL SELECT 'email_attachment:'||a.id, 'part:'||a.xmin FROM public.email_attachment a
        WHERE a.tenant_id=${tenant} AND a.id=ANY(${attachments}::uuid[])` : sql``}
      UNION ALL SELECT k.ref, 'ref:'||${refStamp('o')} FROM unnest(${objects}::text[]) k(ref)
        CROSS JOIN LATERAL (SELECT r.* FROM public.object_ref r WHERE r.tenant_id=${tenant} AND r.object_type=split_part(k.ref,':',1)
        AND r.object_id=split_part(k.ref,':',2)::uuid OFFSET 0) o
      ${mail ? sql`UNION ALL SELECT * FROM (${mail}) mail` : sql``}
      ${sql.join(nativeVersions(key, ids), sql` `)}
    ), knowledge AS (${units.length ? await knowledgeVersions(db, key, units) : sql`SELECT NULL::json AS stamps`})
    SELECT (SELECT md5(json_build_array(t.created_at,t.agent_loop_version,s.agent_id,s.agent_loop_version,s.session_type,
        s.source_entity_type,s.source_entity_id,${visible},h.owner_user_id,h.visibility,h.is_archived,m.xmin,
        u.is_active,u.display_name,u.language,p.additional_preferences #>> '{locale,time_zone}',
        (SELECT string_agg(role::text||xmin::text,',' ORDER BY role) FROM public.user_roles WHERE tenant_id=${tenant} AND user_id=${actor}),
        (SELECT ${refStamp('own')} FROM public.object_ref own WHERE own.tenant_id=${tenant} AND own.object_type='user' AND own.object_id=${actor}),
        -- The page the message was sent from, the thread it is bound to and the withdrawal of its record.
        (SELECT json_build_array(page.xmin,(SELECT binding.value->>'thread_id' FROM public.user_settings binding WHERE binding.tenant_id=${tenant}
            AND binding.user_id=${actor} AND binding.key='sara.companion'),
          (SELECT json_agg(CASE WHEN ref.object_type='chat_message' THEN ${closedRef('ref', actor)} ELSE ${refStamp('ref')} END ORDER BY ref.id)
            FILTER (WHERE ref.object_type<>'chat_message' OR ${closedRef('ref', actor)} IS NOT NULL) FROM public.object_ref ref WHERE ref.tenant_id=${tenant} AND (
            (ref.object_type='chat_message' AND ref.object_id=page.id) OR (ref.object_type=page.message_params #>> '{companion_context,object,type}'
              AND ref.object_id=(page.message_params #>> '{companion_context,object,id}')::uuid))))
          FROM public.chat_messages page WHERE page.id=(m.message_params->>'companion_page_id')::uuid),
        EXISTS(SELECT FROM public.prepared_user_approval WHERE tenant_id=${tenant} AND user_id=${actor} AND context_turn_id=t.id),
        EXISTS(SELECT FROM public.prepared_chat_approval WHERE tenant_id=${tenant} AND user_id=${actor} AND thread_id=${thread} AND context_turn_id=t.id)
      )::text) FROM active t JOIN public.agent_session s ON s.id=t.agent_session_id AND s.tenant_id=${tenant}
      JOIN public.chat_threads h ON h.id=t.thread_id AND h.tenant_id=${tenant}
      JOIN public.chat_messages m ON m.id=t.user_message_id AND m.thread_id=h.id
      JOIN public.user_profiles u ON u.tenant_id=${tenant} AND u.user_id=${actor}
      LEFT JOIN public.user_preferences p ON p.user_id=u.user_id) AS source,
      (SELECT h.transcript_revision::text FROM public.chat_threads h WHERE h.tenant_id=${tenant} AND h.id=${thread}) AS transcript,
      stamps.earlier||coalesce(stamps.asked,'') AS messages, stamps.earlier,
      (SELECT json_object_agg(ref, stamp) FROM (SELECT ref,string_agg(version,',' ORDER BY version) AS stamp
         FROM record_rows GROUP BY ref) grouped) AS records,
      (SELECT md5(string_agg(s.id||':'||s.xmin,',' ORDER BY s.id)) FROM turns t
        JOIN public.agent_session_run r ON r.tenant_id=${tenant} AND r.session_id=t.agent_session_id AND r.chat_turn_id=t.id
        JOIN public.agent_session_step s ON s.tenant_id=${tenant} AND s.session_id=r.session_id AND s.run_id=r.id
        WHERE t.status<>'completed' OR EXISTS (SELECT FROM public.chat_messages f WHERE f.id=t.final_message_id AND f.semantic_type='error_notice')
          OR EXISTS (SELECT FROM public.chat_messages n WHERE n.chat_turn_id=t.id AND ${runEndNotice('n')})) AS writes,
      ${steps} AS steps, knowledge.stamps AS units,
      (SELECT json_agg(c) FROM (${instructionCounters(tenantId)}) c) AS counters
    FROM knowledge CROSS JOIN (SELECT md5(string_agg(kind||id||':'||version,',' ORDER BY kind COLLATE "C",id) FILTER (WHERE NOT asked)) AS earlier,
      string_agg(version,',') FILTER (WHERE asked) AS asked
      FROM (SELECT *, kind='ref' AND id=${key.messageId}::uuid AS asked FROM chat_rows WHERE version IS NOT NULL) said) stamps`.compile(db)
  return async (reader: Kysely<Database>): Promise<DisclosureVersions> => {
    // Outside a transaction the context of the connection asks for the kept plan (tenant-context-pool.ts). In the snapshot
    // of a start it is asked for here and given back, because planning costs more than reading.
    const { rows } = await onConnectionWithPlan(DISCLOSURE_PLAN, statement.sql, () => withKeptPlan(reader, () => reader.executeQuery(statement)))
    const { counters, ...result } = rows[0]!, current = sameInstructionCounters(tenantId, revision, counters ?? [])
    if (!read) return { ...result, current }
    const stepIds = new Set(asked.steps)
    const kept = (rows: Record<string, string> | null) => Object.fromEntries(Object.entries(rows ?? {}).filter(([ref]) => !fresh.has(address(ref))))
    return { ...result, current, records: { ...kept(read.live.records), ...result.records }, units: { ...kept(read.live.units), ...result.units },
      steps: { ...Object.fromEntries(Object.entries(read.live.steps ?? {}).filter(([id]) => stepIds.has(id))), ...result.steps } }
  }
}

/** A routine, when it runs and whether it was taken away. */
const automation = (alias: string) => sql`json_build_array(${sql.ref(alias + '.xmin')},${sql.ref(alias + '.created_by')},${sql.ref(alias + '.signoff_user_id')},
  (SELECT json_agg(t.xmin::text ORDER BY t.id) FROM public.automation_trigger t WHERE t.automation_id=${sql.ref(alias + '.id')}),
  (SELECT json_agg(g.graph_json #>> '{metadata,routine_deleted_at}') FROM public.automation_graph g WHERE g.automation_id=${sql.ref(alias + '.id')}),
  (SELECT json_agg(${refStamp('p')} ORDER BY p.id) FROM public.object_ref p WHERE p.tenant_id=${sql.ref(alias + '.tenant_id')}
    AND p.object_type IN ('routine','automation') AND p.object_id=${sql.ref(alias + '.id')}))::text`

/** The own row of each record, by what its reader asks of it. */
function nativeVersions({ tenantId, actorId, threadId, sessionId }: ChatSourceKey, ids: (kind: string) => string[]) {
  const tenant = sql`${tenantId}::uuid`, actor = sql`${actorId}::uuid`
  const rows = (kind: string, read: (ids: RawBuilder<unknown>) => RawBuilder<unknown>) => {
    const found = ids(kind)
    return found.length ? [sql`UNION ALL ${read(sql`${found}::uuid[]`)}`] : []
  }
  // Compared as an address, so the row is found by its key and no other row is read.
  const named = (field: string) => sql`(CASE WHEN pg_input_is_valid(w.value->>${sql.lit(field)},'uuid') THEN (w.value->>${sql.lit(field)})::uuid END)`
  return [
    ...['board', 'task_board'].flatMap(kind => rows(kind, ids => sql`SELECT ${kind + ':'}::text||b.id, 'board:'||b.xmin
      FROM public.task_board b WHERE b.tenant_id=${tenant} AND b.id=ANY(${ids})`)),
    ...rows('record_type', ids => sql`SELECT 'record_type:'||k.id, 'type:'||k.xmin
      FROM public.entity_type_definition k WHERE k.tenant_id=${tenant} AND k.id=ANY(${ids})`),
    ...rows('custom_entity_record', ids => sql`SELECT 'custom_entity_record:'||r.id, 'record:'||r.xmin||':'||k.xmin
      FROM public.custom_entity_record r JOIN public.entity_type_definition k ON k.id=r.entity_type_id AND k.tenant_id=r.tenant_id
      WHERE r.tenant_id=${tenant} AND r.id=ANY(${ids})`),
    ...rows('hat', ids => sql`SELECT 'hat:'||h.id, 'hat' FROM public.hats h WHERE h.tenant_id=${tenant} AND h.id=ANY(${ids})`),
    ...rows('agent', ids => sql`SELECT 'agent:'||a.id, 'agent:'||a.status FROM public.agent a WHERE a.tenant_id=${tenant} AND a.id=ANY(${ids})`),
    ...rows('user', ids => sql`SELECT 'user:'||p.user_id, 'user:'||p.is_active FROM public.user_profiles p
      WHERE p.tenant_id=${tenant} AND p.user_id=ANY(${ids})`),
    ...rows('user_profile', ids => sql`SELECT 'user_profile:'||p.id, 'profile:'||p.is_active FROM public.user_profiles p
      WHERE p.tenant_id=${tenant} AND p.id=ANY(${ids})`),
    ...rows('note_folder', ids => sql`SELECT 'note_folder:'||f.id, 'folder:'||(f.deleted_at IS NULL) FROM public.note_folder f
      WHERE f.tenant_id=${tenant} AND f.id=ANY(${ids})`),
    ...(ids('artifact').length ? [sql`UNION ALL SELECT 'artifact:'||f.public_id, json_build_array(f.xmin)::text FROM public.artifact_instance f
      WHERE f.tenant_id=${tenant} AND f.public_id=ANY(${ids('artifact')}::text[])`] : []),
    ...rows('routine', ids => sql`SELECT 'routine:'||r.id, ${automation('r')} FROM public.automation r WHERE r.tenant_id=${tenant} AND r.id=ANY(${ids})`),
    ...rows('automation_run', ids => sql`SELECT 'automation_run:'||run.id, 'run:'||run.xmin||${automation('r')} FROM public.automation_run run
      JOIN public.automation r ON r.tenant_id=run.tenant_id AND r.id=run.automation_id WHERE run.tenant_id=${tenant} AND run.id=ANY(${ids})`),
    ...rows('notification', ids => sql`SELECT 'notification:'||n.id, json_build_array(n.user_id,n.type,n.entity_type,n.entity_id,md5(n.metadata::text))::text
      FROM public.user_notification n WHERE n.tenant_id=${tenant} AND n.id=ANY(${ids})`),
    ...rows('b_result', ids => sql`SELECT 'b_result:'||b.id, json_build_array(b.xmin,(SELECT json_agg(s.xmin::text ORDER BY s.ordinal)
        FROM public.b_result_subject s WHERE s.tenant_id=b.tenant_id AND s.user_id=b.user_id AND s.result_id=b.id))::text
      FROM public.b_result b WHERE b.tenant_id=${tenant} AND b.id=ANY(${ids})`),
    ...rows('calendar', ids => sql`SELECT 'calendar:'||c.id, json_build_array(c.xmin,${mailAccount('account')})::text FROM public.external_container c
      LEFT JOIN public.integration_account account ON account.id=c.source_account_id WHERE c.tenant_id=${tenant} AND c.id=ANY(${ids})`),
    ...rows('asset_version', ids => sql`SELECT 'asset_version:'||v.id, 'version:'||v.xmin FROM public.asset_versions v
      JOIN public.assets a ON a.id=v.asset_id AND a.tenant_id=${tenant} WHERE v.id=ANY(${ids})`),
    ...rows(basis.page, ids => sql`SELECT ${basis.page + ':'}::text||p.id, 'page:'||p.xmin FROM public.agent_session_step p
      WHERE p.tenant_id=${tenant} AND p.id=ANY(${ids})`),
    // The private thread and session of the background work, by the conditions of their reader.
    ...rows(basis.background, ids => sql`SELECT ${basis.background + ':'}::text||w.user_id, json_build_array(w.value->>'thread_id',w.value->>'session_id',
        w.value->>'agent_id',h.owner_user_id,h.visibility,h.is_archived,h.assigned_agent_id,s.agent_id,s.session_type,s.source_entity_id,${refStamp('o')})::text
      FROM (SELECT w.user_id, w.value, ${named('thread_id')} AS thread, ${named('session_id')} AS session FROM public.user_settings w
        WHERE w.tenant_id=${tenant} AND w.user_id=ANY(${ids}) AND w.key='sara.proactive' OFFSET 0) w
      CROSS JOIN LATERAL (SELECT t.* FROM public.chat_threads t WHERE t.tenant_id=${tenant} AND t.id=w.thread OFFSET 0) h
      CROSS JOIN LATERAL (SELECT a.* FROM public.agent_session a WHERE a.tenant_id=${tenant} AND a.id=w.session OFFSET 0) s
      LEFT JOIN public.object_ref o ON o.tenant_id=${tenant} AND o.object_type='chat_thread' AND o.object_id=h.id`),
    ...rows(basis.noteText, ids => sql`SELECT ${basis.noteText + ':'}::text||n.id, json_build_array(n.xmin,a.xmin,v.xmin,t.xmin)::text
      FROM public.notes n LEFT JOIN public.assets a ON a.id=n.current_asset_id AND a.tenant_id=n.tenant_id
      LEFT JOIN public.asset_versions v ON v.id=n.current_asset_version_id AND v.asset_id=a.id
      LEFT JOIN public.asset_text t ON t.asset_version_id=v.id WHERE n.tenant_id=${tenant} AND n.id=ANY(${ids})`),
    ...rows(basis.artifact, ids => sql`SELECT 'artifact_revision:'||r.id, json_build_array(r.xmin,i.xmin,s.source_entity_id,
        h.owner_user_id,h.visibility,h.is_archived,
        (SELECT json_agg(json_build_array(o.xmin,v.xmin,a.xmin) ORDER BY o.id) FROM public.artifact_output o
          LEFT JOIN public.asset_versions v ON v.id=o.asset_version_id
          LEFT JOIN public.assets a ON a.id=v.asset_id AND a.tenant_id=o.tenant_id WHERE o.tenant_id=r.tenant_id AND o.revision_id=r.id),
        (SELECT json_agg(${refStamp('p')} ORDER BY p.id) FROM public.object_ref p WHERE p.tenant_id=r.tenant_id AND (
          (p.object_type IN ('artifact','artifact_instance') AND p.object_id=r.artifact_id) OR (p.object_type='chat_thread' AND p.object_id=h.id)
          OR (p.object_type='asset' AND p.object_id=ANY(ARRAY(SELECT v.asset_id FROM public.artifact_output o JOIN public.asset_versions v
            ON v.id=o.asset_version_id WHERE o.tenant_id=r.tenant_id AND o.revision_id=r.id))))))::text
      FROM public.artifact_revision r JOIN public.artifact_instance i ON i.tenant_id=r.tenant_id AND i.id=r.artifact_id
      LEFT JOIN public.agent_session s ON s.tenant_id=r.tenant_id AND s.id=r.causative_session_id AND s.source_entity_type='chat_thread'
      LEFT JOIN public.chat_threads h ON h.tenant_id=r.tenant_id AND h.id=s.source_entity_id
      WHERE r.tenant_id=${tenant} AND r.id=ANY(${ids})`),
    // The card of an editable artifact without rendered outputs is a message of this chat.
    ...rows(basis.card, ids => sql`SELECT ${basis.card + ':'}::text||r.id, json_build_array(r.xmin,i.xmin,m.xmin,
        EXISTS(SELECT FROM public.artifact_output o WHERE o.tenant_id=r.tenant_id AND o.revision_id=r.id),
        (SELECT json_agg(${refStamp('p')} ORDER BY p.id) FROM public.object_ref p WHERE p.tenant_id=r.tenant_id
          AND ((p.object_type IN ('artifact','artifact_instance') AND p.object_id=i.id) OR (p.object_type='artifact_revision' AND p.object_id=r.id)
            OR (p.object_type='chat_message' AND p.object_id=m.id))))::text
      FROM public.artifact_revision r JOIN public.artifact_instance i ON i.tenant_id=r.tenant_id AND i.id=r.artifact_id
      JOIN public.agent_session_run run ON run.tenant_id=r.tenant_id AND run.id=r.causative_run_id AND run.session_id=${sessionId}::uuid
      JOIN public.chat_messages m ON m.thread_id=${threadId}::uuid AND m.chat_turn_id=run.chat_turn_id AND m.semantic_type='artifact_revision'
        AND m.message_params->>'artifact_revision_ref'=r.id::text
      WHERE r.tenant_id=${tenant} AND r.id=ANY(${ids})`),
    // A deletion by the sync, or an account that waits to be connected again. The order of commands decides whether a person
    // deleted it here, and a cancellation in SARA is recorded in the action log.
    ...rows(basis.gone, ids => sql`SELECT named.ref, named.stamp FROM (
        SELECT m.id, 'email_message:' AS kind, json_build_array(m.xmin,${mailAccount('account')},(SELECT json_agg(c.xmin::text ORDER BY c.id) FROM public.email_action_command c
          WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.message_id=m.id))::text AS stamp
        FROM public.email_message m JOIN public.integration_account account ON account.tenant_id=m.tenant_id AND account.id=m.source_account_id
        WHERE m.tenant_id=${tenant} AND m.id=ANY(${ids})
        UNION ALL SELECT e.id, 'calendar_event:', json_build_array(e.xmin,${mailAccount('account')},c.xmin,
          (SELECT md5(string_agg(concat_ws(':',l.id,l.xmin,chat.xmin,own.xmin),',' ORDER BY l.id)) FROM public.action_log l
            LEFT JOIN public.prepared_chat_approval chat ON chat.id=substring(l.idempotency_key FROM '^approval:([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}):')::uuid
            LEFT JOIN public.prepared_user_approval own ON own.id=substring(l.idempotency_key FROM '^approval:([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}):')::uuid
            WHERE l.tenant_id=${tenant} AND l.actor_id=${actor} AND l.actor_type='user' AND (l.intent_json->>'intent'='calendar.event.cancel'
              OR (l.intent_json->>'intent'='calendar.event.update' AND (l.intent_json #>> '{payload,prepared_effect,action}' IN ('remove_copy','end','decline','edit')
                OR l.intent_json #>> '{payload,prepared_effect,scope}'='occurrence')))))::text
        FROM public.calendar_event e JOIN public.integration_account account ON account.tenant_id=e.tenant_id AND account.id=e.source_account_id
        LEFT JOIN public.external_container c ON c.tenant_id=e.tenant_id AND c.id=e.calendar_container_id
        WHERE e.tenant_id=${tenant} AND e.id=ANY(${ids})
        -- A file rests on every mail it came with.
        UNION ALL SELECT f.id, 'asset:', json_build_array(f.xmin,
          (SELECT json_agg(v.xmin::text ORDER BY v.id) FROM public.asset_versions v WHERE v.asset_id=f.id),
          (SELECT json_agg(json_build_array(part.xmin,m.xmin,${mailAccount('account')},${refStamp('o')},
              (SELECT json_agg(c.xmin::text ORDER BY c.id) FROM public.email_action_command c
                WHERE c.tenant_id=m.tenant_id AND c.user_id=m.user_id AND c.message_id=m.id)) ORDER BY part.id)
            FROM public.email_attachment part LEFT JOIN public.email_message m ON m.tenant_id=part.tenant_id AND m.id=part.email_message_id
            LEFT JOIN public.integration_account account ON account.tenant_id=m.tenant_id AND account.id=m.source_account_id
            LEFT JOIN public.object_ref o ON o.tenant_id=m.tenant_id AND o.object_type='email_message' AND o.object_id=m.id
            WHERE part.tenant_id=f.tenant_id AND part.asset_id=f.id))::text
        FROM public.assets f WHERE f.tenant_id=${tenant} AND f.id=ANY(${ids})
      ) x CROSS JOIN LATERAL (VALUES (${basis.gone + ':'}::text||x.id, x.stamp), (x.kind||x.id, 'stored')) named(ref, stamp)`),
  ]
}

// The SDK checks each thread by correspondence only, each message including
// drafts, and each file with all versions and every parent mail. One authorized
// set answers all three. Thread-private scope is part of the active source.
async function mailAndFileVersions(db: Kysely<Database>, key: ChatSourceKey, ids: string[], messages: string[], threads: string[]) {
  const { tenantId, actorId } = key
  const access = { tenantId, mailboxOwnerUserId: actorId, hasActiveMailbox: true, use: 'reading' as const }
  const { EmailRetrievalGatewayService } = await import('../../services/retrieval/EmailRetrievalGatewayService')
  const mail = new EmailRetrievalGatewayService(db).readableSources(tenantId, actorId,
    ids.length ? sql<string[]>`ARRAY(SELECT parent FROM parents UNION SELECT unnest(${messages}::uuid[]))` : messages, threads)
  return sql`WITH ${ids.length ? sql`files AS MATERIALIZED (
    SELECT a.id, a.xmin::text AS version FROM public.assets a WHERE a.tenant_id=${tenantId}::uuid AND a.id=ANY(${ids}::uuid[])
  ), parents AS MATERIALIZED (
    SELECT a.id, link.id AS parent FROM files a CROSS JOIN LATERAL (${parentMailIds(access)}) link
  ),` : sql``} readable AS MATERIALIZED (${mail})
  SELECT 'email_message:'||m.id, 'readable' FROM readable m WHERE m.id=ANY(${messages}::uuid[])
  ${threads.length ? sql`UNION ALL SELECT DISTINCT 'email_thread:'||m.thread_id, 'readable'
    FROM readable m WHERE m.thread_id=ANY(${threads}::uuid[])` : sql``}
  ${ids.length ? sql`UNION ALL SELECT 'asset:'||f.id, concat_ws(':',f.version,v.id,v.xmin)
    FROM files f LEFT JOIN public.asset_versions v ON v.asset_id=f.id
    UNION ALL SELECT 'asset:'||p.id, json_build_array(p.parent,m.xmin,${refStamp('o')},r.id)::text FROM parents p
    LEFT JOIN public.email_message m ON m.tenant_id=${tenantId}::uuid AND m.id=p.parent
    LEFT JOIN public.object_ref o ON o.tenant_id=${tenantId}::uuid AND o.object_type='email_message' AND o.object_id=p.parent
    LEFT JOIN readable r ON r.id=p.parent` : sql``}`
}
