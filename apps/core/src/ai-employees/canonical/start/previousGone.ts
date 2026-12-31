// A source that is replaced, cannot be reached now, or was deleted by the sync, does not make an earlier answer disappear: it is named as such.
// One that is private to somebody else, closed to AI, withdrawn or deleted in SARA keeps the answer closed. Only what is
// positively found counts; everything else, every kind this file does not know included, stays closed. Nothing of a
// named source is read again.
import { sql, type Kysely, type RawBuilder, type Transaction } from 'kysely'
import type { Database } from '../../../config/database'
import { everyObjectType } from '../../../db/repositories/objectRef'
import { activeContactPredicate } from '../../../services/contacts/read/selection/predicate'
import { connectorContactAiVisibilityPredicate } from '../../../connectors/ConnectorSourceAuthorization'
import { calendarActiveSql } from '../../../services/CalendarOwnerSettings'
import { privateCalendarEvent } from '../../../db/repositories/privateCalendarEvents'
import { emailMessageProviderStateSql } from '../../../services/MailIdentityService'
import { notSaraHiddenUnit } from '../../../db/repositories/atomicUnitSaraVisibility'
import { resolveCurrentUnits } from '../../../db/repositories/atomicUnitCurrentResolution'
import { matchesSearchActor, readSearchOriginals } from '../../../db/operations/knowledgeOriginals'
import { TENANT_WORKSPACE_KEY } from '../../../services/atomic-units/AtomicUnitStoreDomain'
import { readKnowledge, withPointVisibility } from '../../../db/repositories/knowledgeRead'
import { withKeptPlan } from '../../../db/operations/keptPlan'
import type { ChatSourceKey } from '../../../db/operations/chatSource'

const typed = /^([a-z_]+):([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})$/i
export type GoneSource = 'deleted' | 'replaced' | 'unreachable'

