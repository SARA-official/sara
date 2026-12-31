import { proposalSourceAccess } from './ProposalAccess'
import { SYSTEM_C_ENTRY_STATE_EVENT, readSystemCEntryStates } from './today/SystemCEntryState'
import type { SystemCSourceBinding } from './today/SystemCEntryState'
import { isDeepStrictEqual } from 'node:util'
import { DECISION_STANDARD_REASONS, type DecisionChoice, type DecisionAlternative, type TodayEditorialFeedbackRequest, type TodayKeepAsIs } from '@sara/contracts'
import { getDatabase, type Database } from '../config/database'
import { sql, type Kysely } from 'kysely'
import { OperationError } from '../utils/errors'
import { loadOpenTaskHumanQuestions } from './TaskWaitRecipient'
import { resolveSystemCFeedbackTarget, savedKeepOption, verifyTodayKeepCard } from './today/SystemCFeedback'
import { NotificationService } from './NotificationService'

interface LegacyDecideFeedback extends Partial<DecisionChoice> {
  kind: 'draft' | 'proposal' | 'question' | 'info'
  target_id: string
  request_id: string
  text?: string
  version?: number
  decision?: 'discard'
  keep_as_is?: TodayKeepAsIs
}
export type DecideFeedback = LegacyDecideFeedback | TodayEditorialFeedbackRequest
const targetTypes = { draft: 'outbound_draft', proposal: 'proposal', question: 'agent_session_ask', info: 'user_notification', today: 'today_editorial_run' } as const

/** Stores the user's words, with source identity, for the later correction reader. No inference. */
export class DecideFeedbackService {
  constructor(private db: Kysely<Database> = getDatabase()) {}