export async function goneSources(db: Kysely<Database>, key: Pick<ChatSourceKey, 'tenantId' | 'actorId'>, refs: readonly string[],
  /** Filled with the versions that took the place of a replaced entry, and with what the newest one rests on. */
  through?: Map<string, string[]>): Promise<Map<string, GoneSource>> {
  if (!db.isTransaction && refs.some(ref => ref.startsWith('atomic_unit:')))
    return db.transaction().setAccessMode('read only').execute(tx => goneSources(tx, key, refs, through))
  const found = new Map<string, GoneSource>()
  const ids = (...kinds: string[]) => [...new Set(refs.flatMap(ref => { const [, kind, id] = typed.exec(ref) ?? []; return id && kinds.includes(kind!) ? [id.toLowerCase()] : [] }))]
  if (!refs.some(ref => typed.test(ref))) return found
  const { tenantId, actorId } = key
  // A mailbox or calendar account of the person that waits to be connected again. What it holds is theirs and stored
  // here. An account the person paused or disconnected was switched off on purpose and is not meant.
  const unreachable = sql`x.user_id = ${actorId}::uuid AND x.deleted_at IS NULL AND EXISTS (SELECT FROM public.integration_account account
    WHERE account.id = x.source_account_id AND account.tenant_id = x.tenant_id AND account.user_id = x.user_id
      AND account.status = 'error' AND account.deleted_at IS NULL AND NOT coalesce(account.capabilities ? 'mail_archive', false))`
  // The sync tombstone overwrites provider_state. The last effective folder command still records
  // a local trash action, including a move to trash. A subsequent restore supersedes that action.
  const localTrash = sql`coalesce((SELECT cmd.action = 'trash' OR cmd.action = 'move' AND cmd.params->>'target_folder_role' = 'trash'
    FROM public.email_action_command cmd WHERE cmd.tenant_id = x.tenant_id AND cmd.user_id = x.user_id
      AND cmd.source_account_id = x.source_account_id AND cmd.message_id = x.id
      AND cmd.action IN ('trash','restore','archive','move') AND cmd.status IN ('queued','processing','succeeded')
    ORDER BY cmd.created_at DESC, cmd.id DESC LIMIT 1), false)`
  const unavailableMail = sql`${unreachable} AND ${emailMessageProviderStateSql('x')} IS DISTINCT FROM 'deleted'
    AND x.superseded_by_message_id IS NULL AND NOT ${localTrash}`
  const visibleEvent = sql`NOT ${privateCalendarEvent('x')} AND NOT EXISTS (SELECT FROM public.external_container ec
    WHERE ec.tenant_id = x.tenant_id AND ec.id = x.calendar_container_id AND (ec.deleted_at IS NOT NULL OR NOT ${calendarActiveSql('ec')}))`
  // Deleted by the mailbox or calendar sync, on the sync's own record of it. A deletion without such a record counts as
  // made in SARA by a person and keeps closing. A withdrawn or removed account wins over it.
  const connected = sql`x.user_id = ${actorId}::uuid AND x.deleted_at IS NOT NULL AND EXISTS (SELECT FROM public.integration_account account
    WHERE account.id = x.source_account_id AND account.tenant_id = x.tenant_id AND account.user_id = x.user_id
      AND account.status IN ('active', 'error') AND account.deleted_at IS NULL AND NOT coalesce(account.capabilities ? 'mail_archive', false))`
  const syncDeletedMail = sql`${connected} AND x.source_provider IN ('google', 'microsoft', 'imap') AND x.sync_state = 'tombstoned'
    AND x.provider_state = 'deleted' AND NOT ${localTrash} AND NOT EXISTS (SELECT FROM public.object_ref archived WHERE archived.tenant_id = x.tenant_id
      AND archived.object_type = 'email_message' AND archived.object_id = x.id AND archived.privacy_flags ? 'mail_account_archive')`
  // The sync writes the same tombstone after a provider change and after a SARA write, even if
  // local projection failed. An explicit organizer cancellation preserves knowledge. The direct
  // cancel tool and whole-series cleanup issue deletes without a separate cancellation decision.
  // Compare original recurrence slots, including moved exceptions and all-day dates.
  const originalSlot = (alias: 'x' | 'target') => {
    const recurrence = sql.ref(alias + '.recurrence_id')
    return sql`coalesce(${sql.ref(alias + '.original_start_time')},
      CASE WHEN ${recurrence} ~ '^[0-9]{4}-[0-9]{2}-[0-9]{2}' AND pg_input_is_valid(${recurrence}, 'timestamptz')
        THEN ${recurrence}::timestamptz END, ${sql.ref(alias + '.start_time')}, ${sql.ref(alias + '.start_date')}::timestamptz)`
  }
  const syncDeletedEvent = sql`${connected} AND x.raw #>> '{sara_provider_deletion,reason}' IN
    ('provider_deleted', 'provider_series_deleted', 'beim Anbieter gelöscht', 'beim Anbieter gelöscht (Serie)')
    AND NOT EXISTS (SELECT FROM removals r WHERE r.id = x.id OR
      (r.account = x.source_account_id AND r.provider = x.source_provider AND r.container IS NOT DISTINCT FROM x.calendar_container_id
        AND r.master IN (x.source_object_id, x.series_master_source_object_id)
        AND (r.scope IS DISTINCT FROM 'from' OR (r.master = x.series_master_source_object_id
          AND coalesce(${originalSlot('x')} >= r.slot, true)))))`
  // Any reference of the record counts, of whatever type. OFFSET 0 keeps the lookup by index from being turned back
  // into one join that reads every reference.
  const closed = (id: RawBuilder<unknown>, sync: RawBuilder<unknown> = sql`false`) => sql`EXISTS (SELECT FROM public.object_ref closed WHERE closed.tenant_id = ${tenantId}::uuid AND closed.object_id = ${id}
    AND closed.object_type = ANY(${everyObjectType(tenantId)})
    AND (closed.no_ai_usage OR (closed.deleted_at IS NOT NULL AND NOT (${sync})) OR closed.visibility_scope <> 'tenant' AND closed.owner_user_id IS DISTINCT FROM ${actorId}::uuid) OFFSET 0)`
  const actor = { tenantId, userId: actorId, workspace: TENANT_WORKSPACE_KEY, area: 'knowledge' as const }
  const units = ids('atomic_unit')
  const query = sql<{ ref: string; what: GoneSource }>`/* named_plan:gone_sources_v1 */
    WITH attempts AS MATERIALIZED (
      -- Select on the partial index before inspecting potentially large provider replies.
      -- The address of the event is taken out here. Only a plain comparison finds the event by its key under row security.
      SELECT a.tenant_id, a.actor_id, a.intent_json, a.result_json, a.idempotency_key,
        CASE WHEN pg_input_is_valid(a.intent_json #>> '{payload,event_id}', 'uuid') THEN (a.intent_json #>> '{payload,event_id}')::uuid END AS event_id
      FROM public.action_log a
      WHERE a.tenant_id=${tenantId}::uuid AND a.actor_id=${actorId}::uuid AND a.actor_type='user'
        AND (a.intent_json->>'intent' = 'calendar.event.cancel'
          OR (a.intent_json->>'intent' = 'calendar.event.update'
            AND (a.intent_json #>> '{payload,prepared_effect,action}' IN ('remove_copy','end','decline','edit')
              OR a.intent_json #>> '{payload,prepared_effect,scope}' = 'occurrence')))
    ), calendar_writes AS (
      SELECT target.id, target.source_account_id AS account, target.source_provider AS provider,
        target.calendar_container_id AS container, target.series_master_source_object_id AS series,
        target.source_object_id AS occurrence, ${originalSlot('target')} AS slot,
        a.intent_json->>'intent' = 'calendar.event.cancel' AS direct,
        a.intent_json #>> '{payload,prepared_effect,action}' AS action,
        a.intent_json #>> '{payload,prepared_effect,scope}' AS scope,
        a.intent_json #>> '{payload,prepared_effect,revision}' AS revision,
        a.intent_json #>> '{payload,whole_series,master_id}' AS cleanup,
        a.result_json #>> '{data,0,status}' AS outcome,
        a.result_json #>> '{data,0,provider_event_id}' AS provider_id,
        substring(a.idempotency_key FROM '^approval:([0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}):')::uuid AS approval
      FROM attempts a JOIN public.calendar_event target ON target.tenant_id=a.tenant_id AND target.user_id=a.actor_id
        AND target.id=a.event_id
      WHERE coalesce(a.result_json #>> '{execution,status}', '') NOT IN ('noop','skipped','queued')
        -- An execution error can follow a committed provider write. Exclude only a known
        -- non-write. A reservation without a reply cannot establish that nothing happened.
        AND (a.result_json #>> '{execution,status}' = 'executed' OR (
          a.result_json->>'status' IS DISTINCT FROM 'denied' AND
          coalesce(a.result_json #>> '{errors,0,details,code}', '') NOT IN
            ('PROVIDER_REJECTED','FORBIDDEN','CONFIRMATION_REQUIRED','POLICY_VIOLATION','VALIDATION_ERROR')))
    ), removals AS MATERIALIZED (
      SELECT w.id, w.account, w.provider, w.container, w.scope,
        CASE WHEN w.scope IN ('series','from') OR w.cleanup IS NOT NULL
          THEN coalesce(w.cleanup, w.series, w.provider_id, w.occurrence)
          WHEN w.series IS NULL THEN w.occurrence END AS master, w.slot
      FROM calendar_writes w
      WHERE w.direct OR w.action IN ('remove_copy','end','decline')
        -- An ordinary Google edit or an organizer cancellation is not a removal.
        OR (w.action='edit' AND w.outcome IS DISTINCT FROM 'confirmed' AND NOT EXISTS (
          SELECT FROM public.prepared_chat_approval p WHERE p.tenant_id=${tenantId}::uuid AND p.user_id=${actorId}::uuid
            AND p.id=w.approval AND p.effects #>> '{0,decision,revision}'=w.revision
            AND p.effects #>> '{0,display,kind}' IN ('calendar_cancel','calendar_edit')))
      UNION ALL
      -- A CalDAV group has a single journal entry under its first slot, even when
      -- that slot was only moved. The saved selection identifies the other removals.
      SELECT CASE WHEN pg_input_is_valid(e #>> '{decision,target,request,eventId}', 'uuid')
        THEN (e #>> '{decision,target,request,eventId}')::uuid END, w.account, w.provider, w.container, 'occurrence', NULL, NULL
      FROM calendar_writes w CROSS JOIN LATERAL (
        SELECT effects,selected_ids FROM public.prepared_chat_approval WHERE id=w.approval AND tenant_id=${tenantId}::uuid AND user_id=${actorId}::uuid
        UNION ALL SELECT effects,selected_ids FROM public.prepared_user_approval WHERE id=w.approval AND tenant_id=${tenantId}::uuid AND user_id=${actorId}::uuid
      ) p CROSS JOIN LATERAL jsonb_array_elements(p.effects) e
      WHERE w.provider='caldav' AND w.scope='occurrence' AND e #>> '{display,id}'=ANY(p.selected_ids)
        AND e #>> '{decision,target,request,scope}'='occurrence' AND e #>> '{decision,target,request,action}' IN ('remove_copy','decline')
        AND e #>> '{decision,target,evidence,accountId}'=w.account::text AND e #>> '{decision,target,evidence,masterId}'=w.series
    ), gone AS (
      SELECT 'email_message:' || x.id AS ref, 'unreachable' AS what FROM public.email_message x
        WHERE x.tenant_id = ${tenantId}::uuid AND x.id = ANY(${ids('email_message')}::uuid[]) AND ${unavailableMail}
      UNION ALL SELECT 'calendar_event:' || x.id, 'unreachable' FROM public.calendar_event x
        WHERE x.tenant_id = ${tenantId}::uuid AND x.id = ANY(${ids('calendar_event')}::uuid[]) AND ${unreachable} AND ${visibleEvent}
      UNION ALL SELECT 'email_message:' || x.id, 'deleted' FROM public.email_message x
        WHERE x.tenant_id = ${tenantId}::uuid AND x.id = ANY(${ids('email_message')}::uuid[]) AND ${syncDeletedMail}
      UNION ALL SELECT 'calendar_event:' || x.id, 'deleted' FROM public.calendar_event x
        WHERE x.tenant_id = ${tenantId}::uuid AND x.id = ANY(${ids('calendar_event')}::uuid[]) AND ${syncDeletedEvent} AND ${visibleEvent}
      -- Every parent must still be permitted. One missing, locally deleted or private sibling closes the file.
      UNION ALL SELECT 'asset:' || file.id, CASE WHEN bool_or(${syncDeletedMail}) THEN 'deleted' ELSE 'unreachable' END
        FROM public.assets file JOIN public.email_attachment part ON part.tenant_id = file.tenant_id AND part.asset_id = file.id
        LEFT JOIN public.email_message x ON x.id = part.email_message_id AND x.tenant_id = part.tenant_id
        WHERE file.tenant_id = ${tenantId}::uuid AND file.id = ANY(${ids('asset')}::uuid[])
          AND file.deleted_at IS NULL AND file.status <> 'deleted' AND NOT file.no_ai_usage
          AND EXISTS (SELECT FROM public.asset_versions v WHERE v.asset_id = file.id AND v.deleted_at IS NULL)
        GROUP BY file.id
        HAVING bool_or(${syncDeletedMail} OR ${unavailableMail})
          AND bool_and(coalesce(x.user_id = ${actorId}::uuid AND NOT ${closed(sql`x.id`, syncDeletedMail)}
            AND (${syncDeletedMail} OR ${unavailableMail} OR (x.deleted_at IS NULL AND NOT ${localTrash}
              AND ${emailMessageProviderStateSql('x')} IS DISTINCT FROM 'deleted' AND x.superseded_by_message_id IS NULL
              AND EXISTS (SELECT FROM public.integration_account a WHERE a.tenant_id=x.tenant_id AND a.id=x.source_account_id
                AND a.user_id=x.user_id AND a.status='active' AND a.deleted_at IS NULL))), false))
      UNION ALL SELECT 'contact:' || merged.source_id, 'replaced' FROM public.contact_merge_redirect merged
        JOIN public.contact target ON target.tenant_id = merged.tenant_id AND target.id = merged.target_id
        WHERE merged.tenant_id = ${tenantId}::uuid AND merged.source_id = ANY(${ids('contact', 'person')}::uuid[])
          AND ${activeContactPredicate('target')} AND NOT ${closed(sql`target.id`)}
          AND ${connectorContactAiVisibilityPredicate({ tenantIdColumn: 'target.tenant_id', contactIdColumn: 'target.id' })}
      -- Development replacements are decided by readableReplaced. For personal entries check the old
      -- version here and its current endpoint below. Neither an old transition nor an outage overrides a withdrawal.
      UNION ALL SELECT 'atomic_unit:' || unit.id, CASE last.next_state WHEN 'superseded' THEN 'replaced' ELSE 'unreachable' END
        ${readKnowledge('unit').from} unit
        CROSS JOIN LATERAL (SELECT t.next_state, t.effective_at ${readKnowledge('transition').from} t
          WHERE t.tenant_id = unit.tenant_id AND t.workspace_key = unit.workspace_key AND t.unit_id = unit.id
          ORDER BY t.unit_sequence DESC LIMIT 1) last
        WHERE unit.tenant_id = ${tenantId}::uuid AND unit.workspace_key = ${actor.workspace}::uuid AND unit.id = ANY(${units}::uuid[])
          AND unit.label_key NOT LIKE 'dev.%' AND ${matchesSearchActor(actor)} AND ${notSaraHiddenUnit('unit')}
          AND NOT EXISTS (SELECT ${readKnowledge('trash').from} tr WHERE tr.tenant_id = unit.tenant_id
            AND tr.workspace_key = unit.workspace_key AND tr.unit_id = unit.id AND tr.deleted_at IS NOT NULL)
          AND (last.next_state = 'superseded' OR (last.next_state = 'active' AND last.effective_at <= now()
            AND (unit.valid_from IS NULL OR unit.valid_from <= now()) AND (unit.valid_until IS NULL OR unit.valid_until > now())
            AND EXISTS (SELECT ${readKnowledge('head').from} h ${readKnowledge('assessment').join} a
              ON a.tenant_id=h.tenant_id AND a.unit_id=h.current_unit_id AND a.id=h.current_assessment_id
              WHERE h.tenant_id=unit.tenant_id AND h.current_unit_id=unit.id AND h.exposure_state='active' AND a.support_state='supported')
            AND EXISTS (SELECT ${readKnowledge('evidence').from} proof JOIN public.object_ref source
              ON source.id=proof.evidence_object_ref_id AND source.tenant_id=proof.tenant_id AND source.object_type='email_message'
              JOIN public.email_message x ON x.id=source.object_id AND x.tenant_id=source.tenant_id
              WHERE proof.tenant_id=unit.tenant_id AND proof.unit_id=unit.id AND ${unavailableMail})))
          AND NOT EXISTS (SELECT FROM (
            SELECT unit.subject_object_ref_id AS id UNION SELECT unit.primary_scope_object_ref_id
            UNION SELECT e.evidence_object_ref_id ${readKnowledge('evidence').from} e WHERE e.tenant_id=unit.tenant_id AND e.unit_id=unit.id
            UNION SELECT d.source_object_ref_id ${readKnowledge('source').from} d WHERE d.tenant_id=unit.tenant_id AND d.unit_id=unit.id
          ) refs LEFT JOIN public.object_ref o ON o.id=refs.id AND o.tenant_id=unit.tenant_id
          WHERE o.id IS NULL OR o.deleted_at IS NOT NULL OR o.no_ai_usage OR (o.visibility_scope <> 'tenant' AND o.owner_user_id IS DISTINCT FROM ${actorId}::uuid)
            OR (o.object_type='email_message' AND NOT EXISTS (SELECT FROM public.email_message x
              WHERE x.tenant_id=o.tenant_id AND x.id=o.object_id AND x.deleted_at IS NULL AND NOT ${localTrash}
                AND ${emailMessageProviderStateSql('x')} IS DISTINCT FROM 'deleted' AND x.superseded_by_message_id IS NULL)))
    )
    SELECT ref, what FROM gone WHERE NOT ${closed(sql`split_part(gone.ref, ':', 2)::uuid`,
      sql`gone.what='deleted' AND split_part(gone.ref, ':', 1) IN ('email_message','calendar_event')`)}
  `
  const read = () => withKeptPlan(db, () => query.execute(db))
  const result = units.length ? await withPointVisibility(db, read) : await read()
  const byId = new Map(result.rows.map(row => [row.ref, row.what]))
  const older = result.rows.flatMap(row => row.what === 'replaced' && row.ref.startsWith('atomic_unit:') ? [row.ref.slice(12)] : [])
  if (older.length) {
    const verify = async (tx: Transaction<Database>) => {
      const current = await withPointVisibility(tx, () => resolveCurrentUnits(tx, { tenantId, unitIds: older, includePath: true }))
      const newest = [...new Set([...current.values()].flatMap(row => row.current_unit_id ?? []))]
      const stable = through && new Map<string, string[]>()
      const open = newest.length ? await readSearchOriginals(tx, actor, newest, stable) : null
      for (const id of older) if (!open?.has(current.get(id)?.current_unit_id ?? '')) byId.delete('atomic_unit:' + id)
        else if (stable?.has(current.get(id)!.current_unit_id!)) through!.set('atomic_unit:' + id, [
          ...(current.get(id)!.path ?? []).filter(next => next !== id).map(next => 'atomic_unit:' + next), ...stable.get(current.get(id)!.current_unit_id!)!])
    }
    await verify(db as Transaction<Database>)
  }
  for (const ref of refs) {
    const what = byId.get(ref.toLowerCase().replace(/^person:/, 'contact:'))
    if (what) found.set(ref, what)
  }
  return found
}