  async record(actor: { tenantId: string; userId: string }, input: DecideFeedback) {
    return this.db.transaction().execute(async tx => {
      let exists: boolean
      let answerText = input.text
      let draftVersion: number | undefined
      let draftState: string | undefined
      let draftText: { subject: string; body_text: string | null } | undefined
      let todayTarget: Awaited<ReturnType<typeof resolveSystemCFeedbackTarget>> | undefined
      const discarding = input.kind !== 'today' && (input.decision === 'discard' || input.choice === 'rejected')
      if (input.kind !== 'today' && input.choice && !['draft', 'proposal'].includes(input.kind))
        throw new OperationError('Choice is not supported for this decision', 'INVALID_FEEDBACK', 400)
      if (input.kind === 'today') {
        todayTarget = await resolveSystemCFeedbackTarget(tx, actor, input.target_id, input.entry_ref, 'action' in input)
        if ('action' in input) {
          if (input.action === 'reopen' && input.undo_of) {
            const receipt = await tx.selectFrom('learning_event').select('label_json')
              .where('tenant_id', '=', actor.tenantId).where('actor_user_id', '=', actor.userId)
              .where('event_family', '=', 'decision_feedback').where('event_type', '=', SYSTEM_C_ENTRY_STATE_EVENT)
              .where('target_type', '=', 'today_editorial_run').where('target_id', '=', input.target_id)
              .where('id', '=', input.undo_of).executeTakeFirst()
            const accepted = receipt?.label_json as {
              origin?: string; action?: string; entry_ref?: string; entry_revision?: string;
              source_bindings?: SystemCSourceBinding[]; title?: string
            } | undefined
            if (accepted?.origin !== 'today.system_c' || accepted.entry_ref !== input.entry_ref
              || !accepted.action || !['done','hide','defer'].includes(accepted.action)
              || !accepted.entry_revision || !/^[a-f0-9]{64}$/.test(accepted.entry_revision)
              || !Array.isArray(accepted.source_bindings))
              throw new OperationError('Today entry action changed', 'TODAY_ENTRY_STATE_CHANGED', 409)
            // A later edition may have replaced the published layer. Undo the accepted revision.
            todayTarget = { ...todayTarget, entry_revision: accepted.entry_revision,
              source_bindings: accepted.source_bindings, title: accepted.title }
          }
          if (input.entry_revision && input.entry_revision !== todayTarget.entry_revision)
            throw new OperationError('Today entry changed', 'TODAY_ENTRY_REVISION_CHANGED', 409)
          await sql`SELECT pg_advisory_xact_lock(hashtextextended(${`${actor.tenantId}:${actor.userId}:${input.entry_ref}:${todayTarget.entry_revision}`}, 0))`.execute(tx)
        }
        exists = true
      } else if (input.kind === 'draft') {
        const { rows: [draft] } = await sql<{ id: string; version: number; state: string; subject: string; body_text: string | null }>`
          SELECT id,version,state,subject,body_text FROM public.outbound_draft WHERE tenant_id=${actor.tenantId}::uuid
            AND user_id=${actor.userId}::uuid AND id=${input.target_id}::uuid`.execute(tx)
        exists = Boolean(draft)
        draftVersion = draft?.version
        draftState = draft?.state
        draftText = draft
        if (draft && discarding && draft.state !== 'discarded')
          throw new OperationError('Draft is not discarded', 'DECISION_STATE_CONFLICT', 409)
        // A discard advances exactly the version the card displayed. Comments may follow it.
        if (draft && input.version !== undefined && draft.version !== input.version
          && !((discarding && draft.state === 'discarded' || input.choice && draft.state === 'queued') && draft.version === input.version + 1)) {
          throw new OperationError('Draft changed', 'DRAFT_VERSION_CONFLICT', 409)
        }
      } else if (input.kind === 'proposal') {
        const proposal = await tx.selectFrom('ai_proposal').select(['id', 'status'])
          .where(proposalSourceAccess(actor.userId))
          .where('tenant_id', '=', actor.tenantId).where('id', '=', input.target_id).executeTakeFirst()
        exists = Boolean(proposal)
        if (proposal && discarding && proposal.status !== 'rejected')
          throw new OperationError('Proposal is not rejected', 'DECISION_STATE_CONFLICT', 409)
        if (proposal && input.choice === 'accepted_as_is' && proposal.status !== 'accepted')
          throw new OperationError('Proposal is not accepted', 'DECISION_STATE_CONFLICT', 409)
      } else if (input.kind === 'info') {
        exists = Boolean(await tx.selectFrom('user_notification').select('id')
          .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId)
          .where('type', '=', 'sara.info').where('id', '=', input.target_id).executeTakeFirst())
      } else {
        exists = (await loadOpenTaskHumanQuestions(tx, { ...actor, askIds: [input.target_id] })).length === 1
      }
      if (!exists) throw new OperationError('Decision not found', 'DECISION_NOT_FOUND', 404)
      let label: Record<string, unknown> = input.kind === 'today'
        ? { origin: 'today.system_c', entry_ref: input.entry_ref, ...('action' in input
            ? {action:input.action,defer_until:input.action==='defer'?input.defer_until:null,
              ...(input.action==='reopen'&&input.undo_of?{undo_of:input.undo_of}:{})}
            : {verdict:input.verdict}), comment: input.text ?? null, ...todayTarget }
        : { comment: input.text, version: input.version ?? null, decision: input.decision ?? null }
      if (input.kind === 'info' && input.keep_as_is) {
        label = { ...label, comment: input.keep_as_is.option_label, action_kind: 'keep_as_is', ...input.keep_as_is }
      }
      const eventType = input.kind === 'today' ? 'action' in input ? SYSTEM_C_ENTRY_STATE_EVENT : 'today.editorial_feedback' : input.choice ? 'decision.choice' : 'decision.comment'
      if (input.kind !== 'today' && input.choice) {
        const reasons = input.reason_chips ?? []
        if (input.choice !== 'rejected' && reasons.length)
          throw new OperationError('Acceptance cannot carry rejection reasons', 'INVALID_FEEDBACK', 400)
        if (input.kind === 'draft' && (input.choice === 'rejected' ? draftState !== 'discarded' : draftState !== 'queued'))
          throw new OperationError('Draft decision has not completed', 'DECISION_STATE_CONFLICT', 409)
        if (input.kind === 'proposal' && input.choice === 'alternative')
          throw new OperationError('Proposal has no prepared alternatives', 'INVALID_FEEDBACK', 400)
        let option: { target_version: number; alternatives: DecisionAlternative[]; rejection_reasons: string[] } | undefined
        if (input.option_set_id) {
          if (input.kind !== 'draft') throw new OperationError('Proposal has no prepared options', 'INVALID_FEEDBACK', 400)
          const result = await sql<{ target_version: number; alternatives: DecisionAlternative[]; rejection_reasons: string[] }>`
            SELECT target_version,alternatives,rejection_reasons FROM public.decision_option_set
            WHERE tenant_id=${actor.tenantId}::uuid AND user_id=${actor.userId}::uuid
              AND id=${input.option_set_id}::uuid AND target_type='outbound_draft' AND target_id=${input.target_id}::uuid
          `.execute(tx)
          option = result.rows[0]
          if (!option) throw new OperationError('Decision options not found', 'DECISION_NOT_FOUND', 404)
          const shownVersion = input.choice === 'alternative' ? option.target_version + 1 : option.target_version
          if (shownVersion !== input.version || !draftVersion)
            throw new OperationError('Decision options changed', 'DRAFT_VERSION_CONFLICT', 409)
        }
        const seen = new Set<string>()
        for (const chip of reasons) {
          const key = chip.source + ':' + chip.key
          if (seen.has(key)) throw new OperationError('Duplicate reason', 'INVALID_FEEDBACK', 400)
          seen.add(key)
          if (chip.source === 'standard') {
            if (!Object.values(DECISION_STANDARD_REASONS).some(language => language[chip.key as keyof typeof language] === chip.text))
              throw new OperationError('Unknown standard reason', 'INVALID_FEEDBACK', 400)
          } else {
            const index = /^sara:(0|1|2)$/.exec(chip.key)?.[1]
            if (index === undefined || option?.rejection_reasons[Number(index)] !== chip.text)
              throw new OperationError('Reason differs from the prepared option', 'INVALID_FEEDBACK', 400)
          }
        }
        let alternative: DecisionAlternative | undefined
        if (input.choice === 'alternative') {
          alternative = input.alternative_index !== undefined && input.alternative_index !== null
            ? option?.alternatives[input.alternative_index] : undefined
          if (!alternative || input.alternative_label !== undefined && input.alternative_label !== alternative.label)
            throw new OperationError('Unknown alternative', 'INVALID_FEEDBACK', 400)
          if (draftText?.subject !== alternative.subject || draftText.body_text !== alternative.body_text)
            throw new OperationError('Stored alternative was not chosen', 'DECISION_STATE_CONFLICT', 409)
        } else if (input.alternative_index != null || input.alternative_label != null) {
          throw new OperationError('Unexpected alternative', 'INVALID_FEEDBACK', 400)
        }
        label = { choice: input.choice, option_set_id: input.option_set_id ?? null,
          alternative_index: input.choice === 'alternative' ? input.alternative_index : null,
          alternative_label: alternative?.label ?? null, reason_chips: reasons,
          comment: input.text?.trim() ? input.text : null, version: input.version ?? null }
      } else if (input.kind !== 'today' && !input.keep_as_is && !input.text?.trim()) {
        throw new OperationError('Comment is empty', 'INVALID_FEEDBACK', 400)
      }
      const prior = await tx.selectFrom('learning_event').select(['id', 'target_id', 'target_type', 'event_type', 'label_json'])
        .where('id', '=', input.request_id).where('tenant_id', '=', actor.tenantId)
        .where('actor_user_id', '=', actor.userId).executeTakeFirst()
      if (prior) {
        if (prior.target_id !== input.target_id || prior.target_type !== targetTypes[input.kind]
          || prior.event_type !== eventType || !isDeepStrictEqual(prior.label_json, label))
          throw new OperationError('Feedback request changed', 'FEEDBACK_REQUEST_REUSED', 409)
        return { id: prior.id }
      }
      if (input.kind === 'info' && input.keep_as_is) {
        const binding = input.keep_as_is
        const saved = await tx.selectFrom('user_notification').select(['metadata', 'dismissed_at', 'resolved_at'])
          .where('tenant_id', '=', actor.tenantId).where('user_id', '=', actor.userId)
          .where('type', '=', 'sara.info').where('id', '=', input.target_id).forUpdate().executeTakeFirst()
        const option = savedKeepOption(saved?.metadata ?? null)
        if (!saved || !option || option.question_key !== binding.question_key || option.option_label !== binding.option_label ||
            saved.dismissed_at || saved.resolved_at || saved.metadata.decision_reply)
          throw new OperationError('Question changed or answered', 'DECISION_STATE_CONFLICT', 409)
        answerText = option.option_label
        await verifyTodayKeepCard(tx, actor, input.target_id, binding)
        const { keepPreparedQuestion } = await import('./chat/PreparedApproval')
        await keepPreparedQuestion(tx, actor, input.target_id, binding.question_key)
        const source = saved.metadata.source_ref
        if (source) {
          const { readBackgroundSourceObject } = await import('./read-adapters/BackgroundWorkReadAdapter')
          if (!await readBackgroundSourceObject(tx, actor, source))
            throw new OperationError('Decision not found', 'DECISION_NOT_FOUND', 404)
        }
      }
      if (input.kind === 'today' && 'action' in input && input.action === 'reopen' && input.undo_of) {
        const current = await tx.selectFrom('learning_event').select('id')
          .where('tenant_id', '=', actor.tenantId).where('actor_user_id', '=', actor.userId)
          .where('event_family', '=', 'decision_feedback').where('event_type', '=', SYSTEM_C_ENTRY_STATE_EVENT)
          .where('target_type', '=', 'today_editorial_run')
          .where(sql<boolean>`label_json->>'entry_ref' = ${input.entry_ref}`)
          .where(sql<boolean>`label_json->>'entry_revision' = ${todayTarget!.entry_revision}`)
          .orderBy('created_at','desc').orderBy('id','desc').executeTakeFirst()
        if (current?.id !== input.undo_of)
          throw new OperationError('Today entry action changed', 'TODAY_ENTRY_STATE_CHANGED', 409)
      }
      if (input.kind === 'today' && 'action' in input && input.action === 'defer') {
        const closed = (await readSystemCEntryStates(tx,actor)).find(state => state.entry_ref === input.entry_ref && state.entry_revision === todayTarget?.entry_revision && (state.action === 'done' || state.action === 'hide'))
        if (closed) throw new OperationError('Closed entry cannot be deferred', closed.action === 'hide' ? 'TODAY_ENTRY_ALREADY_HIDDEN' : 'TODAY_ENTRY_ALREADY_DONE', 409)
      }
      if (input.kind === 'today' && 'action' in input && input.action === 'defer' && Date.parse(input.defer_until) <= Date.now())
        throw new OperationError('Deferral must be in the future', 'TODAY_DEFER_UNTIL_REQUIRED', 400)
      const row = await tx.insertInto('learning_event').values({
        id: input.request_id, tenant_id: actor.tenantId, actor_user_id: actor.userId,
        hat_id: null, event_family: 'decision_feedback', event_type: eventType,
        target_type: targetTypes[input.kind], target_id: input.target_id,
        label_json: label, features_json: { surface: input.kind === 'today' || input.keep_as_is ? 'today' : 'decide' }, created_at: input.kind === 'today' && 'action' in input ? sql<Date>`clock_timestamp()` : new Date(),
      }).onConflict(oc => oc.column('id').doNothing()).returning('id').executeTakeFirst()
      if (!row) throw new OperationError('Feedback request reused', 'FEEDBACK_REQUEST_REUSED', 409)
      if (input.kind === 'info' && answerText?.trim()) {
        await new NotificationService(tx).recordSaraDecisionReply({ ...actor,
          notificationId: input.target_id, eventId: row.id, text: answerText,
          ...(input.keep_as_is ? { actionKind: 'keep_as_is' as const } : {}) })
      }
      return row
    })
  }
}

export const decideFeedbackService = new DecideFeedbackService()