const nouns: Record<string, [string, string]> = { atomic_unit: ['a knowledge entry', 'knowledge entries'], email_message: ['a mail', 'mails'],
  calendar_event: ['an appointment', 'appointments'], task: ['a task', 'tasks'], company: ['a company', 'companies'], contact: ['a contact', 'contacts'],
  person: ['a contact', 'contacts'], note: ['a note', 'notes'], asset: ['a file', 'files'] }
const fates: Record<GoneSource, [string, string]> = { deleted: ['was deleted', 'were deleted'], replaced: ['was replaced', 'were replaced'],
  unreachable: ['cannot be opened until its account is connected again', 'cannot be opened until their account is connected again'] }

/** What SARA reads beside an answer that stands although sources of it cannot be read. A deleted one is marked on the answer. */
export function goneSaid(all: ReadonlyMap<string, GoneSource>): string | undefined {
  const gone = new Map([...all].filter(([, what]) => what !== 'deleted'))
  if (!gone.size) return undefined
  const tally = new Map<string, number>()
  for (const [ref, what] of gone) {
    const kind = ref.split(':')[0]!.replace(/^person$/, 'contact')
    tally.set(kind + ' ' + what, (tally.get(kind + ' ' + what) ?? 0) + 1)
  }
  return 'Sources of that answer that cannot be read now: ' + [...tally].map(([said, amount]) => {
    const [kind, what] = said.split(' ') as [string, GoneSource]
    return (amount === 1 ? nouns[kind]![0] : amount + ' ' + nouns[kind]![1]) + ' ' + fates[what][amount === 1 ? 0 : 1]
  }).join(', ') + '. The answer stands as given then. Do not present what rested on them as current.'
}
